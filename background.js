// ==========================================
// background.js - PAL-Align ID anchoring, bounded retries, streaming and MV3 cache
// ==========================================

if (typeof CRSettings === 'undefined' && typeof importScripts === 'function') {
    try { importScripts('settings.js'); } catch (_) {}
}

chrome.runtime.onMessage.addListener((request, sender, sendResponse) => {
    if (!request || typeof request !== 'object') return;
    if (request.action === 'clear_translation_cache') {
        clearPersistentTranslationCache()
            .then(result => sendResponse(result))
            .catch(err => sendResponse({
                success: false,
                error: sanitizeTranslationError(err && err.message ? err.message : 'Could not clear the saved translation cache.')
            }));
        return true;
    }
});

// Long-lived Port channel: content script receives streaming partial updates and final results.
chrome.runtime.onConnect.addListener((port) => {
    if (!port || !['translate_stream', 'translate_batch'].includes(port.name)) return;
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
        if (!msg || typeof msg !== 'object' || msg.action === 'ping' || started || controller.signal.aborted) return;
        if (msg.action === port.name) {
            started = true;
            try {
                if (!Array.isArray(msg.lines) || !msg.settings || typeof msg.settings !== 'object') {
                    throw translationError('Invalid translation request payload.', 400);
                }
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
const CACHE_IO_TIMEOUT_MS = 1000;
const CACHE_LOAD_TIMEOUT = Symbol('cache_load_timeout');
const cacheTextEncoder = new TextEncoder();

const translationCacheEntries = new Map();
let translationCacheBytes = 512; // Conservative JSON envelope/key overhead.
let translationCacheLoaded = false;
let translationCacheLoadSucceeded = false;
let translationCacheLoad = null;
let translationCacheGeneration = 0;
let translationCacheWrites = Promise.resolve();
let translationCacheDirty = false;
let translationCacheFlushQueued = false;
let translationCacheRequestSequence = 0;
const translationCacheActiveRequests = new Set();
const translationCacheRevalidations = new Map();
const inFlightTranslations = new Map();

/**
 * Compute conservative serialized byte size for a cache entry, accounting for UTF-8 expansion.
 *
 * @param {string} key - SHA-256 cache key.
 * @param {string} text - Completed translation text.
 * @returns {number} Conservative byte size.
 */
function cacheEntryBytes(key, text) {
    const serialized = JSON.stringify([key, text]);
    const utf8Bytes = cacheTextEncoder.encode(serialized).length + 2;
    return Math.max(2 * (serialized.length + 1), utf8Bytes);
}

/**
 * Insert or refresh an entry in the bounded LRU memory cache.
 *
 * @param {string} key - SHA-256 cache key.
 * @param {string} text - Completed translation text.
 * @returns {void}
 */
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

/**
 * Read persisted cache snapshot from chrome.storage.local with a bounded timeout.
 *
 * @param {Object} storage - chrome.storage.local reference.
 * @returns {Promise<{ ok: boolean, entries: Array }>} Read outcome and validated entries.
 */
async function readPersistedCacheSnapshot(storage) {
    if (!storage) return { ok: false, entries: [] };
    let timer;
    try {
        const result = await Promise.race([
            Promise.resolve().then(() => storage.get(TRANSLATION_CACHE_KEY)),
            new Promise(resolve => { timer = setTimeout(() => resolve(CACHE_LOAD_TIMEOUT), CACHE_IO_TIMEOUT_MS); })
        ]);
        if (result === CACHE_LOAD_TIMEOUT) return { ok: false, entries: [] };
        const data = result && result[TRANSLATION_CACHE_KEY];
        const entries = [];
        if (data && data.version === 1 && Array.isArray(data.entries)) {
            for (const entry of data.entries) {
                if (Array.isArray(entry) && /^[a-f0-9]{64}$/.test(entry[0]) && typeof entry[1] === 'string' && entry[1].trim()) {
                    entries.push([entry[0], entry[1]]);
                }
            }
        }
        return { ok: true, entries };
    } catch (_) {
        return { ok: false, entries: [] };
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Merge disk entries underneath newer in-memory entries while respecting LRU limits.
 *
 * @param {Array<Array<string>>} diskEntries - Entries loaded from storage.
 * @returns {void}
 */
function mergePersistedCacheEntries(diskEntries) {
    const newerEntries = [...translationCacheEntries];
    const newerKeys = new Set(newerEntries.map(([k]) => k));
    translationCacheEntries.clear();
    translationCacheBytes = 512;
    for (const [key, value] of diskEntries) {
        if (!newerKeys.has(key) && !translationCacheRevalidations.has(key)) {
            putTranslationCacheEntry(key, value);
        }
    }
    for (const [key, value] of newerEntries) {
        putTranslationCacheEntry(key, value);
    }
}

/**
 * Load bounded cache once; if storage times out or fails, mark load incomplete
 * so subsequent writes never overwrite existing disk entries with an empty snapshot.
 *
 * @returns {Promise<void>}
 */
function loadPersistentTranslationCache() {
    if (translationCacheLoaded && translationCacheLoadSucceeded) return Promise.resolve();
    if (translationCacheLoad) return translationCacheLoad;
    const generation = translationCacheGeneration;
    const storage = chrome.storage && chrome.storage.local;
    if (!storage) {
        translationCacheLoaded = true;
        translationCacheLoadSucceeded = false;
        return Promise.resolve();
    }
    const loadPromise = readPersistedCacheSnapshot(storage).then(snapshot => {
        if (generation !== translationCacheGeneration) return;
        if (snapshot.ok) {
            mergePersistedCacheEntries(snapshot.entries);
            translationCacheLoadSucceeded = true;
            translationCacheLoaded = true;
        } else {
            translationCacheLoadSucceeded = false;
        }
    }).catch(() => {
        if (generation === translationCacheGeneration) {
            translationCacheLoadSucceeded = false;
        }
    }).finally(() => {
        if (translationCacheLoad === loadPromise) {
            translationCacheLoad = null;
        }
    });
    translationCacheLoad = loadPromise;
    return loadPromise;
}

/**
 * Coalesce serialized best-effort writes. Refuses to overwrite disk unless disk
 * state was safely loaded (or recovered and merged first).
 *
 * @param {number} generation - Clear generation of the writer.
 * @returns {void}
 */
function queueTranslationCacheWrite(generation) {
    const storage = chrome.storage && chrome.storage.local;
    if (!storage || generation !== translationCacheGeneration) return;
    translationCacheDirty = true;
    if (translationCacheFlushQueued) return;
    translationCacheFlushQueued = true;
    translationCacheWrites = translationCacheWrites.then(async () => {
        while (translationCacheDirty && generation === translationCacheGeneration) {
            translationCacheDirty = false;
            if (!translationCacheLoadSucceeded) {
                const recovery = await readPersistedCacheSnapshot(storage);
                if (generation !== translationCacheGeneration) return;
                if (!recovery.ok) {
                    // Preserve memory cache only; never overwrite an unreadable disk cache.
                    return;
                }
                mergePersistedCacheEntries(recovery.entries);
                translationCacheLoadSucceeded = true;
                translationCacheLoaded = true;
            }
            if (generation !== translationCacheGeneration) return;
            await storage.set({ [TRANSLATION_CACHE_KEY]: { version: 1, entries: [...translationCacheEntries] } });
        }
    }).catch(() => {}).finally(() => {
        translationCacheFlushQueued = false;
        if (translationCacheDirty && generation === translationCacheGeneration && translationCacheLoadSucceeded) {
            queueTranslationCacheWrite(translationCacheGeneration);
        }
    });
}

/**
 * Clear current state and invalidate older writers; report persistent-storage failure honestly.
 *
 * @returns {Promise<Object>} Result with success flag and optional error message.
 */
async function clearPersistentTranslationCache() {
    translationCacheGeneration++;
    translationCacheEntries.clear();
    translationCacheRevalidations.clear();
    translationCacheBytes = 512;
    translationCacheDirty = false;
    translationCacheLoaded = true;
    translationCacheLoad = null;
    const storage = chrome.storage && chrome.storage.local;
    let success = true;
    // An already-running write completes before this clear. Older queued writes
    // and requests are invalidated by the generation check and cannot refill it.
    translationCacheWrites = translationCacheWrites.then(async () => {
        if (storage) await storage.set({ [TRANSLATION_CACHE_KEY]: { version: 1, entries: [] } });
    }).catch(() => { success = false; });
    await translationCacheWrites;
    translationCacheLoadSucceeded = success;
    return success ? { success: true } : { success: false, error: 'Could not clear the saved translation cache.' };
}

/**
 * Normalize target language codes for Google Translate requests and cache keys.
 *
 * @param {string} secondLang - Configured target language code.
 * @returns {string} Normalized Google Translate target language code.
 */
function normalizeGoogleTargetLang(secondLang) {
    const raw = String(secondLang || 'zh-CN').trim();
    if (!raw) return 'zh-CN';
    const lower = raw.toLowerCase();
    if (lower === 'zh-cn' || lower === 'zh-sg' || lower === 'zh') return 'zh-CN';
    if (lower === 'zh-tw' || lower === 'zh-hk' || lower === 'zh-mo') return 'zh-TW';
    return lower.split('-')[0];
}

/**
 * Build opaque SHA-256 cache keys (excluding cueId so repeated signs share hits)
 * and collect ordered cache hits.
 *
 * @param {Array} lines - Requested source cues.
 * @param {Object} settings - Translation configuration.
 * @param {string} cacheContext - Stable episode/track identity.
 * @param {boolean} bypassCache - Force fresh translation.
 * @param {number} generation - Clear generation.
 * @param {number} requestSequence - Request start order.
 * @returns {Promise<Object|null>} Cache plan or null when caching is unavailable.
 */
async function makeTranslationCachePlan(lines, settings, cacheContext, bypassCache, generation, requestSequence) {
    if (typeof cacheContext !== 'string' || !cacheContext || typeof crypto === 'undefined' || !crypto.subtle) return null;
    try {
        await loadPersistentTranslationCache();
        const safeSettings = settings && typeof settings === 'object' ? settings : {};
        const identity = safeSettings.transEngine === 'google'
            ? [2, cacheContext, 'google', normalizeGoogleTargetLang(safeSettings.secondLang), safeSettings.transMode]
            : [2, cacheContext, safeSettings.transEngine, safeSettings.secondLang, safeSettings.transMode,
                safeSettings.apiUrl, safeSettings.aiModel, safeSettings.reasoningEnabled !== false];
        const encoder = new TextEncoder();
        const keys = await Promise.all(lines.map(async (item) => {
            const bytes = encoder.encode(JSON.stringify([...identity, getItemText(item)]));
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

/**
 * Persist completed translations into the bounded LRU cache.
 *
 * @param {Object|null} plan - Cache plan.
 * @param {Array} translations - Ordered final translations.
 * @param {AbortSignal} signal - Cancellation signal.
 * @returns {void}
 */
function rememberTranslationResults(plan, translations, signal) {
    if (!plan || plan.generation !== translationCacheGeneration || (signal && signal.aborted)) return;
    let changed = false;
    translations.forEach((text, i) => {
        if (typeof text !== 'string' || !text.trim()) return;
        if (plan.requestSequence < (translationCacheRevalidations.get(plan.keys[i]) || 0)) return;
        putTranslationCacheEntry(plan.keys[i], text);
        changed = true;
    });
    if (changed) queueTranslationCacheWrite(plan.generation);
}

/**
 * Create a reference-counted AbortController that aborts only when every attached waiter aborts.
 *
 * @returns {Object} Shared cancellation tracker.
 */
function createSharedCancellation() {
    const controller = new AbortController();
    const activeWaiters = new Set();
    const disposers = [];
    let released = false;

    const checkAbort = () => {
        if (!released && activeWaiters.size === 0 && !controller.signal.aborted) {
            controller.abort();
        }
    };

    return {
        signal: controller.signal,
        attach(waiterSignal) {
            if (released || controller.signal.aborted) return () => {};
            const token = Symbol('waiter');
            if (waiterSignal && waiterSignal.aborted) return () => {};
            activeWaiters.add(token);
            let detached = false;
            const detach = () => {
                if (detached) return;
                detached = true;
                activeWaiters.delete(token);
                if (waiterSignal) waiterSignal.removeEventListener('abort', onAbort);
                checkAbort();
            };
            const onAbort = () => detach();
            if (waiterSignal) waiterSignal.addEventListener('abort', onAbort, { once: true });
            disposers.push(() => {
                if (waiterSignal) waiterSignal.removeEventListener('abort', onAbort);
            });
            return detach;
        },
        finish() {
            released = true;
            disposers.splice(0).forEach(fn => fn());
        }
    };
}

/**
 * Handle a Port translation request with persistent caching, batch deduplication,
 * and cross-port in-flight coalescing.
 *
 * @param {Object} message - Port message payload.
 * @param {Function} postMessage - Safe Port message emitter.
 * @param {AbortSignal} signal - Port cancellation signal.
 * @returns {Promise<void>}
 */
async function handleTranslationPort(message, postMessage, signal) {
    const requestSequence = ++translationCacheRequestSequence;
    const generation = translationCacheGeneration;
    translationCacheActiveRequests.add(requestSequence);
    try {
        const lines = Array.isArray(message.lines) ? message.lines : [];
        const baseSettings = message.settings && typeof message.settings === 'object' ? message.settings : {};
        const bypassCache = message.bypassCache === true;
        const reportStatus = (phase, details = {}) => {
            if (!signal.aborted) postMessage({ type: 'status', phase, ...details });
        };

        const plan = await makeTranslationCachePlan(lines, baseSettings, message.cacheContext, bypassCache, generation, requestSequence);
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
        if (!missingIndices.length) {
            postMessage(translationSuccess(translations, lines));
            return;
        }

        const resolvedSettings = await resolveSettingsWithApiKey(baseSettings);
        if (signal.aborted) return;

        // Deduplicate identical source texts within the same batch and coalesce
        // across concurrent ports sharing the same cache key (unless bypassing cache).
        const attachedEntries = [];
        const ownedGroups = [];
        const ownedGroupByKey = new Map();
        const detachWaiters = [];
        const partialCleanups = [];

        for (const origIndex of missingIndices) {
            const cacheKey = plan ? plan.keys[origIndex] : null;
            const cueId = getItemId(lines[origIndex], origIndex);
            if (cacheKey && !bypassCache && inFlightTranslations.has(cacheKey)) {
                const entry = inFlightTranslations.get(cacheKey);
                detachWaiters.push(entry.attachWaiter(signal));
                const onPartial = text => {
                    if (!signal.aborted) postMessage({ type: 'partial', translations: { [cueId]: text } });
                };
                entry.partialListeners.add(onPartial);
                partialCleanups.push(() => entry.partialListeners.delete(onPartial));
                attachedEntries.push({ origIndex, entry });
            } else if (cacheKey && ownedGroupByKey.has(cacheKey)) {
                ownedGroupByKey.get(cacheKey).indices.push(origIndex);
            } else {
                const group = {
                    cacheKey,
                    repIndex: origIndex,
                    repId: cueId,
                    text: getItemText(lines[origIndex]),
                    indices: [origIndex]
                };
                ownedGroups.push(group);
                if (cacheKey) ownedGroupByKey.set(cacheKey, group);
            }
        }

        let ownedCompletion = null;
        let ownedPromise = Promise.resolve();

        if (ownedGroups.length) {
            const missingLines = ownedGroups.map(group => ({ id: group.repId, text: group.text }));
            const useSharedCoalescing = Boolean(plan && !bypassCache);
            const sharedCancel = useSharedCoalescing ? createSharedCancellation() : null;
            const runSignal = sharedCancel ? sharedCancel.signal : signal;
            if (sharedCancel) detachWaiters.push(sharedCancel.attach(signal));

            const deferredByGroup = new Map();
            if (useSharedCoalescing) {
                for (const group of ownedGroups) {
                    let resolveKey;
                    const promise = new Promise(resolve => { resolveKey = resolve; });
                    const partialListeners = new Set();
                    const entry = {
                        promise,
                        partialListeners,
                        attachWaiter: waiterSignal => sharedCancel.attach(waiterSignal)
                    };
                    inFlightTranslations.set(group.cacheKey, entry);
                    deferredByGroup.set(group, { resolveKey, entry });
                }
            }

            const repIdToGroup = new Map(ownedGroups.map(group => [String(group.repId), group]));

            const emitPartial = value => {
                if (value && value.type === 'partial' && value.translations) {
                    const fanned = {};
                    for (const [rawId, text] of Object.entries(value.translations)) {
                        const group = repIdToGroup.get(String(rawId));
                        if (group) {
                            for (const idx of group.indices) {
                                fanned[getItemId(lines[idx], idx)] = text;
                            }
                            const deferred = deferredByGroup.get(group);
                            if (deferred) {
                                deferred.entry.partialListeners.forEach(listener => listener(text));
                            }
                        } else {
                            fanned[rawId] = text;
                        }
                    }
                    if (Object.keys(fanned).length) {
                        postMessage({ type: 'partial', translations: fanned });
                    }
                } else {
                    postMessage(value);
                }
            };

            ownedPromise = (async () => {
                try {
                    if (message.action === 'translate_stream') {
                        await handleStreamTranslation(missingLines, resolvedSettings, {
                            postMessage(value) {
                                if (value && value.type === 'done') ownedCompletion = value;
                                else emitPartial(value);
                            }
                        }, runSignal, reportStatus);
                    } else {
                        const result = await handleBatchTranslation(missingLines, resolvedSettings, runSignal, reportStatus);
                        ownedCompletion = translationSuccess(result, missingLines);
                    }
                } catch (error) {
                    if (!runSignal.aborted) {
                        ownedCompletion = { type: 'done', success: false, ...translationFailure(error, resolvedSettings) };
                    }
                } finally {
                    if (sharedCancel) sharedCancel.finish();
                    for (let i = 0; i < ownedGroups.length; i++) {
                        const group = ownedGroups[i];
                        const deferred = deferredByGroup.get(group);
                        if (deferred) {
                            inFlightTranslations.delete(group.cacheKey);
                            const value = ownedCompletion && ownedCompletion.success && Array.isArray(ownedCompletion.translations)
                                ? (ownedCompletion.translations[i] ?? null)
                                : null;
                            deferred.resolveKey({
                                value,
                                failure: ownedCompletion && !ownedCompletion.success ? ownedCompletion : null
                            });
                        }
                    }
                }
            })();
        }

        let attachedFailure = null;
        let onPortAbort = null;
        const portAborted = new Promise(resolve => {
            if (signal.aborted) {
                resolve();
                return;
            }
            onPortAbort = () => resolve();
            signal.addEventListener('abort', onPortAbort, { once: true });
        });
        try {
            await Promise.race([ownedPromise, portAborted]);
            if (!signal.aborted && attachedEntries.length) {
                const settledAttached = await Promise.race([
                    Promise.all(attachedEntries.map(async ({ origIndex, entry }) => {
                        const outcome = await entry.promise;
                        return { origIndex, outcome };
                    })),
                    portAborted.then(() => null)
                ]);
                if (Array.isArray(settledAttached)) {
                    for (const { origIndex, outcome } of settledAttached) {
                        if (outcome && typeof outcome.value === 'string' && outcome.value.trim()) {
                            translations[origIndex] = outcome.value;
                        } else if (outcome && outcome.failure && !attachedFailure) {
                            attachedFailure = outcome.failure;
                        }
                    }
                }
            }
        } finally {
            if (onPortAbort) signal.removeEventListener('abort', onPortAbort);
            partialCleanups.forEach(fn => fn());
            detachWaiters.forEach(fn => fn());
        }

        if (signal.aborted) return;

        if (ownedGroups.length) {
            if (!ownedCompletion) return;
            if (!ownedCompletion.success) {
                const hasAnySuccess = translations.some(value => value != null);
                postMessage(hasAnySuccess ? { ...ownedCompletion, ...translationSuccess(translations, lines) } : ownedCompletion);
                return;
            }
            ownedGroups.forEach((group, i) => {
                const text = ownedCompletion.translations[i] ?? null;
                for (const origIndex of group.indices) {
                    translations[origIndex] = text;
                }
            });
        } else if (attachedFailure) {
            const hasAnySuccess = translations.some(value => value != null);
            postMessage(hasAnySuccess ? { ...attachedFailure, ...translationSuccess(translations, lines) } : attachedFailure);
            return;
        }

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
// Shared utilities: scheduling, RPM buckets, sanitization, payloads & parsers
// ====================================================

// Every actual HTTP attempt shares concurrency limits and per-endpoint RPM buckets.
// A slot remains occupied until the response body has been fully consumed.
const translationRequestQueue = [];
const translationRequestBuckets = new Map();
let activeTranslationRequests = 0;
let translationRateLimitTimer = null;
const TRANSLATION_REQUEST_TIMEOUT_MS = 180000;
const TRANSLATION_HEADERS_TIMEOUT_MS = 25000;
const TRANSLATION_NON_STREAM_HEADERS_TIMEOUT_MS = 120000;
const TRANSLATION_HISTORY_KEY = 'crTranslationRequestStarts';
const HISTORY_IO_TIMEOUT_MS = 1000;
const MAX_RETRY_AFTER_MS = 30000;
let translationHistoryReady = false;
let translationHistoryLoad = null;
let translationHistorySave = Promise.resolve();

/**
 * Determine the isolated RPM bucket identifier for a translation engine/endpoint.
 *
 * @param {Object} settings - Translation settings.
 * @returns {string} Bucket key.
 */
function requestBucketKey(settings) {
    const safe = settings && typeof settings === 'object' ? settings : {};
    if (safe.transEngine === 'google') return 'google';
    if (typeof safe.apiUrl === 'string' && safe.apiUrl.trim()) {
        try {
            return `llm:${new URL(safe.apiUrl.trim()).origin}`;
        } catch (_) {
            return `llm:${safe.apiUrl.trim()}`;
        }
    }
    return 'llm:default';
}

/**
 * Get or create the rolling timestamp list for a specific RPM bucket.
 *
 * @param {string} bucketKey - Bucket key.
 * @returns {Array<number>} Timestamp list.
 */
function getBucketStarts(bucketKey) {
    let starts = translationRequestBuckets.get(bucketKey);
    if (!starts) {
        starts = [];
        translationRequestBuckets.set(bucketKey, starts);
    }
    return starts;
}

/**
 * Prune timestamps older than 60 seconds across all RPM buckets.
 *
 * @param {number} now - Current epoch milliseconds.
 * @returns {void}
 */
function pruneTranslationBuckets(now) {
    for (const [key, starts] of translationRequestBuckets.entries()) {
        while (starts.length && starts[0] <= now - 60000) {
            starts.shift();
        }
        if (!starts.length) translationRequestBuckets.delete(key);
    }
}

/**
 * Restore rolling RPM history from chrome.storage.session with a bounded timeout
 * so stalled session storage can never deadlock the request queue.
 *
 * @returns {void}
 */
function loadTranslationHistory() {
    const storage = chrome.storage && chrome.storage.session;
    if (!storage) { translationHistoryReady = true; return; }
    if (translationHistoryLoad) return;
    let timer;
    translationHistoryLoad = Promise.race([
        Promise.resolve().then(() => storage.get(TRANSLATION_HISTORY_KEY)),
        new Promise(resolve => { timer = setTimeout(() => resolve(null), HISTORY_IO_TIMEOUT_MS); })
    ]).then(result => {
        const saved = result && result[TRANSLATION_HISTORY_KEY];
        const now = Date.now();
        const filterTimestamps = list => Array.isArray(list)
            ? list.filter(value => Number.isFinite(value) && value > now - 60000 && value <= now).sort((a, b) => a - b)
            : [];
        if (Array.isArray(saved)) {
            const cleaned = filterTimestamps(saved);
            if (cleaned.length) getBucketStarts('legacy').push(...cleaned);
        } else if (saved && typeof saved === 'object') {
            for (const [bucket, list] of Object.entries(saved)) {
                const cleaned = filterTimestamps(list);
                if (cleaned.length) {
                    const target = getBucketStarts(bucket);
                    target.push(...cleaned);
                    target.sort((a, b) => a - b);
                }
            }
        }
    }).catch(error => console.warn('[CR Bilingual Subtitles] Could not restore request limits:', error)).finally(() => {
        clearTimeout(timer);
        translationHistoryReady = true;
        drainTranslationRequests();
    });
}

/**
 * Persist bucketed rolling RPM history to chrome.storage.session.
 *
 * @returns {void}
 */
function saveTranslationHistory() {
    const storage = chrome.storage && chrome.storage.session;
    if (!storage) return;
    const snapshot = {};
    for (const [bucket, starts] of translationRequestBuckets.entries()) {
        if (starts.length) snapshot[bucket] = [...starts];
    }
    // Serialize writes so a slower older snapshot cannot replace a newer one.
    translationHistorySave = translationHistorySave.then(() => storage.set({ [TRANSLATION_HISTORY_KEY]: snapshot }))
        .catch(error => console.warn('[CR Bilingual Subtitles] Could not save request limits:', error));
}

/**
 * Perform fetch with a configurable response-headers timeout.
 *
 * @param {string} url - Target URL.
 * @param {Object} options - Fetch RequestInit options.
 * @param {Function} abortRequest - Callback to abort the underlying request.
 * @param {number} [headersTimeoutMs=TRANSLATION_HEADERS_TIMEOUT_MS] - Header wait timeout in ms.
 * @returns {Promise<Response>} Fetch response.
 */
async function fetchTranslation(url, options, abortRequest, headersTimeoutMs = TRANSLATION_HEADERS_TIMEOUT_MS) {
    let timer;
    const timeoutMs = Number.isFinite(headersTimeoutMs) && headersTimeoutMs > 0
        ? headersTimeoutMs
        : TRANSLATION_HEADERS_TIMEOUT_MS;
    try {
        return await Promise.race([
            fetch(url, options),
            new Promise((_, reject) => {
                timer = setTimeout(() => {
                    reject(new Error(`Translation response headers timed out after ${Math.round(timeoutMs / 1000)} seconds`));
                    abortRequest();
                }, timeoutMs);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * Parse bounded integer setting matching CRSettings.normalize semantics.
 *
 * @param {*} value - Raw setting value.
 * @param {number} fallback - Default value when missing/invalid.
 * @param {number} min - Minimum allowed integer.
 * @param {number} max - Maximum allowed integer.
 * @returns {number} Bounded integer.
 */
function parseBoundedInt(value, fallback, min, max) {
    if (value === '' || value === null || value === undefined || typeof value === 'boolean') return fallback;
    const parsed = Number(value);
    return Number.isFinite(parsed) ? Math.min(max, Math.max(min, Math.round(parsed))) : fallback;
}

/**
 * Resolve concurrency and RPM limits aligned with CRSettings.normalize.
 *
 * @param {Object} settings - Translation settings.
 * @returns {{ concurrency: number, rpm: number|null, bucket: string }} Normalized limits.
 */
function requestLimits(settings) {
    const safe = settings && typeof settings === 'object' ? settings : {};
    const normalized = typeof CRSettings !== 'undefined' && typeof CRSettings.normalize === 'function'
        ? CRSettings.normalize(safe)
        : null;
    const concurrency = normalized
        ? normalized.concurrency
        : parseBoundedInt(safe.concurrency, 3, 1, 10);
    const rpmEnabled = normalized ? normalized.rpmLimitEnabled : safe.rpmLimitEnabled === true;
    const rpmValue = normalized
        ? normalized.rpmValue
        : parseBoundedInt(safe.rpmValue, 20, 1, 1000);
    return {
        concurrency,
        rpm: rpmEnabled ? rpmValue : null,
        bucket: requestBucketKey(safe)
    };
}

/**
 * Read apiKey from chrome.storage.local when omitted by content script IPC.
 *
 * @param {Object} settings - Incoming settings payload.
 * @returns {Promise<Object>} Settings enriched with apiKey when available.
 */
async function resolveSettingsWithApiKey(settings) {
    const resolved = settings && typeof settings === 'object' ? { ...settings } : {};
    if (resolved.transEngine !== 'custom_llm' || (typeof resolved.apiKey === 'string' && resolved.apiKey.trim())) {
        return resolved;
    }
    const storage = chrome.storage && chrome.storage.local;
    if (!storage) return resolved;
    let timer;
    try {
        const stored = await Promise.race([
            Promise.resolve().then(() => storage.get('apiKey')),
            new Promise(resolve => { timer = setTimeout(() => resolve(null), CACHE_IO_TIMEOUT_MS); })
        ]);
        if (stored && typeof stored.apiKey === 'string' && stored.apiKey.trim()) {
            resolved.apiKey = stored.apiKey.trim();
        }
    } catch (_) {
        // Proceed without stored key if storage is unavailable; upstream auth will report clearly.
    } finally {
        clearTimeout(timer);
    }
    return resolved;
}

/**
 * Check whether an API URL points to OpenRouter.
 *
 * @param {string} apiUrl - Configured API URL.
 * @returns {boolean} True when hostname is openrouter.ai or a subdomain.
 */
function isOpenRouterEndpoint(apiUrl) {
    if (typeof apiUrl !== 'string' || !apiUrl.trim()) return false;
    try {
        return /(?:^|\.)openrouter\.ai$/i.test(new URL(apiUrl.trim()).hostname);
    } catch (_) {
        return false;
    }
}

/**
 * Check whether a model identifier represents an OpenAI-family reasoning model
 * that rejects custom temperature parameters.
 *
 * @param {string} aiModel - Configured model identifier.
 * @returns {boolean} True when reasoning model constraints apply.
 */
function isReasoningModel(aiModel) {
    return typeof aiModel === 'string' && /(?:^|\/)(?:o[134](?:-|$)|gpt-5(?:-|$))/i.test(aiModel.trim());
}

/**
 * Validate custom LLM API URL, rejecting missing endpoints and non-loopback cleartext HTTP.
 *
 * @param {string} apiUrl - Configured endpoint URL.
 * @returns {string} Trimmed valid endpoint URL.
 * @throws {Error} Critical translationError when invalid.
 */
function validateCustomLlmUrl(apiUrl) {
    if (typeof apiUrl !== 'string' || !apiUrl.trim()) {
        throw translationError('API URL is required for custom LLM translation.', 400);
    }
    const trimmed = apiUrl.trim();
    let parsed;
    try {
        parsed = new URL(trimmed);
    } catch (_) {
        throw translationError('Invalid custom API URL.', 400);
    }
    if (parsed.protocol === 'https:') return trimmed;
    const host = parsed.hostname.toLowerCase();
    const isLoopback = host === 'localhost' || host === '127.0.0.1' || host === '[::1]' || host === '::1';
    if (parsed.protocol === 'http:' && isLoopback) return trimmed;
    throw translationError('Custom API URL must use HTTPS (HTTP is only allowed for localhost).', 400);
}

/**
 * Parse an HTTP Retry-After header (delta-seconds or HTTP-date), capped at 30 seconds.
 *
 * @param {Headers|Object|null} headers - Response headers object.
 * @returns {number} Delay in milliseconds, or 0 if absent/invalid.
 */
function parseRetryAfterMs(headers) {
    if (!headers || typeof headers.get !== 'function') return 0;
    const raw = headers.get('retry-after');
    if (typeof raw !== 'string' || !raw.trim()) return 0;
    const trimmed = raw.trim();
    if (/^\d+(?:\.\d+)?$/.test(trimmed)) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, Math.ceil(Number(trimmed) * 1000)));
    }
    const targetTime = Date.parse(trimmed);
    if (Number.isFinite(targetTime)) {
        return Math.min(MAX_RETRY_AFTER_MS, Math.max(0, targetTime - Date.now()));
    }
    return 0;
}

function translationAbortError() {
    const error = new Error('Translation request cancelled');
    error.name = 'AbortError';
    return error;
}

function translationError(message, status, retryAfterMs = 0) {
    const error = new Error(message);
    error.critical = [400, 401, 402, 403, 404, 413, 422].includes(Number(status));
    if (Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
        error.retryAfterMs = retryAfterMs;
    }
    return error;
}

/**
 * Construct a sanitized HTTP error while detecting overloaded indicators before truncating.
 *
 * @param {number} status - HTTP status code.
 * @param {string} errorText - Raw response body text.
 * @param {Object} settings - Secret-bearing settings.
 * @param {Headers|Object|null} headers - Response headers.
 * @returns {Error} Annotated translation error.
 */
function buildHttpTranslationError(status, errorText, settings, headers) {
    let extracted = typeof errorText === 'string' ? errorText : '';
    try {
        const parsed = JSON.parse(extracted);
        if (parsed && typeof parsed === 'object') {
            extracted = (parsed.error && parsed.error.message) || parsed.message || extracted;
        }
    } catch (_) {}
    const sanitizedFull = sanitizeTranslationError(extracted, settings);
    const retryAfterMs = parseRetryAfterMs(headers);
    const error = translationError(`HTTP ${status}: ${sanitizedFull.substring(0, 200)}`, status, retryAfterMs);
    if (/overloaded|capacity|too many requests|rate.?limit/i.test(sanitizedFull)) {
        error.overloaded = true;
    }
    return error;
}

/**
 * Redact API keys, endpoint URLs, embedded credentials, query secrets and Bearer tokens.
 *
 * @param {string} message - Provider diagnostic message.
 * @param {Object} [settings] - Secret-bearing configuration.
 * @returns {string} Safe diagnostic text.
 */
function sanitizeTranslationError(message, settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    let text = String(message ?? '');
    const secrets = [safeSettings.apiKey];
    if (typeof safeSettings.apiUrl === 'string' && safeSettings.apiUrl) {
        text = text.split(safeSettings.apiUrl).join('[configured endpoint]');
        try {
            const endpoint = new URL(safeSettings.apiUrl);
            if (endpoint.origin && endpoint.origin !== 'null') {
                text = text.split(endpoint.origin).join('[configured endpoint]');
            }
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
    const err = error instanceof Error ? error : new Error(String(error ?? 'Translation failed'));
    const rawMessage = typeof err.message === 'string' ? err.message : String(err);
    const critical = err.critical === true || rawMessage.includes('Critical error');
    const retryAfterMs = critical
        ? 0
        : (Number.isFinite(err.retryAfterMs) && err.retryAfterMs > 0 ? err.retryAfterMs : 1500);
    return {
        error: sanitizeTranslationError(rawMessage, settings),
        critical,
        retryable: !critical && err.name !== 'AbortError',
        retryAfterMs
    };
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

const NORMAL_FINISH_REASONS = new Set(['stop', 'end_turn', 'eos', 'stop_sequence']);

function checkCompletionError(envelope) {
    if (envelope && envelope.error) {
        const error = envelope.error;
        throw translationError(`HTTP ${error.code || 502}: ${error.message || JSON.stringify(error)}`, error.code);
    }
    const reason = envelope && envelope.choices && envelope.choices[0] && envelope.choices[0].finish_reason;
    if (reason) {
        const normalized = String(reason).toLowerCase();
        if (!NORMAL_FINISH_REASONS.has(normalized)) {
            const error = translationError(`Translation ended before completion (${reason})`);
            error.critical = normalized === 'content_filter';
            throw error;
        }
        return true;
    }
    return false;
}

/**
 * Emit deduplicated queue/rate-limit/translating status notifications.
 *
 * @param {Object} request - Queued HTTP attempt.
 * @param {string} phase - Current state.
 * @param {Object} [details] - Timing metadata.
 * @returns {void}
 */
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
    pruneTranslationBuckets(now);

    while (translationRequestQueue.length) {
        // Preserve FIFO among eligible requests; an old stricter configuration
        // or a different engine's RPM window must not block an eligible request.
        const index = translationRequestQueue.findIndex(request => {
            if (activeTranslationRequests >= request.limits.concurrency) return false;
            if (request.limits.rpm === null) return true;
            const starts = translationRequestBuckets.get(request.limits.bucket);
            const count = starts ? starts.length : 0;
            return count < request.limits.rpm;
        });
        if (index === -1) break;
        const [next] = translationRequestQueue.splice(index, 1);
        if (next.signal) next.signal.removeEventListener('abort', next.cancelQueued);
        activeTranslationRequests++;
        getBucketStarts(next.limits.bucket).push(Date.now());
        saveTranslationHistory();
        reportTranslationRequestStatus(next, 'translating');
        runTranslationRequest(next);
    }

    let nextRateDelay = Infinity;
    for (const request of translationRequestQueue) {
        const starts = translationRequestBuckets.get(request.limits.bucket) || [];
        if (request.limits.rpm !== null && starts.length >= request.limits.rpm) {
            const retryAfterMs = Math.max(1, starts[starts.length - request.limits.rpm] + 60000 - Date.now());
            reportTranslationRequestStatus(request, 'rate_limited', { retryAfterMs });
            if (activeTranslationRequests < request.limits.concurrency) {
                nextRateDelay = Math.min(nextRateDelay, retryAfterMs);
            }
        } else {
            reportTranslationRequestStatus(request, 'queued');
        }
    }
    if (Number.isFinite(nextRateDelay)) {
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
 * Safely extract cue ID and text from either { id, text } objects or legacy strings.
 */
function getItemId(item, index) {
    return (item && typeof item === 'object' && item.id !== undefined) ? item.id : index;
}

function getItemText(item) {
    return (item && typeof item === 'object' && item.text !== undefined) ? item.text : String(item);
}

/**
 * Map target language codes to unambiguous natural-language names for LLM prompts.
 *
 * @param {string} secondLang - Target language code (e.g. "zh-CN", "ja-JP").
 * @returns {string} Natural-language name.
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
 * Build an OpenAI-compatible chat completion payload using PAL-Align [ID:N] anchors.
 *
 * @param {Array<Object|string>} lines - Source cues.
 * @param {Object} settings - Translation settings.
 * @returns {Object} Request payload.
 */
function buildTranslationPayload(lines, settings) {
    const safeSettings = settings && typeof settings === 'object' ? settings : {};
    const { secondLang, aiModel, reasoningEnabled, apiUrl } = safeSettings;
    const reasoningOn = reasoningEnabled !== false;
    const isOpenAIReason = isReasoningModel(aiModel);
    const targetLangName = getLanguageName(secondLang);

    let effortPrompt = "";
    if (!reasoningOn) {
        effortPrompt = "\n[CRITICAL WARNING]: SKIP ALL REASONING. IMMEDIATELY output the final PAL-Align text.";
    }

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
4. Format output strictly line by line without markdown formatting, code blocks, or trailing notes:
[ID:0] translated text 0
[ID:1] translated text 1${effortPrompt}`
            },
            { role: "user", content: promptLines.join('\n') }
        ]
    };

    if (!isOpenAIReason) {
        payload.temperature = 0.1;
    }

    if (isOpenAIReason) {
        payload.reasoning_effort = reasoningOn ? "medium" : "low";
    } else if (!reasoningOn && isOpenRouterEndpoint(apiUrl)) {
        payload.reasoning = { enabled: false };
    }

    return payload;
}

/**
 * Build HTTP headers for custom LLM requests, restricting OpenRouter attribution
 * headers exclusively to OpenRouter endpoints.
 *
 * @param {string} apiKey - Optional Bearer API key.
 * @param {string} [apiUrl] - Target endpoint URL.
 * @returns {Object} HTTP headers object.
 */
function buildRequestHeaders(apiKey, apiUrl) {
    const headers = {
        'Content-Type': 'application/json'
    };
    if (isOpenRouterEndpoint(apiUrl)) {
        headers['HTTP-Referer'] = 'https://www.crunchyroll.com';
        headers['X-Title'] = 'CR Dual Subs Plugin';
    }
    if (apiKey) headers['Authorization'] = `Bearer ${apiKey}`;
    return headers;
}

/**
 * Strip inline <think>...</think> reasoning blocks (and any unclosed trailing <think>)
 * emitted inside content fields by reasoning models.
 *
 * @param {string} text - Raw model text.
 * @returns {string} Content with think blocks removed.
 */
function stripThinkBlocks(text) {
    if (typeof text !== 'string' || !text) return '';
    return text.replace(/<think>[\s\S]*?<\/think>/gi, '').replace(/<think>[\s\S]*$/gi, '');
}

const TRAILING_NOTE_PATTERN = /^(?:(?:note|notes|explanation|disclaimer|translation\s+notes?|remarks?|注|备注|说明|以上(?:为|是))\s*[:：]|---+|\*\*\*+)$/i;

/**
 * Parse PAL-Align [ID:N] output while discarding trailing commentary after blank lines.
 *
 * @param {string} content - Model output text.
 * @param {Array<Object|string>} lines - Original source cues.
 * @returns {Object} { translatedArray, validKeysCount, missingIndices, parsedMap }
 */
function parsePalAlignOutput(content, lines) {
    const cleaned = stripThinkBlocks(content).trim().replace(/```[^\r\n]*/g, '').trim();
    const translatedArray = lines.map(() => null);
    const missingIndices = [];
    const parsedMap = {};

    const rawLines = cleaned.split(/\r?\n/);
    let currentCid = null;
    let sawBlankLineAfterCue = false;

    for (const rawLine of rawLines) {
        const lineStr = rawLine.trim();
        if (!lineStr) {
            if (currentCid !== null) sawBlankLineAfterCue = true;
            continue;
        }

        const match = lineStr.match(/^\[ID:(\d+)\]\s*(.*)$/);
        if (match) {
            currentCid = parseInt(match[1], 10);
            sawBlankLineAfterCue = false;
            const val = match[2].trim().replace(/\s*\|\|\|\s*/g, '\n');
            if (val) parsedMap[currentCid] = val;
        } else if (currentCid !== null) {
            if (sawBlankLineAfterCue || TRAILING_NOTE_PATTERN.test(lineStr)) {
                currentCid = null;
                continue;
            }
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
 * Compatibility JSON fallback parser when the model returns a JSON map instead of PAL-Align.
 *
 * @param {string} content - Model output text.
 * @param {Array<Object|string>} lines - Original source cues.
 * @returns {Object} { translatedArray, validKeysCount, missingIndices }
 */
function parseJsonTranslations(content, lines) {
    const cleaned = stripThinkBlocks(content).trim().replace(/```[^\r\n]*/g, '').trim();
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
    } catch (_) {
        return { translatedArray, validKeysCount: 0, missingIndices: lines.map((_, i) => i) };
    }
}

/**
 * Unified model output parser: tries PAL-Align first, falls back to JSON, and enforces coverage threshold.
 *
 * @param {string} content - Model response text.
 * @param {Array<Object|string>} lines - Source cues.
 * @returns {Object} { translatedArray, validKeysCount, missingIndices }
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
 * Incremental micro-batch repair for a small number of missing cues.
 *
 * @param {Array<number>} missingIndices - Indices missing in primary batch.
 * @param {Array<Object|string>} lines - Original source cues.
 * @param {Object} settings - Translation settings.
 * @param {AbortSignal} signal - Cancellation signal.
 * @param {Function} reportStatus - Status reporter.
 * @returns {Promise<Object>} Map of original index to repaired translation.
 */
async function repairMissingCues(missingIndices, lines, settings, signal, reportStatus) {
    if (!missingIndices || missingIndices.length === 0) return {};
    if (missingIndices.length > Math.ceil(lines.length * 0.4)) return {};

    const apiUrl = validateCustomLlmUrl(settings.apiUrl);
    const repairLines = missingIndices.map(idx => lines[idx]);
    const payload = buildTranslationPayload(repairLines, settings);
    const headers = buildRequestHeaders(settings.apiKey, apiUrl);

    try {
        const data = await withTranslationRequest(settings, async (reqSignal, abortRequest) => {
            const res = await fetchTranslation(
                apiUrl,
                { method: 'POST', headers, body: JSON.stringify(payload), signal: reqSignal },
                abortRequest,
                TRANSLATION_NON_STREAM_HEADERS_TIMEOUT_MS
            );
            if (!res.ok) {
                const errorText = await res.text();
                throw buildHttpTranslationError(res.status, errorText, settings, res.headers);
            }
            return res.json();
        }, signal, reportStatus);
        if (!data) return {};
        checkCompletionError(data);
        const rawContent = (data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content) || '';
        const content = stripThinkBlocks(rawContent);
        if (!content.trim()) return {};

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
        if ((signal && signal.aborted) || translationFailure(e, settings).critical) throw e;
        return {};
    }
}

/**
 * Unescape JSON string escape sequences for partial streaming JSON values.
 *
 * @param {string} raw - Escaped JSON string interior.
 * @returns {string} Unescaped string.
 */
function unescapeJsonPartialString(raw) {
    let out = '';
    for (let i = 0; i < raw.length; i++) {
        const ch = raw[i];
        if (ch !== '\\' || i + 1 >= raw.length) {
            out += ch;
            continue;
        }
        const next = raw[++i];
        if (next === '"') out += '"';
        else if (next === '\\') out += '\\';
        else if (next === '/') out += '/';
        else if (next === 'n') out += '\n';
        else if (next === 'r') out += '\r';
        else if (next === 't') out += '\t';
        else if (next === 'b') out += '\b';
        else if (next === 'f') out += '\f';
        else if (next === 'u') {
            const hex = raw.slice(i + 1, i + 5);
            if (/^[0-9a-fA-F]{4}$/.test(hex)) {
                out += String.fromCharCode(parseInt(hex, 16));
                i += 4;
            } else {
                // Incomplete trailing \u escape in stream: wait for next chunk.
                break;
            }
        } else {
            out += next;
        }
    }
    return out;
}

/**
 * Escape a string for safe literal matching inside RegExp.
 *
 * @param {string} value - Literal string.
 * @returns {string} Escaped regex pattern.
 */
function escapeRegExp(value) {
    return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Extract partial translations from accumulated PAL-Align or JSON text.
 *
 * @param {string} content - Accumulated streaming text.
 * @param {Array<Object|string>} lines - Batch cues for allowed ID filtering.
 * @returns {Object} { [cid]: text }
 */
function extractPartialTranslations(content, lines) {
    const result = {};
    const cleaned = stripThinkBlocks(content).replace(/```[^\r\n]*/g, '');
    const allowedIds = new Set(lines.map((item, index) => String(getItemId(item, index))));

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

    if (!foundAnchors) {
        for (let i = 0; i < lines.length; i++) {
            const id = getItemId(lines[i], i);
            const keyPattern = new RegExp(`(?:^|[{,\\s])"${escapeRegExp(id)}"\\s*:`);
            const matchJson = keyPattern.exec(cleaned);
            if (!matchJson) continue;

            let p = matchJson.index + matchJson[0].length;
            while (p < cleaned.length && (cleaned[p] === ' ' || cleaned[p] === '\t' || cleaned[p] === '\r' || cleaned[p] === '\n')) p++;
            if (cleaned[p] !== '"') continue;
            p++;

            let rawVal = '';
            while (p < cleaned.length) {
                const c = cleaned[p];
                if (c === '\\') {
                    if (p + 1 >= cleaned.length) break;
                    rawVal += cleaned[p] + cleaned[p + 1];
                    p += 2;
                    continue;
                }
                if (c === '"') break;
                rawVal += c;
                p++;
            }
            result[id] = unescapeJsonPartialString(rawVal);
        }
    }

    return result;
}

/**
 * Create a stateful streaming filter that strips <think>...</think> blocks
 * even when tags are split across arbitrary token chunks.
 *
 * @returns {Function} Filter function taking a delta chunk and returning visible text.
 */
function createStreamingThinkFilter() {
    let inThink = false;
    let carry = '';
    const OPEN_TAG = '<think>';
    const CLOSE_TAG = '</think>';

    const trailingPrefixLength = (text, tag) => {
        const lower = text.toLowerCase();
        const maxLen = Math.min(lower.length, tag.length - 1);
        for (let len = maxLen; len > 0; len--) {
            if (lower.endsWith(tag.slice(0, len))) return len;
        }
        return 0;
    };

    return (delta) => {
        if (!delta) return '';
        let buffer = carry + delta;
        carry = '';
        let out = '';

        while (buffer.length) {
            const lower = buffer.toLowerCase();
            if (inThink) {
                const closeIdx = lower.indexOf(CLOSE_TAG);
                if (closeIdx !== -1) {
                    buffer = buffer.slice(closeIdx + CLOSE_TAG.length);
                    inThink = false;
                    continue;
                }
                const keep = trailingPrefixLength(buffer, CLOSE_TAG);
                carry = keep ? buffer.slice(buffer.length - keep) : '';
                break;
            } else {
                const openIdx = lower.indexOf(OPEN_TAG);
                if (openIdx !== -1) {
                    out += buffer.slice(0, openIdx);
                    buffer = buffer.slice(openIdx + OPEN_TAG.length);
                    inThink = true;
                    continue;
                }
                const keep = trailingPrefixLength(buffer, OPEN_TAG);
                if (keep) {
                    out += buffer.slice(0, buffer.length - keep);
                    carry = buffer.slice(buffer.length - keep);
                } else {
                    out += buffer;
                }
                break;
            }
        }
        return out;
    };
}

/**
 * Parse each completed PAL line once; filter <think> blocks and trailing notes.
 *
 * @param {Array<Object|string>} lines - Source cues.
 * @returns {{ push: Function, takeChanges: Function, getEmittedIds: Function }} Incremental parser.
 */
function createStreamingTranslationParser(lines) {
    const allowedIds = new Set(lines.map((item, i) => String(getItemId(item, i))));
    const values = Object.create(null), emitted = Object.create(null), dirty = new Set();
    const filterThink = createStreamingThinkFilter();
    let pending = '', fallback = '', hasAnchor = false, currentId = null, committedText = '', sawBlankLine = false;

    const setValue = (id, value) => {
        if (id !== null && allowedIds.has(String(id)) && values[id] !== value) {
            values[id] = value;
            dirty.add(String(id));
        }
    };

    const readLine = (raw, complete) => {
        const line = raw.trim();
        if (!line) {
            if (complete && currentId !== null) sawBlankLine = true;
            return;
        }
        if (line.startsWith('```')) return;
        const match = line.match(/^\[ID:(\d+)\]\s*(.*)$/);
        if (match) {
            hasAnchor = true;
            fallback = '';
            sawBlankLine = false;
            const id = allowedIds.has(String(Number(match[1]))) ? String(Number(match[1])) : null;
            const value = match[2].trim().replace(/\s*\|\|\|\s*/g, '\n');
            setValue(id, value);
            if (complete) { currentId = id; committedText = value; }
        } else if (currentId !== null && (complete || (!line.startsWith('[') && !line.startsWith('`')))) {
            if (sawBlankLine || TRAILING_NOTE_PATTERN.test(line)) {
                if (complete) currentId = null;
                return;
            }
            const value = [committedText, line.replace(/\s*\|\|\|\s*/g, '\n')].filter(Boolean).join('\n');
            setValue(currentId, value);
            if (complete) committedText = value;
        }
    };

    return {
        push(delta) {
            const visible = filterThink(delta);
            if (!visible) return;
            if (!hasAnchor) fallback += visible;
            pending += visible;
            let newline;
            while ((newline = pending.indexOf('\n')) !== -1) {
                readLine(pending.slice(0, newline), true);
                pending = pending.slice(newline + 1);
            }
            readLine(pending, false);
        },
        takeChanges() {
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
        },
        getEmittedIds() {
            return Object.keys(emitted);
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
        resetEmitted() {
            const ids = parser.getEmittedIds();
            if (!ids.length) return;
            const cleared = {};
            for (const id of ids) cleared[id] = null;
            postMessage({ type: 'partial', translations: cleared });
        },
        cancel() { if (timer !== null) clearTimeout(timer); timer = null; }
    };
}

const GOOGLE_DELIMITER = '\n\n|||\n\n';
const GOOGLE_MAX_ENCODED_Q = 1800;

/**
 * Partition source cues so each Google Translate GET query parameter stays within safe URL bounds.
 *
 * @param {Array<Object|string>} lines - Source cues.
 * @returns {Array<Array<Object|string>>} Sub-batches safe for Google GET requests.
 */
function splitGoogleLinesForUrlLimit(lines) {
    const chunks = [];
    let current = [];
    let currentEncodedLen = 0;
    const delimLen = encodeURIComponent(GOOGLE_DELIMITER).length;

    for (const item of lines) {
        const text = getItemText(item);
        const itemLen = encodeURIComponent(text).length;
        const addedLen = current.length ? delimLen + itemLen : itemLen;
        if (current.length && currentEncodedLen + addedLen > GOOGLE_MAX_ENCODED_Q) {
            chunks.push(current);
            current = [item];
            currentEncodedLen = itemLen;
        } else {
            current.push(item);
            currentEncodedLen += addedLen;
        }
    }
    if (current.length) chunks.push(current);
    return chunks;
}

/**
 * Compute retry delay incorporating HTTP Retry-After headers and overload backoff.
 *
 * @param {Error} error - Failed attempt error.
 * @param {number} attempt - Current attempt number (1-based).
 * @param {boolean} [isGoogle=false] - Whether this is a Google Translate attempt.
 * @returns {number} Retry delay in milliseconds.
 */
function computeRetryDelay(error, attempt, isGoogle = false) {
    const msg = String(error && error.message ? error.message : '');
    let delay = 1500 * attempt;
    if (isGoogle) {
        if (msg.includes('429') || error.overloaded) delay = 3000 * attempt;
    } else if (error.overloaded || msg.includes('429') || msg.includes('502') || msg.includes('503') || /overloaded/i.test(msg)) {
        delay = 2000 * attempt;
    }
    if (Number.isFinite(error && error.retryAfterMs) && error.retryAfterMs > 0) {
        delay = Math.max(delay, error.retryAfterMs);
    }
    return delay;
}

/**
 * Translate a bounded chunk with Google Translate, bisecting cleanly on delimiter mismatch
 * instead of silently misaligning cues.
 *
 * @param {Array<Object|string>} chunkLines - Source cues in this chunk.
 * @param {string} tl - Normalized Google target language code.
 * @param {Object} settings - Translation settings.
 * @param {AbortSignal} signal - Cancellation signal.
 * @param {Function} reportStatus - Status reporter.
 * @returns {Promise<Array<string|null>>} Aligned translations.
 */
async function translateGoogleChunk(chunkLines, tl, settings, signal, reportStatus) {
    const MAX_RETRIES = 2;
    const joinedText = chunkLines.length === 1
        ? getItemText(chunkLines[0])
        : chunkLines.map(getItemText).join(GOOGLE_DELIMITER);
    const url = `https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=${encodeURIComponent(tl)}&dt=t&q=${encodeURIComponent(joinedText)}`;

    let lastError = null;
    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        try {
            const data = await withTranslationRequest(settings, async (reqSignal, abortRequest) => {
                const res = await fetchTranslation(url, { signal: reqSignal }, abortRequest, TRANSLATION_HEADERS_TIMEOUT_MS);
                if (!res.ok) {
                    const errorText = await res.text();
                    throw buildHttpTranslationError(res.status, errorText, settings, res.headers);
                }
                return res.json();
            }, signal, reportStatus);

            if (!Array.isArray(data) || !Array.isArray(data[0])) {
                throw new Error('Google translation returned empty or malformed response');
            }
            const fullTranslatedText = data[0]
                .filter(item => Array.isArray(item) && typeof item[0] === 'string')
                .map(item => item[0])
                .join('');

            if (chunkLines.length === 1) {
                return [fullTranslatedText.trim() || null];
            }

            const parts = fullTranslatedText
                .split(/(?:\r?\n)*\s*\|\|\|\s*(?:\r?\n)*/)
                .map(text => text.trim());

            const hasStrayDelimiter = parts.some(part => part === '|||' || part.includes('|||'));
            if (parts.length === chunkLines.length && !hasStrayDelimiter) {
                return parts.map(text => text || null);
            }

            // Safely bisect instead of falling back to double-newline splitting that misaligns cues.
            const mid = Math.ceil(chunkLines.length / 2);
            const left = await translateGoogleChunk(chunkLines.slice(0, mid), tl, settings, signal, reportStatus);
            const right = await translateGoogleChunk(chunkLines.slice(mid), tl, settings, signal, reportStatus);
            return [...left, ...right];
        } catch (e) {
            if (signal && signal.aborted) throw e;
            lastError = e;
            if (translationFailure(e, settings).critical) throw e;
            if (attempt === MAX_RETRIES) break;

            const delay = computeRetryDelay(e, attempt, true);
            console.warn(`[CR Bilingual Subtitles] Google translation failed, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`);
            if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
            await waitForTranslationRetry(delay, signal);
        }
    }

    const err = new Error(`Google translation failed after ${MAX_RETRIES} attempts: ${lastError ? lastError.message : 'Unknown error'}`);
    if (lastError && lastError.retryAfterMs) err.retryAfterMs = lastError.retryAfterMs;
    throw err;
}

/**
 * Execute non-streaming batch translation for either custom_llm or google engines.
 *
 * @param {Array<Object|string>} lines - Source cues.
 * @param {Object} inputSettings - Translation settings.
 * @param {AbortSignal} signal - Cancellation signal.
 * @param {Function} reportStatus - Status reporter.
 * @returns {Promise<Array<string|null>>} Ordered translations.
 */
async function handleBatchTranslation(lines, inputSettings, signal, reportStatus) {
    const settings = await resolveSettingsWithApiKey(inputSettings);
    const { secondLang, transEngine, apiKey } = settings;
    const MAX_RETRIES = 2;

    if (transEngine === 'custom_llm') {
        const apiUrl = validateCustomLlmUrl(settings.apiUrl);
        const payload = buildTranslationPayload(lines, settings);
        const headers = buildRequestHeaders(apiKey, apiUrl);

        let lastError = null;
        for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
            try {
                const data = await withTranslationRequest(settings, async (reqSignal, abortRequest) => {
                    const res = await fetchTranslation(
                        apiUrl,
                        { method: 'POST', headers, body: JSON.stringify(payload), signal: reqSignal },
                        abortRequest,
                        TRANSLATION_NON_STREAM_HEADERS_TIMEOUT_MS
                    );

                    if (!res.ok) {
                        const errorText = await res.text();
                        throw buildHttpTranslationError(res.status, errorText, settings, res.headers);
                    }

                    return res.json();
                }, signal, reportStatus);

                // Even on HTTP 200 OK, validate envelope for upstream error payloads.
                checkCompletionError(data);

                if (!data || !data.choices || !data.choices[0] || !data.choices[0].message) {
                    throw new Error("Interface returned malformed data, missing choices[0].message");
                }

                const content = stripThinkBlocks(data.choices[0].message.content || '').trim();
                const parsedRes = parseModelTranslations(content, lines);
                const translatedArray = parsedRes.translatedArray;

                const autoRepairOn = settings.autoRepairEnabled !== false;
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
                if (translationFailure(e, settings).critical) throw e;
                if (attempt === MAX_RETRIES) break;

                const delay = computeRetryDelay(e, attempt, false);
                console.warn(`[CR Bilingual Subtitles] Model request failed or overloaded, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`, sanitizeTranslationError(e.message, settings));
                if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
                await waitForTranslationRetry(delay, signal);
            }
        }

        const err = new Error(`Retried ${MAX_RETRIES} attempts, failed: ${lastError ? lastError.message : 'Unknown error'}`);
        if (lastError && lastError.retryAfterMs) err.retryAfterMs = lastError.retryAfterMs;
        throw err;
    }

    // Google Translate engine
    const tl = normalizeGoogleTargetLang(secondLang);
    const chunks = splitGoogleLinesForUrlLimit(lines);
    const merged = [];
    for (const chunk of chunks) {
        if (signal && signal.aborted) throw translationAbortError();
        const translated = await translateGoogleChunk(chunk, tl, settings, signal, reportStatus);
        merged.push(...translated);
    }
    return merged;
}

/**
 * Execute streaming SSE translation with incremental partial updates and fallback
 * to single-envelope JSON parsing for endpoints that ignore stream: true.
 *
 * @param {Array<Object|string>} lines - Source cues.
 * @param {Object} inputSettings - Translation settings.
 * @param {Object} port - Port-like object with postMessage.
 * @param {AbortSignal} signal - Cancellation signal.
 * @param {Function} reportStatus - Status reporter.
 * @returns {Promise<void>}
 */
async function handleStreamTranslation(lines, inputSettings, port, signal, reportStatus) {
    const settings = await resolveSettingsWithApiKey(inputSettings);
    const { transEngine, apiKey } = settings;
    const postMessage = (message) => {
        if (!signal || !signal.aborted) port.postMessage(message);
    };

    // Non-custom_llm (Google) cannot stream; run batch logic and emit done.
    if (transEngine !== 'custom_llm') {
        try {
            const res = await handleBatchTranslation(lines, settings, signal, reportStatus);
            postMessage(translationSuccess(res, lines));
        } catch (e) {
            postMessage({ type: 'done', success: false, ...translationFailure(e, settings) });
        }
        return;
    }

    let apiUrl;
    try {
        apiUrl = validateCustomLlmUrl(settings.apiUrl);
    } catch (e) {
        postMessage({ type: 'done', success: false, ...translationFailure(e, settings) });
        return;
    }

    const payload = buildTranslationPayload(lines, settings);
    payload.stream = true;
    const headers = buildRequestHeaders(apiKey, apiUrl);

    const MAX_RETRIES = 2;
    let lastError = null;

    for (let attempt = 1; attempt <= MAX_RETRIES; attempt++) {
        let partials = null;
        try {
            const fullContent = await withTranslationRequest(settings, async (requestSignal, abortRequest) => {
                const res = await fetchTranslation(
                    apiUrl,
                    { method: 'POST', headers, body: JSON.stringify(payload), signal: requestSignal },
                    abortRequest,
                    TRANSLATION_HEADERS_TIMEOUT_MS
                );

                if (!res.ok) {
                    const errorText = await res.text();
                    throw buildHttpTranslationError(res.status, errorText, settings, res.headers);
                }

                if (!res.body || !res.body.getReader) {
                    throw new Error("Endpoint does not support streaming response body");
                }

                const reader = res.body.getReader();
                const decoder = new TextDecoder();
                let buffer = '';
                let rawBody = '';
                let fullContent = '';
                let gotSSE = false;
                let streamDone = false;
                let finishedNormally = false;
                partials = createPartialTranslationEmitter(lines, message => {
                    if (!requestSignal.aborted) postMessage(message);
                });
                requestSignal.addEventListener('abort', partials.cancel, { once: true });

                const readEventLine = (rawLine) => {
                    const line = rawLine.trim();
                    if (!line.startsWith('data:')) return;
                    gotSSE = true;
                    rawBody = '';
                    const data = line.slice(5).trim();
                    if (data === '[DONE]') { streamDone = true; return; }
                    if (!data) return;
                    const envelope = JSON.parse(data);
                    if (checkCompletionError(envelope)) finishedNormally = true;
                    const choice = (envelope.choices && envelope.choices[0]) || {};
                    const delta = choice.delta || {};
                    const content = delta.content || (choice.message && choice.message.content) || '';
                    // Reasoning fields never enter either the parser or the subtitle channel.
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

            const cleanedContent = stripThinkBlocks(fullContent).trim();
            if (!cleanedContent) throw new Error('No translation content in response');
            const parsedRes = parseModelTranslations(cleanedContent, lines);
            const translatedArray = parsedRes.translatedArray;

            const autoRepairOn = settings.autoRepairEnabled !== false;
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
            if (partials) partials.resetEmitted();
            lastError = e;
            if (translationFailure(e, settings).critical) {
                postMessage({ type: 'done', success: false, ...translationFailure(e, settings) });
                return;
            }
            if (attempt === MAX_RETRIES) break;

            const delay = computeRetryDelay(e, attempt, false);
            console.warn(`[CR Bilingual Subtitles] Stream request failed or overloaded, retrying in ${delay}ms (attempt ${attempt + 1}/${MAX_RETRIES})`, sanitizeTranslationError(e.message, settings));
            if (reportStatus) reportStatus('retrying', { retryAfterMs: delay });
            await waitForTranslationRetry(delay, signal);
        }
    }

    const failure = translationFailure(lastError, settings);
    postMessage({
        type: 'done',
        success: false,
        ...failure,
        error: sanitizeTranslationError(`Retried ${MAX_RETRIES} attempts, failed: ${lastError ? lastError.message : 'Unknown error'}`, settings)
    });
}
