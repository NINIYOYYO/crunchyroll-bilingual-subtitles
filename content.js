// ==========================================
// Crunchyroll AI Bilingual Subtitles Pro - content.js
// 包含【防抢占延迟引擎】修复首播崩溃问题
// ==========================================

const FETCH_TIMEOUT_MS = 15000;
const DEFAULT_SETTINGS = CRSettings.DEFAULTS;
const translationCache = Object.create(null);
let sessionCounter = 0;
let activeEpisodeSession = createEpisodeSession();
let currentSettings = CRSettings.normalize();
let lastManifest = null;
let extensionRetired = false;
let pathIntervalId = null;
let lastProcessedUrl = '';
const playerContainerCache = new WeakMap();

/** Retire an orphaned content script without calling invalid extension APIs. */
function ensureExtensionAvailable() {
    if (!extensionRetired && CRSettings.extensionAvailable()) return true;
    if (!extensionRetired) {
        extensionRetired = true;
        clearInterval(pathIntervalId);
        resetSubtitlePipeline();
        lastManifest = null;
        lastProcessedUrl = '';
    }
    return false;
}

/** Own every asynchronous resource that must be retired when changing episodes. */
function createEpisodeSession() {
    return { id: ++sessionCounter, trackUrl: '', manifestState: '', isCancelled: false, controllers: new Set(), cleanup: new Set(), hasRenderer: false };
}

/** Check the captured session, rather than adopting the session after an await. */
function isCurrentSession(session) {
    return !extensionRetired && CRSettings.extensionAvailable() && session === activeEpisodeSession && !session.isCancelled;
}

/**
 * 原子化重置与清理：彻底清理上一集残留的翻译缓存、在途请求与事件监听，防止切集串字幕
 */
function resetSubtitlePipeline() {
    activeEpisodeSession.isCancelled = true;
    activeEpisodeSession.controllers.forEach(controller => controller.abort());
    activeEpisodeSession.cleanup.forEach(cleanup => cleanup());
    activeEpisodeSession = createEpisodeSession();

    Object.keys(translationCache).forEach(k => delete translationCache[k]);

    const textEl = document.getElementById('my-cr-dual-sub-text');
    if (textEl) {
        textEl.innerHTML = '';
        textEl.style.setProperty('display', 'none', 'important');
    }

    const videos = document.querySelectorAll('video');
    videos.forEach(v => {
        if (v._dualSubListener) {
            v.removeEventListener('timeupdate', v._dualSubListener);
            delete v._dualSubListener;
        }
    });
    CRSubtitleUI.remove();
    return activeEpisodeSession;
}

/**
 * 校验点击事件是否真正属于离开当前集的切集导航操作。
 * 严格过滤纯 UI 抽屉展开按钮、辅助按键新标签页打开以及对当前集自身的点击。
 *
 * @param {MouseEvent} event - 鼠标点击事件对象。
 * @returns {boolean} 若确认为有效切集导航则返回 true，否则返回 false。
 */
function isGenuineEpisodeNavigation(event) {
    if (!event || event.button !== 0) return false;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
    if (!event.target || typeof event.target.closest !== 'function') return false;

    // 显式排除纯 UI 展开面板与抽屉按钮（如查看更多剧集按钮）
    if (event.target.closest('[data-t="see-more-episodes-btn"]')) {
        return false;
    }

    // 明确的下一集/上一集导航按钮
    if (event.target.closest('[data-testid="next-episode-button"]') || event.target.closest('.erc-prev-next-episode')) {
        return true;
    }

    // 剧集超链接检查：确保其指向不同的具体剧集页面
    const watchAnchor = event.target.closest('a[href*="/watch/"]');
    if (watchAnchor && watchAnchor.href) {
        if (watchAnchor.target && watchAnchor.target !== '_self') return false;
        if (watchAnchor.hasAttribute && watchAnchor.hasAttribute('download')) return false;
        try {
            const targetUrl = new URL(watchAnchor.href, location.href);
            // 若点击的是当前正在播放的同一剧集（忽略 query 和 hash），则不判定为切集
            if (targetUrl.pathname === location.pathname) {
                return false;
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    return false;
}

// 信号 A：前端点击即时响应（0ms 清屏与作废旧请求，仅对真实切集生效）
document.addEventListener('click', (e) => {
    if (!ensureExtensionAvailable()) return;
    if (isGenuineEpisodeNavigation(e)) {
        lastProcessedUrl = '';
        lastManifest = null;
        resetSubtitlePipeline();
    }
}, true);

// 信号 B：SPA 路由变化感知
let currentPathname = location.pathname;
const checkPathChange = () => {
    if (!ensureExtensionAvailable()) return;
    if (location.pathname !== currentPathname) {
        currentPathname = location.pathname;
        lastProcessedUrl = '';
        lastManifest = null;
        resetSubtitlePipeline();
    }
    ensurePlayerControls();
};
window.addEventListener('popstate', checkPathChange);
window.addEventListener('hashchange', checkPathChange);
pathIntervalId = setInterval(checkPathChange, 500);

/** 无论是否已加载字幕数据，只要播放器已就绪，就主动挂载控制栏入口。 */
function ensurePlayerControls() {
    if (!ensureExtensionAvailable() || activeEpisodeSession.hasRenderer) return;
    const video = document.querySelector('video');
    const player = findPlayerContainer(video);
    if (!player) return;

    const defaultCallbacks = {
        getHistory: () => [],
        getStatus: () => ({ phase: 'idle', queued: 0, active: 0, completed: 0, total: 0, cacheHits: 0, canRetry: false }),
        onRetryCurrent: () => Promise.resolve({ success: false, error: (chrome.i18n && chrome.i18n.getMessage('tools_no_ai_cue')) || 'No AI subtitle is active at this time.' }),
        onSeek: (seconds) => { if (video && Number.isFinite(Number(seconds))) video.currentTime = Number(seconds); },
        onClearCache: () => new Promise(resolve => {
            try {
                chrome.runtime.sendMessage({ action: 'clear_translation_cache' }, res => resolve(res || { success: true }));
            } catch (e) { resolve({ success: false, error: e.message }); }
        })
    };

    CRSubtitleUI.setup(player, currentSettings, false);
    if (typeof CRSubtitleTools !== 'undefined') {
        CRSubtitleTools.setup(player, defaultCallbacks);
    }
}

(function injectOnce() {
    if (window.__CR_DUAL_SUBS_INJECTED__) return;
    if (!ensureExtensionAvailable()) return;
    const script = document.createElement('script');
    script.src = chrome.runtime.getURL('inject.js');
    script.onload = function() { this.remove(); };
    (document.head || document.documentElement).appendChild(script);
    window.__CR_DUAL_SUBS_INJECTED__ = true;
})();

window.addEventListener("CR_SUBTITLE_DATA", (event) => {
    if (!ensureExtensionAvailable()) return;
    if (!event.detail) return;
    let detail;
    try { detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail; } catch (e) { return; }
    if (detail && !detail.url && !detail.data) detail = { url: "", options: {}, data: { subtitles: detail } };
    if (!detail || !detail.data) return;
    if (detail.pagePathname && detail.pagePathname !== location.pathname) return;
    checkPathChange();
    const fingerprint = JSON.stringify([detail.url, detail.data.subtitles, detail.data.captions, detail.data.versions]);
    if (fingerprint === lastProcessedUrl && ['loading', 'ready'].includes(activeEpisodeSession.manifestState)) return;
    lastProcessedUrl = fingerprint;
    lastManifest = detail;
    const session = resetSubtitlePipeline();
    session.manifestState = 'loading';
    try {
        chrome.storage.local.get(DEFAULT_SETTINGS, (settings) => {
            if (!ensureExtensionAvailable() || !isCurrentSession(session)) return;
            if (chrome.runtime.lastError) { session.manifestState = 'failed'; return; }
            currentSettings = CRSettings.normalize(settings);
            if (currentSettings.secondLang !== "none") initDualSubs(detail, currentSettings, session);
            else removeExistingSubtitles();
        });
    } catch (error) {
        session.manifestState = 'failed';
        if (ensureExtensionAvailable()) console.warn('[CR Bilingual Subtitles] Could not read settings:', error.message);
    }
});

// Style controls and the popup share storage, so changes also apply while paused.
if (CRSettings.extensionAvailable()) chrome.storage.onChanged.addListener((changes, area) => {
    if (!ensureExtensionAvailable()) return;
    if (area !== 'local') return;
    const patch = Object.fromEntries(Object.entries(changes)
        .filter(([key]) => Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key))
        .map(([key, change]) => [key, change.newValue === undefined ? DEFAULT_SETTINGS[key] : change.newValue]));
    if (!Object.keys(patch).length) return;
    Object.assign(currentSettings, CRSettings.normalize({ ...currentSettings, ...patch }));
    const translationKeys = ['secondLang', 'transMode', 'transEngine', 'apiUrl', 'aiModel', 'apiKey', 'reasoningEnabled'];
    if (translationKeys.some(key => key in patch) && lastManifest) {
        const session = resetSubtitlePipeline();
        if (currentSettings.secondLang === 'none') removeExistingSubtitles();
        else initDualSubs(lastManifest, currentSettings, session);
    } else if (activeEpisodeSession.refresh) {
        activeEpisodeSession.refresh(currentSettings);
    }
});

/**
 * Resolve only a verified player root for this video, never a page-wide wrapper.
 * @param {HTMLVideoElement|null} video Current video in this document.
 * @returns {HTMLElement|null} Known player root or a bounded native-controls ancestor.
 */
function findPlayerContainer(video) {
    if (!video || video.isConnected === false || (video.ownerDocument && video.ownerDocument !== document)) return null;
    const validRoot = root => root && root !== document.body && root !== document.documentElement
        && root.isConnected !== false && (!root.ownerDocument || root.ownerDocument === document)
        && (typeof root.contains !== 'function' || root.contains(video));
    const remembered = playerContainerCache.get(video);
    if (remembered && remembered.stack && validRoot(remembered.root)
        && remembered.stack.isConnected !== false && remembered.root.contains(remembered.stack)) {
        return remembered.root;
    }
    playerContainerCache.delete(video);

    let videoRect;
    const stackSelector = '[data-testid="bottom-right-controls-stack"]';
    let root = video.parentElement;
    for (let depth = 0; root && depth < 12; depth++, root = root.parentElement) {
        if (root === document.body || root === document.documentElement) break;
        if (!validRoot(root)) continue;
        const stack = root.querySelector?.(stackSelector);
        if (!stack || stack.isConnected === false || (stack.ownerDocument && stack.ownerDocument !== document)) continue;
        // Only measure layout once native controls exist; they may arrive after the video.
        videoRect ??= video.getBoundingClientRect?.();
        if (!videoRect || videoRect.width <= 0 || videoRect.height <= 0) break;
        const rect = root.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        // Reject site-wide shells where layout bounds dwarf the video by multiple times,
        // while allowing legitimate player letterboxing, pillarboxing, and controls bars.
        const widthDiff = rect.width - videoRect.width;
        const heightDiff = rect.height - videoRect.height;
        const isOversizedShell = (heightDiff > 300 && rect.height > videoRect.height * 1.8)
            || (widthDiff > 350 && rect.width > videoRect.width * 2.2)
            || rect.top < videoRect.top - 200 || rect.bottom > videoRect.bottom + 300;
        if (isOversizedShell) continue;
        playerContainerCache.set(video, { root, stack });
        return root;
    }

    // Legacy video wrappers can be siblings of the native toolbar. Use them only
    // until a common root is discoverable, without caching away future upgrades.
    const knownRoots = [video.closest?.('.bitmovinplayer-container, #player-container'),
        document.querySelector('.bitmovinplayer-container'), document.getElementById('player-container')];
    for (const knownRoot of knownRoots) {
        if (validRoot(knownRoot)) return knownRoot;
    }
    return null;
}

function showToast(message, isError = true) {
    let toast = document.getElementById('cr-dual-sub-toast');
    if (toast) toast.remove();
    toast = document.createElement('div');
    toast.id = 'cr-dual-sub-toast';
    toast.style.cssText = `position:absolute; top:20px; left:20px; background:${isError ? 'rgba(220, 53, 69, 0.9)' : 'rgba(40, 167, 69, 0.9)'}; color:white; padding:10px 15px; border-radius:6px; z-index:99999; font-weight:bold; font-family:sans-serif; pointer-events:none; box-shadow:0 4px 6px rgba(0,0,0,0.3);`;
    toast.innerText = message;
    const container = findPlayerContainer(document.querySelector('video'));
    if (!container) return;
    container.appendChild(toast);
    setTimeout(() => { if (toast) toast.remove(); }, 6000);
}

function findTrackInManifest(data, lang, preferCaptions = false) {
    const fuzzyLang = lang.split('-')[0]; 
    const checkSubtitles = () => {
        if (data.subtitles) {
            if (data.subtitles[lang] && data.subtitles[lang].url) return { url: data.subtitles[lang].url, format: data.subtitles[lang].format || 'ass' };
            const subKey = Object.keys(data.subtitles).find(k => k.startsWith(fuzzyLang) && data.subtitles[k].url);
            if (subKey) return { url: data.subtitles[subKey].url, format: data.subtitles[subKey].format || 'ass' };
        }
        return null;
    };
    const checkCaptions = () => {
        if (data.captions) {
            if (data.captions[lang] && data.captions[lang].url) return { url: data.captions[lang].url, format: data.captions[lang].format || 'vtt' };
            const capKey = Object.keys(data.captions).find(k => k.startsWith(fuzzyLang) && data.captions[k].url);
            if (capKey) return { url: data.captions[capKey].url, format: data.captions[capKey].format || 'vtt' };
        }
        return null;
    };
    return preferCaptions ? (checkCaptions() || checkSubtitles()) : (checkSubtitles() || checkCaptions());
}

async function initDualSubs(detail, settings, session = activeEpisodeSession) {
    if (!isCurrentSession(session)) return;
    const { secondLang: targetLang, transMode } = settings;
    const { url, options = {}, data } = detail;
    session.manifestState = 'loading';
    let hasWaitedForCrossTrack = false;
    let crossTrackFailed = false;
    const manifests = new Map();
    const downloads = new Map();
    const findCrossTrack = async (lang, preferCaptions = false, targetAudioLocale = null) => {
        if (!isCurrentSession(session)) return null;
        const versions = data.versions ||[];
        const targetVersion = (targetAudioLocale === 'original' ? versions.find(v => v.original === true)
            : versions.find(v => v.audio_locale === targetAudioLocale))
            || versions.find(v => v.original === true) || versions.find(v => v.audio_locale === 'ja-JP');
        if (!targetVersion || !targetVersion.guid || !url) return null;
        const currentGuidMatch = url.match(/\/(?:v3|v2\/manifest)\/([^/?]+)(?=\/|\?|$)/);
        if (!currentGuidMatch) return null;
        if (currentGuidMatch && currentGuidMatch[1] === targetVersion.guid) {
            return lang ? findTrackInManifest(data, lang, preferCaptions) : findSourceTrack(data, targetLang);
        }
        if (!hasWaitedForCrossTrack) {
            hasWaitedForCrossTrack = true;
            await new Promise(r => setTimeout(r, 2500));
        }
        if (!isCurrentSession(session)) return null;
        const newUrl = url.replace(/\/(v3|v2\/manifest)\/[^/?]+(?=\/|\?|$)/, `/$1/${encodeURIComponent(targetVersion.guid)}`);
        const fetchUrl = newUrl.includes('?') ? newUrl + '&cr_cross_track=1' : newUrl + '?cr_cross_track=1';
        try {
            if (!manifests.has(fetchUrl)) manifests.set(fetchUrl, (async () => {
                const safeHeaders = new Headers(options.headers || {});
                const result = await fetchSessionResource(session, fetchUrl, { headers: safeHeaders }, 'json');
                // Release each temporary playback slot once, including after navigation.
                if (result?.assetId && result.token && result.token !== data.token) {
                    const controller = new AbortController();
                    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
                    const deleteUrl = `https://www.crunchyroll.com/playback/v1/token/${encodeURIComponent(result.assetId)}/${encodeURIComponent(result.token)}`;
                    fetch(deleteUrl, { method: 'DELETE', headers: safeHeaders, signal: controller.signal })
                        .catch(() => {}).finally(() => clearTimeout(timer));
                }
                return result;
            })());
            const originalData = await manifests.get(fetchUrl);
            if (!originalData) return null;
            if (!isCurrentSession(session)) return null;
            return lang ? findTrackInManifest(originalData, lang, preferCaptions) : findSourceTrack(originalData, targetLang);
        } catch (e) { crossTrackFailed = true; return null; }
    };
    const readTrack = async track => {
        if (!track) return [];
        if (!downloads.has(track.url)) downloads.set(track.url, (async () => {
            const text = await fetchSessionResource(session, track.url, {}, 'text');
            if (text == null) return [];
            return String(track.format).toLowerCase() === 'vtt' ? parseVTT(text) : parseASS(text);
        })());
        return downloads.get(track.url);
    };
    try {
        let targetTrack = transMode === 'force_ai' ? null : findTrackInManifest(data, targetLang);
        if (!targetTrack && transMode !== 'force_ai') targetTrack = await findCrossTrack(targetLang, false, 'original');
        let official = [];
        if (targetTrack) {
            session.trackUrl = targetTrack.url;
            try { official = await readTrack(targetTrack); }
            catch (error) { if (transMode === 'native') throw error; }
        }
        if (!isCurrentSession(session)) return;
        if (official.length) {
            renderSubtitlesOnVideo(official.map((sub, cueId) => ({ ...sub, cueId, needsTranslation: false })), false, settings, session);
        }
        let source = [], sourceLoadFailed = false;
        if (transMode !== 'native') {
            let sourceTrack = findSourceTrack(data, targetLang, transMode === 'force_ai');
            if (!sourceTrack) sourceTrack = await findCrossTrack('en-US', true, 'en-US');
            if (!sourceTrack) sourceTrack = await findCrossTrack(null, true, 'original');
            try { source = await readTrack(sourceTrack); }
            catch (error) { sourceLoadFailed = true; if (!official.length) throw error; }
        }
        if (!isCurrentSession(session)) return;
        const officialIndex = createSubtitleIndex(official);
        const missing = source.filter(sub => !officialIndex.overlaps(sub.start, sub.end))
            .map(sub => ({ ...sub, needsTranslation: true }));
        const parsedSubs = [...official.map(sub => ({ ...sub, needsTranslation: false })), ...missing]
            .map((sub, cueId) => ({ ...sub, cueId }));
        if (!parsedSubs.length) {
            session.manifestState = 'failed';
            showToast(chrome.i18n.getMessage(transMode === 'native' ? 'toast_no_official_subs' : 'toast_parse_failed'));
            return;
        }
        session.cacheContext = await createTranslationCacheContext(detail, parsedSubs);
        if (!isCurrentSession(session)) return;
        session.manifestState = sourceLoadFailed || crossTrackFailed ? 'failed' : 'ready';
        if (!official.length || missing.length) renderSubtitlesOnVideo(parsedSubs, missing.length > 0, settings, session);
        showToast(chrome.i18n.getMessage("toast_loaded"), false);
    } catch (e) {
        if (isCurrentSession(session)) {
            session.manifestState = 'failed';
            showToast(chrome.i18n.getMessage("toast_download_failed"));
        }
    }
}

/**
 * Hash stable episode/cue identity without expiring URLs.
 * @param {Object} detail Captured playback manifest and route.
 * @param {Array<Object>} cues Complete merged track with numeric cue IDs.
 * @returns {Promise<string>} Opaque identity, or empty when hashing is unavailable.
 */
async function createTranslationCacheContext(detail, cues) {
    if (!globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') return '';
    const path = detail.pagePathname || location.pathname;
    const episode = path.match(/\/watch\/([^/]+)/)?.[1] || detail.mediaId
        || detail.url?.match(/\/(?:v3|v2\/manifest)\/([^/?]+)/)?.[1] || path;
    const identity = JSON.stringify({ version: 1, episode,
        cues: cues.map(sub => [sub.cueId, sub.start, sub.end, sub.text, sub.needsTranslation !== false]) });
    try {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
        return `track-v1:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
    } catch (_) { return ''; }
}

/** Prefer English captions, then any available source instead of requiring English. */
function findSourceTrack(data, targetLang, allowTarget = true) {
    const english = findTrackInManifest(data, 'en-US', true);
    if (english && (allowTarget || !targetLang.startsWith('en'))) return english;
    const languages = [...new Set([...Object.keys(data.captions || {}), ...Object.keys(data.subtitles || {})])];
    languages.sort((a, b) => Number(a === targetLang) - Number(b === targetLang));
    for (const lang of languages) {
        if (!allowTarget && lang === targetLang) continue;
        const track = findTrackInManifest(data, lang, true);
        if (track) return track;
    }
    return null;
}

/** Keep subtitle downloads abortable and time out while reading the body too. */
async function fetchSessionResource(session, url, options, format) {
    if (!isCurrentSession(session)) return null;
    const controller = new AbortController();
    session.controllers.add(controller);
    const timeout = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
        const response = await fetch(url, { ...options, signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        return await response[format]();
    } finally {
        clearTimeout(timeout);
        session.controllers.delete(controller);
    }
}

/** A port message every 20 seconds keeps an active MV3 request alive. */
function openTranslationChannel(lines, settings, callbacks, requestOptions = {}) {
    if (!ensureExtensionAvailable()) throw new Error('Extension context invalidated');
    const action = settings.streaming && settings.transEngine === 'custom_llm' ? 'translate_stream' : 'translate_batch';
    const port = chrome.runtime.connect({ name: action });
    let settled = false;
    let heartbeat;
    const finish = (data, success, error, metadata = {}) => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        try { port.disconnect(); } catch (_) {}
        callbacks.onDone(data, success, error, metadata);
    };
    port.onMessage.addListener(message => {
        if (settled || !message) return;
        if (message.type === 'partial') callbacks.onPartial(message.translations || {});
        if (message.type === 'status') callbacks.onStatus?.(message);
        if (message.type === 'done') finish(message.translations, message.success, message.error, message);
    });
    port.onDisconnect.addListener(() => {
        const error = typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : null;
        finish(null, false, error || 'Translation connection closed', { retryable: true });
    });
    const cancel = () => {
        if (settled) return;
        settled = true;
        clearInterval(heartbeat);
        try { port.disconnect(); } catch (_) {}
    };
    try {
        port.postMessage({ action, lines, settings, ...requestOptions });
        if (!settled) {
            heartbeat = setInterval(() => {
                if (!ensureExtensionAvailable()) { cancel(); return; }
                try { port.postMessage({ action: 'ping' }); }
                catch (error) { finish(null, false, error.message, { retryable: true }); }
            }, 20000);
        }
    } catch (error) {
        cancel();
        throw error;
    }
    return { cancel };
}

function parseVTT(vttText) {
    const lines = vttText.split(/\r?\n/); const result =[]; let i = 0; let cueCounter = 0;
    const timeToSeconds = (timeStr) => {
        const parts = timeStr.trim().split(':'); let secs = 0;
        if (parts.length === 3) secs = parseInt(parts[0]) * 3600 + parseInt(parts[1]) * 60 + parseFloat(parts[2]);
        else if (parts.length === 2) secs = parseInt(parts[0]) * 60 + parseFloat(parts[1]);
        return secs;
    };
    while (i < lines.length) {
        const line = lines[i].trim();
        if (line.includes('-->')) {
            const times = line.split('-->');
            const start = timeToSeconds(times[0]); const end = timeToSeconds(times[1].trim().split(' ')[0]); 
            let text = ""; i++;
            while (i < lines.length && lines[i].trim() !== '') {
                const entities = { amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f' };
                let cleanLine = lines[i].replace(/<[^>]+>/g, '').replace(/&(amp|lt|gt|nbsp|lrm|rlm);/g, (_, key) => entities[key]).trim();
                if (cleanLine) text += (text ? '\n' : '') + cleanLine;
                i++;
            }
            if (text) result.push({ cueId: cueCounter++, start, end, text });
        } else i++;
    }
    return result;
}

function parseASS(assText) {
    const lines = assText.split(/\r?\n/); const result =[]; let cueCounter = 0;
    const timeToSeconds = (timeStr) => {
        if (!timeStr) return 0; const parts = timeStr.split(':');
        return (parseFloat(parts[0]) || 0) * 3600 + (parseFloat(parts[1]) || 0) * 60 + (parseFloat(parts[2]) || 0);
    };
    for (const line of lines) {
        if (!line.startsWith('Dialogue:')) continue;
        const parts = line.split(','); if (parts.length < 10) continue;
        let drawing = false;
        const fragments = parts.slice(9).join(',').split(/(\{[^}]*\})/g);
        const cleanText = fragments.map(fragment => {
            if (fragment.startsWith('{')) {
                for (const match of fragment.matchAll(/\\p(\d+)\b/g)) drawing = Number(match[1]) > 0;
                return '';
            }
            return drawing ? '' : fragment;
        }).join('').replace(/\\[Nn]/g, '\n').replace(/\\h/g, '\u00a0').trim();
        if (cleanText) result.push({ cueId: cueCounter++, start: timeToSeconds(parts[1]), end: timeToSeconds(parts[2]), text: cleanText });
    }
    return result;
}

/** A start-time index plus prefix maximum ends also handles overlapping cues. */
function createSubtitleIndex(cues) {
    const sorted = [...cues].sort((a, b) => a.start - b.start || a.end - b.end);
    const maximumEnds = [];
    sorted.forEach((cue, index) => { maximumEnds[index] = Math.max(cue.end, maximumEnds[index - 1] ?? -Infinity); });
    const firstEndingAfter = time => {
        let lo = 0, hi = sorted.length;
        while (lo < hi) {
            const middle = (lo + hi) >>> 1;
            if (maximumEnds[middle] <= time) lo = middle + 1;
            else hi = middle;
        }
        return lo;
    };
    const active = time => {
        const result = [];
        for (let i = firstEndingAfter(time); i < sorted.length && sorted[i].start <= time; i++) {
            if (sorted[i].end > time) result.push(sorted[i]);
        }
        return result;
    };
    const overlaps = (start, end) => {
        const i = firstEndingAfter(start);
        return i < sorted.length && sorted[i].start < end;
    };
    return { cues: sorted, firstEndingAfter, active, overlaps };
}

/** Wait for the player without allowing an old episode to mount later. */
function renderSubtitlesOnVideo(parsedSubs, useAI, settings, session = activeEpisodeSession) {
    session.cancelPendingMount?.();
    let intervalId;
    const cancel = () => {
        clearInterval(intervalId);
        session.cleanup.delete(cancel);
        if (session.cancelPendingMount === cancel) session.cancelPendingMount = null;
    };
    const mount = () => {
        if (!isCurrentSession(session)) { cancel(); return; }
        const video = document.querySelector('video');
        const player = findPlayerContainer(video);
        if (!video || !player) return;
        cancel();
        session.cleanup.delete(cancel);
        setupContainerAndListen(video, player, parsedSubs, useAI, settings, session);
    };
    intervalId = setInterval(mount, 500);
    session.cancelPendingMount = cancel;
    session.cleanup.add(cancel);
    mount();
}

/** Extract display text from supported provider response shapes. */
function subtitleText(value, fallback = '') {
    if (typeof value === 'string') return value.replace(/\\n/g, '\n');
    if (Array.isArray(value)) return value.map(item => subtitleText(item)).join('\n');
    if (value && typeof value === 'object') {
        for (const key of ['translation', 'text', 'target', 'content']) {
            if (typeof value[key] === 'string') return subtitleText(value[key]);
        }
    }
    return fallback;
}

/** Bind one session to the live video with indexed timing and a bounded work queue. */
function setupContainerAndListen(video, playerContainer, parsedSubs, useAI, inputSettings, session = activeEpisodeSession) {
    if (!isCurrentSession(session)) return;
    session.disposeRenderer?.();
    session.hasRenderer = true;
    const settings = CRSettings.normalize(inputSettings);
    const timeline = createSubtitleIndex(parsedSubs);
    let boundVideo = video;
    let subContainer = document.getElementById('my-cr-dual-sub-container');
    if (!subContainer) {
        subContainer = document.createElement('div');
        subContainer.id = 'my-cr-dual-sub-container';
    }
    playerContainer.appendChild(subContainer);
    let textElement = document.getElementById('my-cr-dual-sub-text');
    if (!textElement) {
        textElement = document.createElement('div');
        textElement.id = 'my-cr-dual-sub-text';
        subContainer.appendChild(textElement);
    }
    CRSubtitleUI.setup(playerContainer, settings, useAI);

    const streamingCache = Object.create(null);
    const inFlight = new Set();
    const jobs = new Set();
    const failures = new Map();
    const MAX_ATTEMPTS = 3;
    let fatalError = false;
    let retryTimer = null;
    let currentActiveSubs = [];
    let queue = [], queueHead = 0, scanCursor = 0;
    const queued = new Set();
    let previousTime = -Infinity, previousHorizon = -Infinity;
    const cueKey = sub => sub.cueId !== undefined ? sub.cueId : sub.text;
    const needsTranslation = sub => useAI && sub.needsTranslation !== false;
    const isCached = key => Object.prototype.hasOwnProperty.call(translationCache, key);
    const playbackTime = () => boundVideo.currentTime - settings.subDelay;
    const horizon = time => boundVideo.paused ? time : settings.preloadWholeEpisode ? Infinity : time + (settings.preloadSeconds || 60);
    const relevant = (sub, time, end) => sub.end > time && sub.start <= end;
    const bypassCacheKeys = new Set();
    const totalCues = timeline.cues.reduce((count, sub) => count + Number(needsTranslation(sub)), 0);
    let completedCues = timeline.cues.reduce((count, sub) => count + Number(needsTranslation(sub) && isCached(cueKey(sub))), 0);
    let cacheHits = 0, lastError = '', nextRetryAt = 0;
    let historyRevision = 0, cachedHistoryRevision = -1, historyCache = [];
    let lastToolsSnapshot = '';

    const message = (key, fallback) => chrome.i18n.getMessage(key) || fallback;
    /** @param {*} error Provider/connection error. @returns {string} Bounded display text with credentials removed. */
    function safeError(error) {
        let text = String(error || message('toast_api_error', 'Translation failed.'));
        if (settings.apiKey) text = text.split(settings.apiKey).join('[redacted]');
        return text.replace(/https?:\/\/[^\s<>"']+/gi, '[service]')
            .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
            .replace(/\b(api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]').slice(0, 300);
    }

    /** @returns {Array<Object>} Lazily rebuilt source/translation history for the current session. */
    function getHistory() {
        if (!isCurrentSession(session)) return [];
        if (cachedHistoryRevision !== historyRevision) {
            historyCache = timeline.cues.map(sub => ({ id: cueKey(sub), start: sub.start, end: sub.end,
                source: sub.text, translation: needsTranslation(sub) && isCached(cueKey(sub))
                    ? subtitleText(translationCache[cueKey(sub)]) : '', isAI: needsTranslation(sub) }));
            cachedHistoryRevision = historyRevision;
        }
        return historyCache;
    }

    /** @returns {Object} Current work counts and phase without scanning the subtitle track. */
    function getStatus() {
        if (!isCurrentSession(session)) return { phase: 'idle', queued: 0, active: 0, completed: 0, total: 0, cacheHits: 0, canRetry: false };
        const activeJobs = [...jobs];
        const phases = ['translating', 'retrying', 'rate_limited', 'queued', 'cache'];
        let phase = fatalError ? 'error' : phases.find(value => activeJobs.some(job => job.status.phase === value));
        const exhausted = currentActiveSubs.some(sub => (failures.get(cueKey(sub))?.attempts || 0) >= MAX_ATTEMPTS);
        if (!phase) phase = retryTimer ? 'retrying' : exhausted ? 'error'
            : totalCues > 0 && completedCues === totalCues ? 'complete'
            : boundVideo.paused ? 'paused' : queued.size ? 'queued' : 'idle';
        const waits = [nextRetryAt, ...activeJobs.map(job => job.status.retryAt || 0)].filter(at => at > Date.now());
        const retryAt = waits.length ? Math.min(...waits) : 0;
        const canRetry = currentActiveSubs.some(needsTranslation) && !activeJobs.some(job => job.bypassCache
            && job.cues.some(sub => currentActiveSubs.some(active => cueKey(active) === cueKey(sub))));
        const waitingJobs = activeJobs.filter(job => ['queued', 'rate_limited', 'retrying'].includes(job.status.phase));
        return { phase, queued: queued.size + waitingJobs.reduce((count, job) => count + job.cues.length, 0),
            active: activeJobs.reduce((count, job) => count + (waitingJobs.includes(job) ? 0 : job.cues.length), 0),
            completed: completedCues, total: totalCues,
            cacheHits, canRetry, ...(retryAt > Date.now() ? { retryAfterMs: retryAt - Date.now() } : {}),
            ...(lastError ? { error: lastError } : {}) };
    }

    /** @returns {void} Notify open tools only when status, active cues or history actually changed. */
    function refreshTools() {
        if (typeof CRSubtitleTools === 'undefined' || !isCurrentSession(session)) return;
        const status = getStatus();
        const snapshot = JSON.stringify([status.phase, status.queued, status.active, status.completed, status.cacheHits,
            status.error, status.canRetry, Math.ceil((status.retryAfterMs || 0) / 1000), historyRevision, currentActiveSubs.map(cueKey)]);
        if (snapshot === lastToolsSnapshot) return;
        lastToolsSnapshot = snapshot;
        CRSubtitleTools.refresh();
    }

    /** @returns {Promise<Object>} Start bypassing cached results for active AI cues without resetting other translations. */
    async function retryCurrent() {
        if (!ensureExtensionAvailable() || !isCurrentSession(session)) return { success: false, error: 'Playback session ended.' };
        const active = timeline.active(playbackTime()).filter(needsTranslation);
        if (!active.length) return { success: false, error: message('tools_no_ai_cue', 'No AI subtitle is active at this time.') };
        const keys = new Set(active.map(cueKey));
        if ([...jobs].some(job => job.bypassCache && job.cues.some(sub => keys.has(cueKey(sub))))) {
            return { success: false, error: message('tools_retry_in_progress', 'These subtitles are already being translated again.') };
        }
        [...jobs].forEach(job => { if (job.cues.some(sub => keys.has(cueKey(sub)))) job.cancel(); });
        keys.forEach(key => {
            if (isCached(key)) { delete translationCache[key]; completedCues--; }
            delete streamingCache[key]; failures.delete(key); bypassCacheKeys.add(key);
        });
        fatalError = false; lastError = ''; historyRevision++;
        currentActiveSubs = timeline.active(playbackTime());
        cancelIrrelevant(); updateQueue(true); renderActive(); scheduleRetries(); pump(); refreshTools();
        return { success: true };
    }

    /** @param {number} seconds Raw subtitle timestamp. @returns {void} Seek with the configured subtitle delay applied. */
    function seekHistory(seconds) {
        if (!isCurrentSession(session) || !Number.isFinite(Number(seconds))) return;
        const maximum = Number.isFinite(boundVideo.duration) ? boundVideo.duration : Infinity;
        boundVideo.currentTime = Math.min(maximum, Math.max(0, Number(seconds) + settings.subDelay));
        onTimeUpdate(true); scheduleRetries();
    }

    /** @returns {Promise<Object>} Clear persisted results while preserving current playback and local translations. */
    function clearPersistentCache() {
        if (!ensureExtensionAvailable() || !isCurrentSession(session)) return Promise.resolve({ success: false, error: 'Playback session ended.' });
        return new Promise(resolve => {
            try {
                chrome.runtime.sendMessage({ action: 'clear_translation_cache' }, response => {
                    const runtimeError = typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : null;
                    if (runtimeError || !response?.success) {
                        resolve({ success: false, error: safeError(runtimeError || response?.error || 'Could not clear translation cache.') });
                    } else resolve({ success: true });
                });
            } catch (error) { resolve({ success: false, error: safeError(error.message) }); }
        });
    }

    function renderActive() {
        if (!isCurrentSession(session)) return;
        const text = currentActiveSubs.map(sub => {
            if (!needsTranslation(sub)) return sub.text;
            const key = cueKey(sub);
            if (isCached(key)) return subtitleText(translationCache[key], sub.text);
            if (streamingCache[key] != null) return subtitleText(streamingCache[key]) + '▌';
            // Source fallback remains visible, but is never recorded as a successful translation.
            return fatalError || failures.has(key) ? sub.text : '…';
        }).join('\n');
        if (textElement.textContent !== text) textElement.textContent = text;
        textElement.style.setProperty('display', text ? 'inline-block' : 'none', 'important');
        refreshTools();
    }

    function enqueue(sub, priority = false) {
        const key = cueKey(sub);
        if (!needsTranslation(sub) || isCached(key) || inFlight.has(key) || queued.has(key)) return;
        const failure = failures.get(key);
        if (failure && (failure.attempts >= MAX_ATTEMPTS || failure.retryAt > Date.now())) return;
        queued.add(key);
        if (priority) queue.splice(queueHead, 0, sub);
        else queue.push(sub);
    }

    function updateQueue(rebuild = false) {
        const time = playbackTime(), end = horizon(time);
        if (rebuild || time < previousTime || time - previousTime > 5 || end < previousHorizon) {
            queue = []; queueHead = 0; queued.clear();
            scanCursor = timeline.firstEndingAfter(time);
        }
        for (; scanCursor < timeline.cues.length && timeline.cues[scanCursor].start <= end; scanCursor++) {
            const sub = timeline.cues[scanCursor];
            if (relevant(sub, time, end)) enqueue(sub);
        }
        previousTime = time; previousHorizon = end;
    }

    function scheduleRetries() {
        clearTimeout(retryTimer);
        retryTimer = null;
        nextRetryAt = 0;
        if (fatalError || !isCurrentSession(session)) return;
        const time = playbackTime(), end = horizon(time);
        let next = Infinity;
        failures.forEach((failure, key) => {
            if (failure.attempts < MAX_ATTEMPTS && !inFlight.has(key) && !queued.has(key) && relevant(failure.sub, time, end)) {
                next = Math.min(next, failure.retryAt);
            }
        });
        if (!Number.isFinite(next)) return;
        nextRetryAt = next;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!isCurrentSession(session)) return;
            const now = playbackTime(), until = horizon(now);
            failures.forEach(failure => {
                if (relevant(failure.sub, now, until)) enqueue(failure.sub, failure.sub.start <= now);
            });
            pump();
            scheduleRetries();
        }, Math.max(0, next - Date.now()));
        refreshTools();
    }

    function requestBatch(cues, bypassCache = false) {
        const chunk = cues.map(sub => ({ id: cueKey(sub), text: sub.text, start: sub.start, end: sub.end }));
        const job = { cues, bypassCache, status: { phase: 'queued' }, cacheHits: 0, channel: null, cancelled: false, finished: false };
        const release = () => {
            jobs.delete(job);
            chunk.forEach(item => { inFlight.delete(item.id); delete streamingCache[item.id]; });
            session.cleanup.delete(job.cancel);
        };
        job.cancel = () => {
            if (job.finished || job.cancelled) return;
            job.cancelled = true;
            job.channel?.cancel();
            release();
        };
        jobs.add(job);
        chunk.forEach(item => inFlight.add(item.id));
        session.cleanup.add(job.cancel);
        const onDone = (data, success, error, metadata = {}) => {
            if (job.cancelled || job.finished) return;
            job.finished = true;
            release();
            if (!ensureExtensionAvailable() || !isCurrentSession(session)) return;
            let failed = false;
            chunk.forEach((item, index) => {
                const translated = success && Array.isArray(data) ? subtitleText(data[index], null) : null;
                if (typeof translated === 'string' && translated.trim()) {
                    if (!isCached(item.id)) completedCues++;
                    translationCache[item.id] = translated;
                    failures.delete(item.id); bypassCacheKeys.delete(item.id); historyRevision++;
                } else {
                    failed = true;
                    const attempts = (failures.get(item.id)?.attempts || 0) + 1;
                    failures.set(item.id, { sub: cues[index], attempts,
                        retryAt: Date.now() + Math.max(Number(metadata.retryAfterMs) || 0, 1000 * 2 ** (attempts - 1)) });
                }
            });
            if (failed) {
                fatalError = metadata.critical === true || metadata.retryable === false;
                lastError = safeError(error);
                showToast(chrome.i18n.getMessage('toast_api_error'), true);
                if (fatalError) [...jobs].forEach(other => other.cancel());
            } else if (!failures.size) lastError = '';
            renderActive();
            scheduleRetries();
            pump();
        };
        try {
            job.channel = openTranslationChannel(chunk, settings, {
                onPartial: translations => {
                    if (job.cancelled || job.finished || !isCurrentSession(session)) return;
                    chunk.forEach(item => {
                        if (Object.prototype.hasOwnProperty.call(translations, item.id)) streamingCache[item.id] = translations[item.id];
                    });
                    renderActive();
                },
                onStatus: status => {
                    if (job.cancelled || job.finished || !isCurrentSession(session)) return;
                    if (['queued', 'translating', 'rate_limited', 'retrying', 'cache'].includes(status.phase)) job.status.phase = status.phase;
                    job.status.retryAt = status.retryAfterMs > 0 ? Date.now() + status.retryAfterMs : 0;
                    const hits = Number.isFinite(status.cacheHits) ? Math.max(0, status.cacheHits) : 0;
                    cacheHits += Math.max(0, hits - job.cacheHits);
                    job.cacheHits = Math.max(job.cacheHits, hits);
                    refreshTools();
                }, onDone
            }, { ...(session.cacheContext ? { cacheContext: session.cacheContext } : {}), bypassCache });
        } catch (error) { onDone(null, false, error.message, { retryable: true }); }
    }

    /**
     * Decide whether a gathered chunk should be dispatched immediately or held to form a larger batch.
     *
     * @param {Array<Object>} chunk Candidate cues gathered from the queue.
     * @param {boolean} bypassCache Whether this chunk is a manual cache-bypass retranslation.
     * @param {number} time Current adjusted playback timestamp in seconds.
     * @param {number} end Current preload horizon timestamp in seconds.
     * @returns {boolean} True when the chunk is full, urgent, paused, or at the end of the track.
     */
    function shouldSendChunk(chunk, bypassCache, time, end) {
        if (chunk.length >= settings.batchSize || bypassCache || boundVideo.paused || end === Infinity) return true;
        if (scanCursor >= timeline.cues.length) return true;
        const urgentLead = Math.min(20, Math.max(5, (settings.preloadSeconds || 60) / 3));
        return chunk[0].start <= time + urgentLead;
    }

    function pump() {
        if (!useAI || fatalError || !isCurrentSession(session) || settings.secondLang === 'none') return;
        const time = playbackTime(), end = horizon(time);
        while (jobs.size < settings.concurrency) {
            const startHead = queueHead;
            const chunk = [];
            let bypassCache = false;
            while (queueHead < queue.length && chunk.length < settings.batchSize) {
                const sub = queue[queueHead++], key = cueKey(sub);
                const failure = failures.get(key);
                if (isCached(key) || inFlight.has(key) || !relevant(sub, time, end)
                    || failure && (failure.attempts >= MAX_ATTEMPTS || failure.retryAt > Date.now())) { queued.delete(key); continue; }
                const bypass = bypassCacheKeys.has(key);
                if (chunk.length && bypass !== bypassCache) { queueHead--; break; }
                queued.delete(key);
                bypassCache = bypass;
                chunk.push(sub);
            }
            if (!chunk.length) break;
            if (!shouldSendChunk(chunk, bypassCache, time, end)) {
                if (queueHead - startHead !== chunk.length) {
                    queue.splice(startHead, queueHead - startHead, ...chunk);
                }
                queueHead = startHead;
                chunk.forEach(sub => queued.add(cueKey(sub)));
                break;
            }
            requestBatch(chunk, bypassCache);
        }
        if (queueHead > 128 && queueHead > queue.length / 2) {
            queue = queue.slice(queueHead); queueHead = 0;
        }
        refreshTools();
    }

    function cancelIrrelevant() {
        const time = playbackTime(), end = horizon(time);
        [...jobs].forEach(job => {
            if (!job.cues.some(sub => relevant(sub, time, end))) job.cancel();
        });
        const active = timeline.active(time);
        if (active.some(sub => needsTranslation(sub) && !isCached(cueKey(sub)) && !inFlight.has(cueKey(sub)))) {
            // Even a future cue inside the window must not occupy every slot after a backward seek.
            const expendable = [...jobs].filter(job => !job.cues.some(sub => sub.start <= time && sub.end > time))
                .sort((a, b) => b.cues[0].start - a.cues[0].start);
            while (jobs.size >= settings.concurrency && expendable.length) expendable.shift().cancel();
        }
    }

    function onTimeUpdate(force = false) {
        if (!ensureExtensionAvailable() || !isCurrentSession(session) || settings.secondLang === 'none') return;
        const time = playbackTime();
        const rebuild = force === true || time < previousTime || time - previousTime > 5;
        if (rebuild) cancelIrrelevant();
        currentActiveSubs = timeline.active(time);
        if (useAI) updateQueue(rebuild);
        renderActive();
        pump();
    }
    const onSeek = () => { onTimeUpdate(true); scheduleRetries(); };
    const onPlaybackStateChange = () => { onTimeUpdate(true); scheduleRetries(); };
    function detachVideo() {
        if (!boundVideo) return;
        boundVideo.removeEventListener('timeupdate', onTimeUpdate);
        boundVideo.removeEventListener('seeked', onSeek);
        boundVideo.removeEventListener('seeking', onSeek);
        boundVideo.removeEventListener('pause', onPlaybackStateChange);
        boundVideo.removeEventListener('play', onPlaybackStateChange);
        if (boundVideo._dualSubListener === onTimeUpdate) delete boundVideo._dualSubListener;
    }
    function bindVideo(nextVideo) {
        detachVideo();
        boundVideo = nextVideo;
        if (boundVideo._dualSubListener) boundVideo.removeEventListener('timeupdate', boundVideo._dualSubListener);
        boundVideo._dualSubListener = onTimeUpdate;
        boundVideo.addEventListener('timeupdate', onTimeUpdate);
        boundVideo.addEventListener('seeked', onSeek);
        boundVideo.addEventListener('seeking', onSeek);
        boundVideo.addEventListener('pause', onPlaybackStateChange);
        boundVideo.addEventListener('play', onPlaybackStateChange);
    }
    bindVideo(video);
    session.refresh = updated => {
        const policyKeys = ['streaming', 'rpmLimitEnabled', 'rpmValue', 'batchSize', 'concurrency', 'preloadSeconds', 'preloadWholeEpisode', 'autoRepairEnabled', 'subDelay'];
        const oldPolicy = JSON.stringify(policyKeys.map(key => settings[key]));
        const oldTransport = [settings.streaming, settings.rpmLimitEnabled, settings.rpmValue].join(':');
        if (updated) Object.assign(settings, CRSettings.normalize(updated));
        const newTransport = [settings.streaming, settings.rpmLimitEnabled, settings.rpmValue].join(':');
        if (oldTransport !== newTransport) [...jobs].forEach(job => job.cancel());
        CRSubtitleUI.apply(settings, useAI);
        if (oldPolicy === JSON.stringify(policyKeys.map(key => settings[key]))) return;
        cancelIrrelevant();
        onTimeUpdate(true);
        scheduleRetries();
    };
    const toolsCallbacks = { getHistory, getStatus, onRetryCurrent: retryCurrent, onSeek: seekHistory, onClearCache: clearPersistentCache };
    if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.setup(playerContainer, toolsCallbacks);
    const heartbeatInterval = setInterval(() => {
        if (!isCurrentSession(session)) return;
        const currentVideo = document.querySelector('video');
        const currentPlayer = findPlayerContainer(currentVideo);
        const changed = currentVideo && currentPlayer && currentVideo !== boundVideo;
        if (changed) bindVideo(currentVideo);
        if (currentPlayer && (subContainer.parentElement !== currentPlayer || !textElement.isConnected || !document.getElementById('cr-inplayer-controls-wrapper'))) {
            currentPlayer.appendChild(subContainer);
            if (!textElement.isConnected) subContainer.appendChild(textElement);
            CRSubtitleUI.setup(currentPlayer, settings, useAI);
        }
        if (currentPlayer && typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.setup(currentPlayer, toolsCallbacks);
        if (changed) onTimeUpdate(true);
    }, 1000);
    const dispose = () => {
        session.hasRenderer = false;
        clearInterval(heartbeatInterval);
        clearTimeout(retryTimer);
        [...jobs].forEach(job => job.cancel());
        detachVideo();
        if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.remove();
        session.cleanup.delete(dispose);
        if (session.disposeRenderer === dispose) session.disposeRenderer = null;
    };
    session.disposeRenderer = dispose;
    session.cleanup.add(dispose);
    onTimeUpdate(true);
}

/** Remove subtitle DOM together with its listeners, requests and style controls. */
function removeExistingSubtitles() {
    resetSubtitlePipeline();
    for (const id of ['my-cr-dual-sub-container', 'cr-dual-sub-toast']) {
        const node = document.getElementById(id);
        if (node) node.remove();
    }
}
