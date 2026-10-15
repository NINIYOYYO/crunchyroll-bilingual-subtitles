// ==========================================
// background.js - 强力抗错位 ID 锚定 + 自动重传版 + 实时流式(Streaming)支持
// ==========================================

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (request.action === 'clear_translation_cache') {
        clearPersistentTranslationCache().then(sendResponse);
        return true;
    }
    if (request.action === "translate_batch") {
        handleBatchTranslation(request.lines, request.settings)
            .then(res => sendResponse({ success: true, data: res }))
            .catch(err => {
                console.error("[CR Bilingual Subtitles] Batch translation failed:", translationFailure(err, request.settings).error);
                sendResponse({ success: false, ...translationFailure(err, request.settings) });
            });
        return true;
    }
});

// ✨ 长连接(Port)流式通道：content script 通过该通道实时接收逐字生成的翻译
chrome.runtime.onConnect.addListener((port) => {
    if (!['translate_stream', 'translate_batch'].includes(port.name)) return;
    const controller = new AbortController();
    let started = false;
    const postMessage = message => {
        if (controller.signal.aborted) return;
        try { port.postMessage(message); } catch (_) { controller.abort(); }
    };
    port.onDisconnect.addListener(() => controller.abort());
    port.onMessage.addListener(async (msg) => {
        // The content script sends pings while work is queued or running. Receiving
        // these extension events keeps an MV3 worker alive without polling APIs.
        if (!msg || msg.action === 'ping' || started || controller.signal.aborted) return;
        if (msg.action === port.name) {
            started = true;
            try {
                await handleTranslationPort(msg, postMessage, controller.signal);
            } catch (e) {
                if (controller.signal.aborted) return;
                const failure = translationFailure(e, msg.settings);
                console.error("[CR Bilingual Subtitles] Translation failed:", failure.error);
                postMessage({ type: 'done', success: false, ...failure });
            }
        }
    });
});

// Persist only opaque SHA-256 keys and completed translation text. Sources,
// endpoints, track URLs and credentials are never stored as cache metadata.
const TRANSLATION_CACHE_KEY = 'crTranslationCacheV1';
const TRANSLATION_CACHE_MAX_ENTRIES = 4000;
const TRANSLATION_CACHE_MAX_BYTES = 2 * 1024 * 1024;
const translationCacheEntries = new Map();
let translationCacheBytes = 512; // Conservative JSON envelope/key overhead.
let translationCacheLoaded = false;
let translationCacheLoad = null;
let translationCacheGeneration = 0;
let translationCacheWrites = Promise.resolve();
let translationCacheDirty = false;
let translationCacheFlushQueued = false;
let translationCacheRequestSequence = 0;
const translationCacheActiveRequests = new Set();
const translationCacheRevalidations = new Map();

/** @param {string} key Hashed identity. @param {string} text Final translation. @returns {number} Conservative serialized bytes. */
function cacheEntryBytes(key, text) {
    return 2 * (JSON.stringify([key, text]).length + 1);
}

/** @param {string} key Hashed identity. @param {string} text Final translation. @returns {void} Updates bounded LRU state. */
function putTranslationCacheEntry(key, text) {
    const size = cacheEntryBytes(key, text);
    if (size + 512 > TRANSLATION_CACHE_MAX_BYTES) return;
    if (translationCacheEntries.has(key)) {
        translationCacheBytes -= cacheEntryBytes(key, translationCacheEntries.get(key));
        translationCacheEntries.delete(key);
    }
    translationCacheEntries.set(key, text);
    translationCacheBytes += size;
    while (translationCacheEntries.size > TRANSLATION_CACHE_MAX_ENTRIES || translationCacheBytes > TRANSLATION_CACHE_MAX_BYTES) {
        const oldest = translationCacheEntries.keys().next().value;
        translationCacheBytes -= cacheEntryBytes(oldest, translationCacheEntries.get(oldest));
        translationCacheEntries.delete(oldest);
    }
}

/** @returns {Promise<void>} Loads bounded cache once, ignoring unavailable or stalled storage. */
function loadPersistentTranslationCache() {
    if (translationCacheLoaded) return Promise.resolve();
    if (translationCacheLoad) return translationCacheLoad;
    const generation = translationCacheGeneration;
    const storage = chrome.storage && chrome.storage.local;
    let timer;
    translationCacheLoad = (storage ? Promise.race([
        Promise.resolve().then(() => storage.get(TRANSLATION_CACHE_KEY)),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), 1000); })
    ]) : Promise.resolve(null)).then(result => {
        if (generation !== translationCacheGeneration) return;
        const data = result && result[TRANSLATION_CACHE_KEY];
        if (data && data.version === 1 && Array.isArray(data.entries)) {
            for (const entry of data.entries) {
                if (Array.isArray(entry) && /^[a-f0-9]{64}$/.test(entry[0]) && typeof entry[1] === 'string' && entry[1].trim()) {
                    putTranslationCacheEntry(entry[0], entry[1]);
                }
            }
        }
    }).catch(() => {
        // Cache failures must never prevent subtitle translation.
    }).finally(() => { clearTimeout(timer); translationCacheLoaded = true; });
    return translationCacheLoad;
}

/** @param {number} generation Clear generation of the writer. @returns {void} Coalesces serialized best-effort writes. */
function queueTranslationCacheWrite(generation) {
    const storage = chrome.storage && chrome.storage.local;
    if (!storage || generation !== translationCacheGeneration) return;
    translationCacheDirty = true;
    if (translationCacheFlushQueued) return;
    translationCacheFlushQueued = true;
    translationCacheWrites = translationCacheWrites.then(async () => {
        while (translationCacheDirty && generation === translationCacheGeneration) {
            translationCacheDirty = false;
            await storage.set({ [TRANSLATION_CACHE_KEY]: { version: 1, entries: [...translationCacheEntries] } });
        }
    }).catch(() => {}).finally(() => {
        translationCacheFlushQueued = false;
        if (translationCacheDirty) queueTranslationCacheWrite(translationCacheGeneration);
    });
}

/** @returns {Promise<Object>} Clears current state and old writers; reports persistent-storage failure honestly. */
async function clearPersistentTranslationCache() {
    translationCacheGeneration++;
    translationCacheEntries.clear();
    translationCacheRevalidations.clear();
    translationCacheBytes = 512;
    translationCacheDirty = false;
    translationCacheLoaded = true;
    const storage = chrome.storage && chrome.storage.local;
    let success = true;
    // An already-running write completes before this clear. Older queued writes
    // and requests are invalidated by the generation check and cannot refill it.
    translationCacheWrites = translationCacheWrites.then(async () => {
        if (storage) await storage.set({ [TRANSLATION_CACHE_KEY]: { version: 1, entries: [] } });
    }).catch(() => { success = false; });
    await translationCacheWrites;
    return success ? { success: true } : { success: false, error: 'Could not clear the saved translation cache.' };
}

/**
 * @param {Array} lines Requested source cues. @param {Object} settings Translation configuration.
 * @param {string} cacheContext Stable episode/track identity. @param {boolean} bypassCache Force new translations.
 * @param {number} generation Clear generation. @param {number} requestSequence Request start order.
 * @returns {Promise<Object|null>} Opaque keys and ordered hits, or null when caching is unavailable.
 */
async function makeTranslationCachePlan(lines, settings, cacheContext, bypassCache, generation, requestSequence) {
    if (typeof cacheContext !== 'string' || !cacheContext || typeof crypto === 'undefined' || !crypto.subtle) return null;
    try {
        await loadPersistentTranslationCache();
        const identity = [1, cacheContext, settings.secondLang, settings.transMode, settings.transEngine,
            settings.apiUrl, settings.aiModel, settings.reasoningEnabled !== false];
        const encoder = new TextEncoder();
        const keys = await Promise.all(lines.map(async (item, i) => {
            const bytes = encoder.encode(JSON.stringify([...identity, getItemId(item, i), getItemText(item)]));
            const hash = await crypto.subtle.digest('SHA-256', bytes);
            return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
        }));
        if (bypassCache && generation === translationCacheGeneration) {
            keys.forEach(key => translationCacheRevalidations.set(key,
                Math.max(requestSequence, translationCacheRevalidations.get(key) || 0)));
        }
        const translations = keys.map(key => {
            if (bypassCache || generation !== translationCacheGeneration || !translationCacheEntries.has(key)) return null;
            const text = translationCacheEntries.get(key);
            // Touch only in memory; successful writes preserve this LRU order.
            translationCacheEntries.delete(key);
            translationCacheEntries.set(key, text);
            return text;
        });
        return { keys, translations, generation, requestSequence };
    } catch (_) { return null; }
}

/** @param {Object|null} plan Cache identity. @param {Array} translations Final results. @param {AbortSignal} signal Cancellation. @returns {void} */
function rememberTranslationResults(plan, translations, signal) {
    if (!plan || plan.generation !== translationCacheGeneration || signal.aborted) return;
    let changed = false;
    translations.forEach((text, i) => {
        if (typeof text !== 'string' || !text.trim()) return;
        if (plan.requestSequence < (translationCacheRevalidations.get(plan.keys[i]) || 0)) return;
        putTranslationCacheEntry(plan.keys[i], text);
        changed = true;
    });
    if (changed) queueTranslationCacheWrite(plan.generation);
}

/** @param {Object} message Port request. @param {Function} postMessage Safe sender. @param {AbortSignal} signal Cancellation. @returns {Promise<void>} */
async function handleTranslationPort(message, postMessage, signal) {
    const requestSequence = ++translationCacheRequestSequence;
    translationCacheActiveRequests.add(requestSequence);
    try {
    const { lines, settings } = message;
    const generation = translationCacheGeneration;
    const reportStatus = (phase, details = {}) => {
        if (!signal.aborted) postMessage({ type: 'status', phase, ...details });
    };
    const plan = await makeTranslationCachePlan(lines, settings, message.cacheContext, message.bypassCache === true, generation, requestSequence);
    if (signal.aborted) return;
    const translations = plan ? [...plan.translations] : lines.map(() => null);
    const missingIndices = lines.flatMap((_, i) => translations[i] == null ? [i] : []);
    if (plan) {
        const cacheHits = lines.length - missingIndices.length;
        reportStatus('cache', { cacheHits });
        if (cacheHits) {
            const hits = {};
            lines.forEach((item, i) => { if (translations[i] != null) hits[getItemId(item, i)] = translations[i]; });
            postMessage({ type: 'partial', translations: hits });
        }
    }
    if (!missingIndices.length) { postMessage(translationSuccess(translations, lines)); return; }
    const missingLines = missingIndices.map(i => ({ id: getItemId(lines[i], i), text: getItemText(lines[i]) }));
    let completion;
    try {
        if (message.action === 'translate_stream') {
            await handleStreamTranslation(missingLines, settings, {
                postMessage(value) { if (value.type === 'done') completion = value; else postMessage(value); }
            }, signal, reportStatus);
        } else {
            const result = await handleBatchTranslation(missingLines, settings, signal, reportStatus);
            completion = translationSuccess(result, missingLines);
        }
    } catch (error) {
        if (signal.aborted) return;
        completion = { type: 'done', success: false, ...translationFailure(error, settings) };
    }
    if (signal.aborted || !completion) return;
    if (!completion.success) {
        // A failed missing-cue request must not discard already verified hits.
        postMessage(missingIndices.length < lines.length ? { ...completion, ...translationSuccess(translations, lines) } : completion);
        return;
    }
    missingIndices.forEach((originalIndex, i) => { translations[originalIndex] = completion.translations[i] ?? null; });
    rememberTranslationResults(plan, translations, signal);
    postMessage(translationSuccess(translations, lines));
    } finally {
        translationCacheActiveRequests.delete(requestSequence);
        // Keep revalidation fences while any older request may still be hashing
        // or translating. Nothing from an idle worker can write back later.
        if (!translationCacheActiveRequests.size) translationCacheRevalidations.clear();
    }
}

// ====================================================
// ✨ 共享工具：构建请求体 / 严格解析 / 流式增量解析
// ====================================================

// Every actual HTTP attempt shares these limits, including repairs and retries.
// A slot remains occupied until the response body has been fully consumed.
const translationRequestQueue = [];
const translationRequestStarts = [];
let activeTranslationRequests = 0;
let translationRateLimitTimer = null;
const TRANSLATION_REQUEST_TIMEOUT_MS = 180000;
const TRANSLATION_HEADERS_TIMEOUT_MS = 25000;
const TRANSLATION_HISTORY_KEY = 'crTranslationRequestStarts';
let translationHistoryReady = false;
let translationHistoryLoad = null;
let translationHistorySave = Promise.resolve();

function loadTranslationHistory() {
    const storage = chrome.storage && chrome.storage.session;
    if (!storage) { translationHistoryReady = true; return; }
    if (translationHistoryLoad) return;
    translationHistoryLoad = Promise.resolve().then(() => storage.get(TRANSLATION_HISTORY_KEY)).then(result => {
        const saved = result && result[TRANSLATION_HISTORY_KEY];
        const now = Date.now();
        if (Array.isArray(saved)) translationRequestStarts.push(...saved.filter(value => Number.isFinite(value)
            && value > now - 60000 && value <= now).sort((a, b) => a - b));
    }).catch(error => console.warn('[CR Bilingual Subtitles] Could not restore request limits:', error)).finally(() => {
        translationHistoryReady = true;
        drainTranslationRequests();
    });
}

function saveTranslationHistory() {
    const storage = chrome.storage && chrome.storage.session;
    if (!storage) return;
    const starts = [...translationRequestStarts];
    // Serialize writes so a slower older snapshot cannot replace a newer one.
    translationHistorySave = translationHistorySave.then(() => storage.set({ [TRANSLATION_HISTORY_KEY]: starts }))
        .catch(error => console.warn('[CR Bilingual Subtitles] Could not save request limits:', error));
}

async function fetchTranslation(url, options, abortRequest) {
    let timer;
    try {
        return await Promise.race([
            fetch(url, options),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error('Translation response headers timed out after 25 seconds'));
                    abortRequest();
                }, TRANSLATION_HEADERS_TIMEOUT_MS);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

function requestLimits(settings) {
    const concurrency = Number(settings.concurrency);
    const rpm = Number(settings.rpmValue);
    return {
        concurrency: Number.isFinite(concurrency) ? Math.max(1, Math.min(10, Math.floor(concurrency))) : 3,
        rpm: settings.rpmLimitEnabled === true
            ? (Number.isFinite(rpm) ? Math.max(1, Math.floor(rpm)) : 20)
            : null
    };
}

function translationAbortError() {
    const error = new Error('Translation request cancelled');
    error.name = 'AbortError';
    return error;
}

function translationError(message, status) {
    const error = new Error(message);
    error.critical = [400, 401, 402, 403, 404, 413, 422].includes(Number(status));
    return error;
}

/** @param {string} message Provider diagnostic. @param {Object} settings Secret-bearing configuration. @returns {string} Safe diagnostic text. */
function sanitizeTranslationError(message, settings = {}) {
    let text = String(message);
    const secrets = [settings.apiKey];
    if (settings.apiUrl) {
        text = text.split(settings.apiUrl).join('[configured endpoint]');
        try {
            const endpoint = new URL(settings.apiUrl);
            secrets.push(endpoint.username, endpoint.password);
            for (const [key, value] of endpoint.searchParams) {
                if (/key|token|secret|password|auth|credential|signature/i.test(key)) secrets.push(value);
            }
        } catch (_) {}
    }
    for (const secret of secrets) {
        if (typeof secret !== 'string' || !secret) continue;
        for (const value of new Set([secret, encodeURIComponent(secret)])) text = text.split(value).join('[redacted]');
        try { text = text.split(decodeURIComponent(secret)).join('[redacted]'); } catch (_) {}
    }
    return text.replace(/(Bearer\s+)[^\s"',;]+/gi, '$1[redacted]');
}

function translationFailure(error, settings) {
    const critical = error.critical === true || error.message.includes('Critical error');
    return { error: sanitizeTranslationError(error.message, settings), critical, retryable: !critical && error.name !== 'AbortError', retryAfterMs: critical ? 0 : 1500 };
}

function translationSuccess(translations, lines) {
    const missingIds = lines.flatMap((item, i) => translations[i] == null ? [getItemId(item, i)] : []);
    return { type: 'done', success: true, translations, ...(missingIds.length ? { missingIds } : {}) };
}

function waitForTranslationRetry(delay, signal) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) { reject(translationAbortError()); return; }
        const onAbort = () => { clearTimeout(timer); reject(translationAbortError()); };
        const timer = setTimeout(() => {
            if (signal) signal.removeEventListener('abort', onAbort);
            resolve();
        }, delay);
        if (signal) signal.addEventListener('abort', onAbort, { once: true });
    });
}

function checkCompletionError(envelope) {
    if (envelope && envelope.error) {
        const error = envelope.error;
        throw translationError(`HTTP ${error.code || 502}: ${error.message || JSON.stringify(error)}`, error.code);
    }
    const reason = envelope && envelope.choices && envelope.choices[0] && envelope.choices[0].finish_reason;
    if (reason && reason !== 'stop') {
        const error = translationError(`Translation ended before completion (${reason})`);
        error.critical = reason === 'content_filter';
        throw error;
    }
    return reason === 'stop';
}

/** @param {Object} request Queued HTTP attempt. @param {string} phase Current state. @param {Object} details Timing metadata. @returns {void} */
function reportTranslationRequestStatus(request, phase, details = {}) {
    if (!request.reportStatus || (request.signal && request.signal.aborted)) return;
    const signature = `${phase}:${details.retryAfterMs || 0}`;
    if (signature === request.lastStatus) return;
    request.lastStatus = signature;
    request.reportStatus(phase, details);
}

function withTranslationRequest(settings, consumeResponse, signal, reportStatus) {
    return new Promise((resolve, reject) => {
        if (signal && signal.aborted) {
            reject(translationAbortError());
            return;
        }
        const request = { limits: requestLimits(settings), consumeResponse, resolve, reject, signal, reportStatus };
        request.cancelQueued = () => {
            const index = translationRequestQueue.indexOf(request);
            if (index === -1) return;
            translationRequestQueue.splice(index, 1);
            signal.removeEventListener('abort', request.cancelQueued);
            reject(translationAbortError());
            drainTranslationRequests();
        };
        if (signal) signal.addEventListener('abort', request.cancelQueued, { once: true });
        translationRequestQueue.push(request);
        reportTranslationRequestStatus(request, 'queued');
        drainTranslationRequests();
    });
}

function drainTranslationRequests() {
    if (!translationHistoryReady) {
        loadTranslationHistory();
        if (!translationHistoryReady) return;
    }
    if (translationRateLimitTimer !== null) {
        clearTimeout(translationRateLimitTimer);
        translationRateLimitTimer = null;
    }
    const now = Date.now();
    while (translationRequestStarts.length && translationRequestStarts[0] <= now - 60000) {
        translationRequestStarts.shift();
    }

    while (translationRequestQueue.length) {
        // Preserve FIFO among eligible requests; an old stricter configuration
        // must not block a new request that has an available permit.
        const index = translationRequestQueue.findIndex(request => activeTranslationRequests < request.limits.concurrency
            && (request.limits.rpm === null || translationRequestStarts.length < request.limits.rpm));
        if (index === -1) break;
        const [next] = translationRequestQueue.splice(index, 1);
        if (next.signal) next.signal.removeEventListener('abort', next.cancelQueued);
        activeTranslationRequests++;
        translationRequestStarts.push(Date.now());
        saveTranslationHistory();
        reportTranslationRequestStatus(next, 'translating');
        runTranslationRequest(next);
    }
    let nextRateDelay = Infinity;
    for (const request of translationRequestQueue) {
        if (request.limits.rpm !== null && translationRequestStarts.length >= request.limits.rpm) {
            const retryAfterMs = Math.max(1, translationRequestStarts[translationRequestStarts.length - request.limits.rpm] + 60000 - Date.now());
            reportTranslationRequestStatus(request, 'rate_limited', { retryAfterMs });
            if (activeTranslationRequests < request.limits.concurrency) nextRateDelay = Math.min(nextRateDelay, retryAfterMs);
        } else reportTranslationRequestStatus(request, 'queued');
    }
    if (translationRequestQueue.some(request => activeTranslationRequests < request.limits.concurrency
        && request.limits.rpm !== null && translationRequestStarts.length >= request.limits.rpm)) {
        translationRateLimitTimer = setTimeout(() => {
            translationRateLimitTimer = null;
            drainTranslationRequests();
        }, nextRateDelay);
    }
}

async function runTranslationRequest(request) {
    // Sending the "translating" status can discover a disconnected Port and
    // abort its signal before this request installs its active abort listener.
    if (request.signal && request.signal.aborted) {
        request.reject(translationAbortError());
        activeTranslationRequests--;
        drainTranslationRequests();
        return;
    }
    const controller = new AbortController();
    let timeoutId;
    let cancelActive;
    const cancelled = new Promise((_, reject) => {
        cancelActive = () => {
            reject(translationAbortError());
            controller.abort();
        };
        if (request.signal) request.signal.addEventListener('abort', cancelActive, { once: true });
    });
    const timeout = new Promise((_, reject) => {
        timeoutId = setTimeout(() => {
            reject(new Error('Translation request timed out after 180 seconds'));
            controller.abort();
        }, TRANSLATION_REQUEST_TIMEOUT_MS);
    });
    try {
        const result = await Promise.race([request.consumeResponse(controller.signal, () => controller.abort()), timeout, cancelled]);
        request.resolve(result);
    } catch (error) {
        request.reject(error);
    } finally {
        clearTimeout(timeoutId);
        if (request.signal) request.signal.removeEventListener('abort', cancelActive);
        activeTranslationRequests--;
        drainTranslationRequests();
    }
}

/**
 * 辅助函数：安全提取字幕项的 ID 与文本（支持对象 { id, text } 或纯字符串）
 */
function getItemId(item, index) {
    return (item && typeof item === 'object' && item.id !== undefined) ? item.id : index;
}

function getItemText(item) {
    return (item && typeof item === 'object' && item.text !== undefined) ? item.text : String(item);
}

/**
 * 将扩展的目标语言代码映射为发给 LLM 的清晰、无歧义的人类自然语言名称。
 *
 * @param {string} secondLang - 语言代码 (如 "zh-CN", "ja-JP", "tr-TR")。
 * @returns {string} 人类自然语言名称 (如 "Simplified Chinese", "Japanese", "Turkish")。
 */
function getLanguageName(secondLang) {
    const langMap = {
        'zh-CN': 'Simplified Chinese',
        'zh-HK': 'Traditional Chinese',
        'en-US': 'English',
        'ja-JP': 'Japanese',
        'ko-KR': 'Korean',
        'es-419': 'Spanish (Latin America)',
        'es-ES': 'Spanish (Spain)',
        'pt-BR': 'Portuguese (Brazil)',
        'fr-FR': 'French',
        'de-DE': 'German',
        'it-IT': 'Italian',
        'ru-RU': 'Russian',
        'tr-TR': 'Turkish',
        'hi-IN': 'Hindi',
        'pl-PL': 'Polish',
        'nl-NL': 'Dutch',
        'sv-SE': 'Swedish',
        'fi-FI': 'Finnish',
        'no-NO': 'Norwegian',
        'da-DK': 'Danish',
        'cs-CZ': 'Czech',
        'hu-HU': 'Hungarian',
        'ro-RO': 'Romanian',
        'uk-UA': 'Ukrainian',
        'el-GR': 'Greek',
        'he-IL': 'Hebrew',
        'tl-PH': 'Tagalog (Filipino)',
        'ar-SA': 'Arabic',
        'vi-VN': 'Vietnamese',
        'th-TH': 'Thai',
        'id-ID': 'Indonesian',
        'ms-MY': 'Malay'
    };
    return langMap[secondLang] || secondLang;
}

/**
 * 构建发送给 LLM 的 Payload，采用全集绝对 Cue ID 锚点 `[ID:${item.id}]` 格式。
 * 单行台词内部的换行符被转义为 ` ||| `，严格保证 1 行对 1 锚点，彻底杜绝模型重新编号引发的错位。
 *
 * @param {Array<Object|string>} lines - 待翻译的原文字幕数组 (对象 { id, text } 或纯字符串)。
 * @param {Object} settings - 扩展设置。
 * @returns {Object} 包含模型 API 请求体的 Payload 对象。
 */
function buildTranslationPayload(lines, settings) {
    const { secondLang, aiModel, reasoningEnabled } = settings;
    const reasoningOn = reasoningEnabled !== false;
    const isOpenAIReason = aiModel && (aiModel.includes('o1') || aiModel.includes('o3'));
    const targetLangName = getLanguageName(secondLang);

    let effortPrompt = "";
    if (!reasoningOn) {
        effortPrompt = "\n[CRITICAL WARNING]: SKIP ALL REASONING. IMMEDIATELY output the final PAL-Align text.";
    }

    // 构造物理锚点输入：[ID:${item.id}] 文本，换行符转义为 |||
    const promptLines = lines.map((item, index) => `[ID:${getItemId(item, index)}] ${getItemText(item).replace(/\r?\n/g, ' ||| ')}`);

    const payload = {
        model: aiModel || "gpt-3.5-turbo",
        messages: [
            {
                role: "system",
                content: `You are an expert anime subtitle translator. Translate each subtitle line into ${targetLangName}.
HARD PHYSICAL ALIGNMENT RULES:
1. You MUST strictly preserve the exact [ID:number] physical anchor tag at the start of every line.
2. Keep a strict 1-to-1 mapping for every ID tag. DO NOT omit any [ID:number] tag or merge lines.
3. If a line contains ' ||| ', preserve the ' ||| ' separator in the translated line!
4. Format output strictly line by line without markdown formatting or code blocks:
[ID:0] translated text 0
[ID:1] translated text 1${effortPrompt}`
            },
            { role: "user", content: promptLines.join('\n') }
        ],
        temperature: 0.1
    };

    if (isOpenAIReason) {
        payload.reasoning_effort = reasoningOn ? "medium" : "low";
    } else if (!reasoningOn) {
        payload.reasoning = { enabled: false };
    }

    return payload;
}

function buildRequestHeaders(apiKey) {
    const headers = {
        'Content-Type': 'application/json',
        'HTTP-Referer': 'https://www.crunchyroll.com',
        'X-Title': 'CR Dual Subs Plugin'
    };
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    return headers;
}

/**
 * 解析 PAL-Align 物理锚点输出 `[ID:${item.id}] 译文`。
 * 精确按照 item.id 匹配，杜绝由于模型跳过前几句引发的索引归零移位。
 *
 * @param {string} content - 模型输出文本。
 * @param {Array<Object|string>} lines - 原始原文数组。
 * @returns {Object} { translatedArray, validKeysCount, missingIndices, parsedMap }
 */
function parsePalAlignOutput(content, lines) {
    const cleaned = content.trim().replace(/```[a-z]*/gi, '').trim();
    const translatedArray = lines.map(() => null);
    const missingIndices = [];
    const parsedMap = {};

    const rawLines = cleaned.split(/\r?\n/);
    let currentCid = null;

    for (const rawLine of rawLines) {
        const lineStr = rawLine.trim();
        if (!lineStr) continue;

        const match = lineStr.match(/^\[ID:(\d+)\]\s*(.*)$/);
        if (match) {
            currentCid = parseInt(match[1], 10);
            const val = match[2].trim().replace(/\s*\|\|\|\s*/g, '\n');
            if (val) parsedMap[currentCid] = val;
        } else if (currentCid !== null) {
            const valClean = lineStr.replace(/\s*\|\|\|\s*/g, '\n');
            const existing = parsedMap[currentCid] || "";
            parsedMap[currentCid] = existing ? `${existing}\n${valClean}` : valClean;
        }
    }

    let validKeysCount = 0;
    for (let i = 0; i < lines.length; i++) {
        const id = getItemId(lines[i], i);
        if (parsedMap[id] !== undefined && String(parsedMap[id]).trim() !== "") {
            translatedArray[i] = String(parsedMap[id]).trim();
            validKeysCount++;
        } else {
            missingIndices.push(i);
        }
    }

    return { translatedArray, validKeysCount, missingIndices, parsedMap };
}

/**
 * 兼容性 JSON 解析器（当模型忽略物理锚点直接返回 JSON 时的降级解析）。
 *
 * @param {string} content - 模型输出文本。
 * @param {Array<Object|string>} lines - 原始原文数组。
 * @returns {Object} { translatedArray, validKeysCount, missingIndices }
 */
function parseJsonTranslations(content, lines) {
    const cleaned = content.trim().replace(/```json/gi, '').replace(/```/g, '').trim();
    const translatedArray = lines.map(() => null);
    const missingIndices = [];

    const first = cleaned.indexOf('{');
    const last = cleaned.lastIndexOf('}');
    if (first === -1 || last === -1 || last <= first) {
        return { translatedArray, validKeysCount: 0, missingIndices: lines.map((_, i) => i) };
    }

    try {
        const parsedObj = JSON.parse(cleaned.substring(first, last + 1));
        let validKeysCount = 0;

        for (let i = 0; i < lines.length; i++) {
            const id = getItemId(lines[i], i);
            // Object cues carry absolute IDs. Mixing these with positional keys
            // can silently assign another cue's translation to a missing ID.
            let translatedLine = Object.prototype.hasOwnProperty.call(parsedObj, id) ? parsedObj[id] : undefined;
            if (translatedLine !== undefined && translatedLine !== null) {
                if (typeof translatedLine === 'object') {
                    translatedLine = translatedLine.translation || translatedLine.text || translatedLine.target || translatedLine.content || JSON.stringify(translatedLine);
                }
                const str = String(translatedLine).trim();
                if (str !== "" && str !== "[object Object]") {
                    translatedArray[i] = str;
                    validKeysCount++;
                } else {
                    missingIndices.push(i);
                }
            } else {
                missingIndices.push(i);
            }
        }
        return { translatedArray, validKeysCount, missingIndices };
    } catch (e) {
        return { translatedArray, validKeysCount: 0, missingIndices: lines.map((_, i) => i) };
    }
}

/**
 * 统一解析入口：优先走 PAL-Align 物理锚点解析，失败则降级走 JSON 解析。
 * 包含软卡点阈值判断。
 *
 * @param {string} content - 模型响应文本。
 * @param {Array<string>} lines - 原始原文数组。
 * @returns {Object} { translatedArray, missingIndices }
 */
function parseModelTranslations(content, lines) {
    let res = parsePalAlignOutput(content, lines);
    if (res.validKeysCount === 0) {
        res = parseJsonTranslations(content, lines);
    }

    const minRequiredKeys = Math.max(1, Math.ceil(lines.length * 0.6));
    if (res.validKeysCount < minRequiredKeys) {
        throw new Error(`LLM alignment failed: expected at least ${minRequiredKeys} keys, but only matched ${res.validKeysCount}`);
    }

    return res;
}

/**
 * 方案二：漏句增量二次补译 (Incremental Repair Batch)。
 * 当主批次成功翻译了大部分台词但遗漏了少数尾句/漏行 (missingIndices) 时，
 * 触发一次极小的增量补救 API 请求，单独补译漏掉的这几行。
 *
 * @param {Array<number>} missingIndices - 缺失句在原数组中的索引。
 * @param {Array<string>} lines - 原始台词数组。
 * @param {Object} settings - 扩展配置。
 * @returns {Promise<Object>} { [origIndex]: repairedText } 补译字典。
 */
async function repairMissingCues(missingIndices, lines, settings, signal, reportStatus) {
    if (!missingIndices || missingIndices.length === 0) return {};
    // 如果缺失行超过 40%，说明整体质量差，交给主重试循环，不进行微型增量补译
    if (missingIndices.length > Math.ceil(lines.length * 0.4)) return {};

    const repairLines = missingIndices.map(idx => lines[idx]);
    const payload = buildTranslationPayload(repairLines, settings);
    const headers = buildRequestHeaders(settings.apiKey);

    try {
        const data = await withTranslationRequest(settings, async (signal, abortRequest) => {
            const res = await fetchTranslation(settings.apiUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal }, abortRequest);
            if (!res.ok) {
                const errorText = await res.text();
                throw translationError(`HTTP ${res.status}: ${sanitizeTranslationError(errorText, settings).substring(0, 40)}`, res.status);
            }
            return res.json();
        }, signal, reportStatus);
        if (!data) return {};
        checkCompletionError(data);
        const content = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
        if (!content) return {};

        let parsed = parsePalAlignOutput(content, repairLines);
        if (!parsed.validKeysCount) parsed = parseJsonTranslations(content, repairLines);
        const { translatedArray, validKeysCount } = parsed;
        const repairedMap = {};

        if (validKeysCount > 0) {
            missingIndices.forEach((origIndex, i) => {
                if (translatedArray[i] != null) {
                    repairedMap[origIndex] = translatedArray[i];
                }
            });
        }
        return repairedMap;
    } catch (e) {
        if ((signal && signal.aborted) || translationFailure(e).critical) throw e;
        return {};
    }
}

/**
 * 流式增量解析器：按 `[ID:X]` 物理锚点逐行提取流式文本，用于实时上屏。
 *
 * @param {string} content - 累积的流式文本。
 * @param {Array<Object|string>} lines - 本批次字幕，用于匹配绝对 ID。
 * @returns {Object} { [cid]: text }
 */
function extractPartialTranslations(content, lines) {
    const result = {};
    const cleaned = content.replace(/```[a-z]*/gi, '');
    const allowedIds = new Set(lines.map((item, index) => String(getItemId(item, index))));

    // 优先匹配 [ID:X] 锚点
    const regex = /\[ID:(\d+)\]\s*([^\r\n]*)/g;
    let match;
    let foundAnchors = false;

    while ((match = regex.exec(cleaned)) !== null) {
        foundAnchors = true;
        const cid = parseInt(match[1], 10);
        if (allowedIds.has(String(cid))) {
            const val = match[2].trim().replace(/\s*\|\|\|\s*/g, '\n');
            result[cid] = val;
        }
    }

    // 若流式文本中尚未出现 [ID:X]，降级走 JSON 边界匹配
    if (!foundAnchors) {
        for (let i = 0; i < lines.length; i++) {
            const id = getItemId(lines[i], i);
            const keyPattern = new RegExp(`"${id}"\\s*:`);
            const matchJson = keyPattern.exec(cleaned);
            if (!matchJson) continue;

            let p = matchJson.index + matchJson[0].length;
            while (p < cleaned.length && (cleaned[p] === ' ' || cleaned[p] === '\t' || cleaned[p] === '\r' || cleaned[p] === '\n')) p++;
            if (cleaned[p] !== '"') continue;
            p++;

            let val = '';
            while (p < cleaned.length) {
                const c = cleaned[p];
                if (c === '\\') {
                    val += cleaned[p] + (cleaned[p + 1] || '');
                    p += 2;
                    continue;
                }
                if (c === '"') break;
                val += c;
                p++;
            }
            result[id] = val;
        }
    }

    return result;
}

/** Parse each completed PAL line once; only the unfinished line changes per token. */
function createStreamingTranslationParser(lines) {
    const allowedIds = new Set(lines.map((item, i) => String(getItemId(item, i))));
    const values = Object.create(null), emitted = Object.create(null), dirty = new Set();
    let pending = '', fallback = '', hasAnchor = false, currentId = null, committedText = '';
    const setValue = (id, value) => {
        if (id !== null && allowedIds.has(String(id)) && values[id] !== value) {
            values[id] = value;
            dirty.add(String(id));
        }
    };
    const readLine = (raw, complete) => {
        const line = raw.trim();
        if (!line || line.startsWith('```')) return;
        const match = line.match(/^\[ID:(\d+)\]\s*(.*)$/);
        if (match) {
            hasAnchor = true;
            fallback = '';
            const id = allowedIds.has(String(Number(match[1]))) ? String(Number(match[1])) : null;
            const value = match[2].trim().replace(/\s*\|\|\|\s*/g, '\n');
            setValue(id, value);
            if (complete) { currentId = id; committedText = value; }
        } else if (currentId !== null && (complete || (!line.startsWith('[') && !line.startsWith('`')))) {
            const value = [committedText, line.replace(/\s*\|\|\|\s*/g, '\n')].filter(Boolean).join('\n');
            setValue(currentId, value);
            if (complete) committedText = value;
        }
    };
    return {
        push(delta) {
            if (!hasAnchor) fallback += delta;
            pending += delta;
            let newline;
            while ((newline = pending.indexOf('\n')) !== -1) {
                readLine(pending.slice(0, newline), true);
                pending = pending.slice(newline + 1);
            }
            readLine(pending, false);
        },
        takeChanges() {
            // JSON is a compatibility path. Scan it only at the throttled flush,
            // rather than rebuilding one regex per cue for every token.
            if (!hasAnchor && fallback) {
                const partial = extractPartialTranslations(fallback, lines);
                Object.keys(partial).forEach(id => setValue(id, partial[id]));
            }
            const changes = {};
            for (const id of dirty) {
                if (emitted[id] !== values[id]) { changes[id] = values[id]; emitted[id] = values[id]; }
            }
            dirty.clear();
            return changes;
        }
    };
}

function createPartialTranslationEmitter(lines, postMessage) {
    const parser = createStreamingTranslationParser(lines);
    let timer = null, lastSent = -Infinity;
    const flush = () => {
        if (timer !== null) clearTimeout(timer);
        timer = null;
        const changes = parser.takeChanges();
        if (Object.keys(changes).length) {
            lastSent = Date.now();
            postMessage({ type: 'partial', translations: changes });
        }
    };
    return {
        push(delta) {
            parser.push(delta);
            const remaining = 100 - (Date.now() - lastSent);
            if (remaining <= 0) flush();
            else if (timer === null) timer = setTimeout(flush, remaining);
        },
        flush,
        cancel() { if (timer !== null) clearTimeout(timer); timer = null; }
    };
}

async function handleBatchTranslation(lines, settings, signal, reportStatus) {
    const { secondLang, transEngine, apiUrl, aiModel, apiKey, reasoningEnabled } = settings;
    const MAX_RETRIES = 4; // 增加重试上限到 4 次，应对 OpenRouter 上游 502 节点抖动

    if (transEngine === 'custom_llm' && apiUrl) {
        const payload = buildTranslationPayload(lines, settings);
        const headers = buildRequestHeaders(apiKey);

        // ====================================================
        // ✨ AI Model API auto-retry loop
        // ====================================================
        let lastError = null;
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const data = await withTranslationRequest(settings, async (signal, abortRequest) => {
                    const res = await fetchTranslation(apiUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal }, abortRequest);

                    if (!res.ok) {
                        const errorText = await res.text();
                        const status = res.status;

                        throw translationError(`HTTP ${status}: ${sanitizeTranslationError(errorText, settings).substring(0, 40)}`, status);
                    }

                    return res.json();
                }, signal, reportStatus);
                
                // ✨ 核心修复：就算 HTTP 状态码是 200 OK，也要校验 JSON 内部是否包裹了 error 对象（如 OpenRouter 返回的上游 Nvidia 502 错误）
                checkCompletionError(data);

                if (!data.choices || !data.choices[0] || !data.choices[0].message) {
                    throw new Error("Interface returned malformed data, missing choices[0].message");
                }

                const content = (data.choices[0].message.content || '').trim();
                const parsedRes = parseModelTranslations(content, lines);
                let translatedArray = parsedRes.translatedArray;

                const autoRepairOn = settings.autoRepairEnabled !== false;
                // ✨ 方案二：漏句增量二次补译 (用户可选开启，当模型漏掉尾句或少数 Cue 时自动救援)
                if (autoRepairOn && parsedRes.missingIndices && parsedRes.missingIndices.length > 0) {
                    const repairedMap = await repairMissingCues(parsedRes.missingIndices, lines, settings, signal, reportStatus);
                    Object.keys(repairedMap).forEach(idxStr => {
                        const idx = parseInt(idxStr, 10);
                        translatedArray[idx] = repairedMap[idx];
                    });
                }

                return translatedArray;

            } catch (e) {
                if (signal && signal.aborted) throw e;
                lastError = e;
                // 如果是Critical error，停止重试
                if (translationFailure(e).critical) throw e;

                // 如果已经达到最大重试次数，抛出最终错误
                if (attempt === MAX_RETRIES) break;

                // 计算退避延迟 (Exponential Backoff)，如果是 429 或 502/503 错误则惩罚时间翻倍
                let delay = 1500 * attempt;
                if (e.message.includes('429') || e.message.includes('502') || e.message.includes('503') || e.message.includes('overloaded')) {
                    delay = 2000 * attempt;
                }

                console.warn(`[CR Bilingual Subtitles] Model request failed or overloaded, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`, sanitizeTranslationError(e.message, settings));
                if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
                await waitForTranslationRetry(delay, signal);
            }
        }

        throw new Error(`Retried ${MAX_RETRIES} attempts, failed: ${lastError.message}`);

    } else {
        // ====================================================
        // ✨ Google 机翻 自动重试循环
        // ====================================================
        const tl = secondLang === 'zh-HK' ? 'zh-TW' : secondLang.split('-')[0];
        const delimiter = '\n\n|||\n\n'; 
        const joinedText = lines.map(getItemText).join(delimiter);
        const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${tl}&dt=t&q=${encodeURIComponent(joinedText)}`;
        
        let lastError = null;
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const data = await withTranslationRequest(settings, async (signal, abortRequest) => {
                    const res = await fetchTranslation(url, { signal }, abortRequest);
                    if (!res.ok) {
                        await res.text();
                        throw translationError(`HTTP ${res.status}`, res.status);
                    }
                    return res.json();
                }, signal, reportStatus);
                const fullTranslatedText = data[0].map(item => item[0]).join('');
                
                let translatedArray = fullTranslatedText.split(/\n\n\|\|\|\n\n/);
                if (translatedArray.length < lines.length) {
                    translatedArray = fullTranslatedText.split('\n\n'); 
                }
                
                if (translatedArray.length !== lines.length) throw new Error('Google translation alignment failed');
                return translatedArray.map(text => text.trim() || null);

            } catch (e) {
                if (signal && signal.aborted) throw e;
                lastError = e;
                if (translationFailure(e).critical) throw e;
                if (attempt === MAX_RETRIES) break;
                
                let delay = 1500 * attempt;
                if (e.message.includes('429')) delay = 3000 * attempt; // Google 429 惩罚期更长
                
                console.warn(`[CR Bilingual Subtitles] Google translation failed, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
                if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
                await waitForTranslationRetry(delay, signal);
            }
        }
        
        throw new Error(`Google 机翻重试 ${MAX_RETRIES} 次后失败: ${lastError.message}`);
    }
}

// ====================================================
// ✨ 流式翻译：开启 stream:true，逐 token 解析并实时回传 partial，结束回传 done
// 兼容两种情况：
//   1) 支持 SSE 的端点 -> 解析 data: 行，增量拼出 content
//   2) 不支持 stream 的端点 -> 回退为一次性解析整包 chat completion
// ====================================================
async function handleStreamTranslation(lines, settings, port, signal, reportStatus) {
    const { transEngine, apiUrl, aiModel, apiKey } = settings;
    const postMessage = (message) => {
        if (!signal || !signal.aborted) port.postMessage(message);
    };

    // 非 custom_llm（如 Google 机翻）无法流式，直接走批量逻辑后回传 done
    if (transEngine !== 'custom_llm' || !apiUrl) {
        try {
            const res = await handleBatchTranslation(lines, settings, signal, reportStatus);
            postMessage(translationSuccess(res, lines));
        } catch (e) {
            postMessage({ type: 'done', success: false, ...translationFailure(e, settings) });
        }
        return;
    }

    const payload = buildTranslationPayload(lines, settings);
    payload.stream = true;
    const headers = buildRequestHeaders(apiKey);

    const MAX_RETRIES = 3;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const fullContent = await withTranslationRequest(settings, async (requestSignal, abortRequest) => {
                const res = await fetchTranslation(apiUrl, { method: 'POST', headers, body: JSON.stringify(payload), signal: requestSignal }, abortRequest);

                if (!res.ok) {
                    const errorText = await res.text();
                    const status = res.status;
                    throw translationError(`HTTP ${status}: ${sanitizeTranslationError(errorText, settings).substring(0, 40)}`, status);
                }

                if (!res.body || !res.body.getReader) {
                    throw new Error("Endpoint does not support streaming response body");
                }

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                let rawBody = '';
                let fullContent = '';    // SSE content 增量（最终答案）
                let gotSSE = false;      // 是否真的收到了 SSE data: 增量
                let streamDone = false;
                let finishedNormally = false;
                const partials = createPartialTranslationEmitter(lines, message => {
                    if (!requestSignal.aborted) postMessage(message);
                });
                requestSignal.addEventListener('abort', partials.cancel, { once: true });
                const readEventLine = (rawLine) => {
                    const line = rawLine.trim();
                    if (!line.startsWith('data:')) return;
                    gotSSE = true;
                    rawBody = ''; // Once SSE is identified, the JSON fallback no longer needs it.
                    const data = line.slice(5).trim();
                    if (data === '[DONE]') { streamDone = true; return; }
                    if (!data) return;
                    const envelope = JSON.parse(data);
                    if (checkCompletionError(envelope)) finishedNormally = true;
                    const choice = (envelope.choices && envelope.choices[0]) || {};
                    const delta = choice.delta || {};
                    const content = delta.content || (choice.message && choice.message.content) || '';
                    // Reasoning drafts never enter either the parser or the subtitle channel.
                    if (typeof content === 'string' && content) {
                        fullContent += content;
                        partials.push(content);
                    }
                };

                try {
                    while (true) {
                        const { done, value } = await reader.read();
                        if (done) {
                            const tail = decoder.decode();
                            buffer += tail;
                            if (!gotSSE) rawBody += tail;
                            if (buffer.trim()) readEventLine(buffer);
                            break;
                        }
                        const chunkStr = decoder.decode(value, { stream: true });
                        buffer += chunkStr;
                        if (!gotSSE) rawBody += chunkStr;

                        let nl;
                        while ((nl = buffer.indexOf('\n')) !== -1) {
                            const line = buffer.slice(0, nl);
                            buffer = buffer.slice(nl + 1);
                            readEventLine(line);
                            if (streamDone) break;
                        }
                        if (streamDone) break;
                    }
                    if (gotSSE && !streamDone && !finishedNormally) throw new Error('Incomplete streaming response');
                    if (!gotSSE) {
                        const envelope = JSON.parse(rawBody);
                        checkCompletionError(envelope);
                        fullContent = (envelope.choices && envelope.choices[0] && envelope.choices[0].message && envelope.choices[0].message.content) || '';
                    }
                    partials.flush();
                    return fullContent;
                } finally {
                    partials.cancel();
                    requestSignal.removeEventListener('abort', partials.cancel);
                    await reader.cancel().catch(() => {});
                    reader.releaseLock();
                }
            }, signal, reportStatus);
            if (!fullContent.trim()) throw new Error('No translation content in response');
            const parsedRes = parseModelTranslations(fullContent, lines);
            let translatedArray = parsedRes.translatedArray;

            const autoRepairOn = settings.autoRepairEnabled !== false;
            // ✨ 方案二：漏句增量二次补译 (用户可选开启)
            if (autoRepairOn && parsedRes.missingIndices && parsedRes.missingIndices.length > 0) {
                const repairedMap = await repairMissingCues(parsedRes.missingIndices, lines, settings, signal, reportStatus);
                Object.keys(repairedMap).forEach(idxStr => {
                    const idx = parseInt(idxStr, 10);
                    translatedArray[idx] = repairedMap[idx];
                });
            }

            postMessage(translationSuccess(translatedArray, lines));
            return;

        } catch (e) {
            if (signal && signal.aborted) return;
            lastError = e;
            if (translationFailure(e).critical) {
                postMessage({ type: 'done', success: false, ...translationFailure(e, settings) });
                return;
            }
            if (attempt === MAX_RETRIES) break;

            let delay = 1500 * attempt;
            if (e.message.includes('429') || e.message.includes('502') || e.message.includes('503') || e.message.includes('overloaded')) {
                delay = 2000 * attempt;
            }

            console.warn(`[CR Bilingual Subtitles] Stream request failed or overloaded, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`, sanitizeTranslationError(e.message, settings));
            if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
            await waitForTranslationRetry(delay, signal);
        }
    }

    postMessage({ type: 'done', success: false, ...translationFailure(lastError, settings), error: sanitizeTranslationError(`Retried ${MAX_RETRIES} attempts, failed: ${lastError.message}`, settings) });
}
