// ==========================================
// Crunchyroll AI Bilingual Subtitles Pro - content.js
// Core subtitle parsing, SPA lifecycle, and real-time translation scheduler.
// ==========================================

const FETCH_TIMEOUT_MS = 15000;
const CROSS_TRACK_DELAY_MS = 2500;
const ASS_MERGE_GAP_SECONDS = 0.12;
const FALLBACK_OVERLAP_MIN_SECONDS = 0.4;
const FALLBACK_OVERLAP_RATIO = 0.45;
const MAX_RETRY_ATTEMPTS = 2;
const FAILURE_EXPIRY_GRACE_SECONDS = 2;
const PLAYBACK_GUID_PATTERN = /\/(?:playback\/)?(v\d+\/manifest|v\d+)\/([^/?]+)(?=\/|\?|$)/;
const SIMPLIFIED_CHINESE_LOCALES = new Set(['zh-cn', 'zh-hans', 'zh-sg']);
const TRADITIONAL_CHINESE_LOCALES = new Set(['zh-tw', 'zh-hk', 'zh-hant', 'zh-mo']);

const DEFAULT_SETTINGS = CRSettings.DEFAULTS;
const translationCache = Object.create(null);
let sessionCounter = 0;
let crossTrackRequestCounter = 0;
let activeEpisodeSession = createEpisodeSession();
let currentSettings = CRSettings.normalize();
let settingsHydratedFromChange = false;
let lastManifest = null;
let extensionRetired = false;
let pathIntervalId = null;
let lastProcessedUrl = '';
const playerContainerCache = new WeakMap();

/**
 * Safely read a localized i18n message without throwing if extension context invalidates.
 *
 * @param {string} key - i18n message key.
 * @param {string} [fallback=''] - Fallback string when unavailable.
 * @returns {string} Localized text or fallback.
 */
function safeGetMessage(key, fallback = '') {
    try {
        return (typeof chrome !== 'undefined' && chrome.i18n && chrome.i18n.getMessage(key)) || fallback;
    } catch (_) {
        return fallback;
    }
}

/**
 * Extract the canonical Crunchyroll episode ID from a watch URL pathname.
 *
 * @param {string} pathname - URL pathname (with or without locale prefix/slug).
 * @returns {string} Episode identifier or empty string.
 */
function extractEpisodeId(pathname) {
    if (typeof pathname !== 'string' || !pathname) return '';
    const match = pathname.match(/\/watch\/([^/?#]+)/);
    return match ? match[1] : '';
}

/**
 * Check whether two watch pathnames refer to the same episode.
 *
 * @param {string} pathA - First pathname.
 * @param {string} pathB - Second pathname.
 * @returns {boolean} True when both paths represent the same episode or exact path.
 */
function isSameEpisodePath(pathA, pathB) {
    const idA = extractEpisodeId(pathA);
    const idB = extractEpisodeId(pathB);
    if (idA && idB) return idA === idB;
    return pathA === pathB;
}

/**
 * Check whether a hostname matches a domain or any of its subdomains.
 *
 * @param {string} hostname - Lowercase hostname to test.
 * @param {string} domain - Trusted root domain.
 * @returns {boolean} True when hostname equals domain or ends with `.domain`.
 */
function matchesDomain(hostname, domain) {
    return hostname === domain || hostname.endsWith(`.${domain}`);
}

/**
 * Check whether a hostname is an IP literal or local/internal hostname.
 *
 * @param {string} hostname - Lowercase hostname to inspect.
 * @returns {boolean} True if local or numeric IP address.
 */
function isPrivateOrIpHost(hostname) {
    if (!hostname) return true;
    if (hostname === 'localhost' || hostname.endsWith('.localhost') || hostname.endsWith('.local') || hostname.endsWith('.internal')) return true;
    if (!hostname.includes('.')) return true;
    if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(hostname)) return true;
    if (hostname.includes(':') || hostname.startsWith('[')) return true;
    return false;
}

/**
 * Validate that a playback manifest URL uses HTTPS on a Crunchyroll domain or playback service host.
 *
 * @param {string} rawUrl - Manifest URL (absolute or same-origin relative).
 * @returns {boolean} True when trusted.
 */
function isTrustedCrunchyrollUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        const base = (typeof location !== 'undefined' && location.href) ? location.href : 'https://www.crunchyroll.com/';
        const parsed = new URL(rawUrl, base);
        if (parsed.protocol !== 'https:') return false;
        if (parsed.username || parsed.password) return false;
        const host = parsed.hostname.toLowerCase();
        if (isPrivateOrIpHost(host)) return false;
        return matchesDomain(host, 'crunchyroll.com') || matchesDomain(host, 'crunchyrollsvc.com');
    } catch (_) {
        return false;
    }
}

/**
 * Validate that a subtitle track URL uses HTTPS on a public non-IP host without credentials.
 *
 * Crunchyroll serves subtitle assets from multiple rotating third-party CDNs across regions,
 * so hardcoding a static CDN domain list causes false download failures while manifest origin
 * verification is already enforced by isTrustedCrunchyrollUrl.
 *
 * @param {string} rawUrl - Subtitle resource URL.
 * @returns {boolean} True when safe to fetch.
 */
function isTrustedSubtitleUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return false;
    try {
        const base = (typeof location !== 'undefined' && location.href) ? location.href : 'https://www.crunchyroll.com/';
        const parsed = new URL(rawUrl, base);
        if (parsed.protocol !== 'https:') return false;
        if (parsed.username || parsed.password) return false;
        const host = parsed.hostname.toLowerCase();
        if (isPrivateOrIpHost(host)) return false;
        return true;
    } catch (_) {
        return false;
    }
}

/**
 * Normalize subtitle cue text for deduplication and in-episode translation reuse.
 *
 * @param {string} text - Raw cue text.
 * @returns {string} Whitespace-normalized text.
 */
function normalizeCueText(text) {
    return String(text || '')
        .replace(/\r\n?/g, '\n')
        .split('\n')
        .map(line => line.trim())
        .filter(Boolean)
        .join('\n')
        .trim();
}

/**
 * Send a clear-translation-cache message to the background worker with strict error checking.
 *
 * @param {Function} [formatError] - Optional error sanitizer.
 * @returns {Promise<{success: boolean, error?: string}>} Operation result.
 */
function clearPersistentCacheMessage(formatError = msg => String(msg || 'Could not clear translation cache.')) {
    if (!ensureExtensionAvailable()) {
        return Promise.resolve({ success: false, error: 'Extension context invalidated.' });
    }
    return new Promise(resolve => {
        try {
            chrome.runtime.sendMessage({ action: 'clear_translation_cache' }, response => {
                const runtimeError = typeof chrome !== 'undefined' ? chrome.runtime?.lastError?.message : null;
                if (runtimeError || !response?.success) {
                    resolve({
                        success: false,
                        error: formatError(runtimeError || response?.error || 'Could not clear translation cache.')
                    });
                } else {
                    resolve({ success: true });
                }
            });
        } catch (error) {
            resolve({ success: false, error: formatError(error?.message || 'Could not clear translation cache.') });
        }
    });
}

/**
 * Retire an orphaned content script without calling invalid extension APIs.
 *
 * @returns {boolean} True when extension APIs remain available.
 */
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

/**
 * Own every asynchronous resource that must be retired when changing episodes.
 *
 * @returns {Object} Fresh episode session state container.
 */
function createEpisodeSession() {
    return {
        id: ++sessionCounter,
        trackUrl: '',
        manifestState: '',
        isCancelled: false,
        controllers: new Set(),
        cleanup: new Set(),
        hasRenderer: false
    };
}

/**
 * Check the captured session, rather than adopting the session after an await.
 *
 * @param {Object} session - Captured episode session object.
 * @returns {boolean} True if session is still active and valid.
 */
function isCurrentSession(session) {
    return !extensionRetired && CRSettings.extensionAvailable() && session === activeEpisodeSession && !session.isCancelled;
}

/**
 * Atomically reset the subtitle pipeline, aborting in-flight work and disposing UI/listeners.
 *
 * @returns {Object} Newly created active episode session.
 */
function resetSubtitlePipeline() {
    activeEpisodeSession.isCancelled = true;
    activeEpisodeSession.controllers.forEach(controller => controller.abort());
    activeEpisodeSession.cleanup.forEach(cleanup => cleanup());
    activeEpisodeSession = createEpisodeSession();

    Object.keys(translationCache).forEach(k => delete translationCache[k]);

    const textEl = document.getElementById('my-cr-dual-sub-text');
    if (textEl) {
        textEl.textContent = '';
        textEl.style.setProperty('display', 'none', 'important');
    }

    const videos = document.querySelectorAll('video');
    videos.forEach(v => {
        if (v._dualSubListener) {
            v.removeEventListener('timeupdate', v._dualSubListener);
            delete v._dualSubListener;
        }
    });
    if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.remove();
    CRSubtitleUI.remove();
    return activeEpisodeSession;
}

/**
 * Validate whether a click event is a genuine navigation away from the current episode.
 * Filters out modifier clicks, disabled controls, nested card buttons, and same-episode links.
 *
 * @param {MouseEvent} event - Mouse click event.
 * @returns {boolean} True when confirmed as genuine episode navigation.
 */
function isGenuineEpisodeNavigation(event) {
    if (!event || event.defaultPrevented || event.button !== 0) return false;
    if (event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return false;
    if (!event.target || typeof event.target.closest !== 'function') return false;

    if (event.target.closest('[data-t="see-more-episodes-btn"]')) {
        return false;
    }

    if (event.target.closest('[aria-disabled="true"], .disabled, [disabled]')) {
        return false;
    }

    const watchAnchor = event.target.closest('a[href*="/watch/"]');
    if (watchAnchor && watchAnchor.href) {
        const innerControl = event.target.closest(
            'button, [role="button"], input, select, textarea, [data-testid*="watchlist"], [data-t*="watchlist"]'
        );
        if (innerControl && innerControl !== watchAnchor
            && (typeof watchAnchor.contains !== 'function' || watchAnchor.contains(innerControl))) {
            return false;
        }
        if (watchAnchor.target && watchAnchor.target !== '_self') return false;
        if (watchAnchor.hasAttribute && watchAnchor.hasAttribute('download')) return false;
        try {
            const targetUrl = new URL(watchAnchor.href, location.href);
            if (location.origin && targetUrl.origin !== location.origin) return false;
            if (isSameEpisodePath(targetUrl.pathname, location.pathname)) {
                return false;
            }
            return true;
        } catch (_) {
            return false;
        }
    }

    const nextEpisodeBtn = event.target.closest('[data-testid="next-episode-button"]');
    if (nextEpisodeBtn) {
        if (nextEpisodeBtn.disabled || nextEpisodeBtn.getAttribute?.('aria-disabled') === 'true') return false;
        return true;
    }

    const prevNextWrapper = event.target.closest('.erc-prev-next-episode');
    if (prevNextWrapper) {
        const actionable = event.target.closest('a[href], button, [role="button"]');
        if (!actionable) return false;
        if (actionable.disabled || actionable.getAttribute?.('aria-disabled') === 'true') return false;
        if (actionable.href) {
            try {
                const targetUrl = new URL(actionable.href, location.href);
                if (isSameEpisodePath(targetUrl.pathname, location.pathname)) return false;
            } catch (_) {
                return false;
            }
        }
        return true;
    }

    return false;
}

// Signal A: immediate click response for genuine episode navigation.
document.addEventListener('click', (e) => {
    if (!ensureExtensionAvailable()) return;
    if (isGenuineEpisodeNavigation(e)) {
        lastProcessedUrl = '';
        lastManifest = null;
        resetSubtitlePipeline();
    }
}, true);

// Signal B: SPA route change detection using canonical episode ID comparison.
let currentPathname = location.pathname;
const checkPathChange = () => {
    if (!ensureExtensionAvailable()) return;
    if (location.pathname !== currentPathname) {
        const previousPath = currentPathname;
        currentPathname = location.pathname;
        if (!isSameEpisodePath(previousPath, currentPathname)) {
            lastProcessedUrl = '';
            lastManifest = null;
            resetSubtitlePipeline();
        }
    }
    ensurePlayerControls();
};
window.addEventListener('popstate', checkPathChange);
window.addEventListener('hashchange', checkPathChange);
pathIntervalId = setInterval(checkPathChange, 500);

// Stable module-level callbacks so 500ms ensurePlayerControls polling never resets CRSubtitleTools.
const defaultToolsCallbacks = Object.freeze({
    getHistory: () => [],
    getStatus: () => ({ phase: 'idle', queued: 0, active: 0, completed: 0, total: 0, cacheHits: 0, canRetry: false }),
    onRetryCurrent: () => Promise.resolve({
        success: false,
        error: safeGetMessage('tools_no_ai_cue', 'No AI subtitle is active at this time.')
    }),
    onSeek: (seconds) => {
        const video = selectPrimaryVideo();
        if (video && Number.isFinite(Number(seconds))) {
            video.currentTime = Math.max(0, Number(seconds));
        }
    },
    onClearCache: () => clearPersistentCacheMessage()
});

/**
 * Select the active content `<video>` element, avoiding hidden or idle ad video nodes.
 *
 * @returns {HTMLVideoElement|null} Best candidate video element in the current document.
 */
function selectPrimaryVideo() {
    const list = typeof document.querySelectorAll === 'function' ? Array.from(document.querySelectorAll('video')) : [];
    const videos = list.length ? list : [document.querySelector('video')].filter(Boolean);
    if (!videos.length) return null;
    if (videos.length === 1) return videos[0];

    let bestVideo = null;
    let bestScore = -Infinity;
    for (const candidate of videos) {
        if (!candidate || candidate.isConnected === false) continue;
        let score = 0;
        if (candidate.paused === false && candidate.ended !== true) score += 100;
        const readyState = Number(candidate.readyState) || 0;
        if (readyState >= 2) score += 40;
        else if (readyState > 0) score += 20;
        const vw = Number(candidate.videoWidth) || 0;
        const vh = Number(candidate.videoHeight) || 0;
        if (vw > 0 && vh > 0) score += 30;
        if (candidate.currentSrc || candidate.src) score += 15;
        let rect = null;
        try { rect = candidate.getBoundingClientRect?.(); } catch (_) {}
        if (rect && rect.width > 0 && rect.height > 0) {
            score += 25 + Math.min(20, (rect.width * rect.height) / 50000);
        }
        try {
            if (typeof getComputedStyle === 'function') {
                const style = getComputedStyle(candidate);
                if (style && (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0')) {
                    score -= 80;
                }
            }
        } catch (_) {}
        if (findPlayerContainer(candidate)) score += 20;
        if (score > bestScore) {
            bestScore = score;
            bestVideo = candidate;
        }
    }
    return bestVideo || videos[0];
}

/**
 * Proactively mount player controls once a player container is ready, unless subtitles are disabled.
 *
 * @returns {void}
 */
function ensurePlayerControls() {
    if (!ensureExtensionAvailable() || activeEpisodeSession.hasRenderer) return;
    if (currentSettings.secondLang === 'none') return;
    const video = selectPrimaryVideo();
    const player = findPlayerContainer(video);
    if (!player) return;

    CRSubtitleUI.setup(player, currentSettings, false);
    if (typeof CRSubtitleTools !== 'undefined') {
        CRSubtitleTools.setup(player, defaultToolsCallbacks);
    }
}

// Hydrate saved settings on startup so initial UI reflects persisted user preferences.
if (CRSettings.extensionAvailable()) {
    try {
        chrome.storage.local.get(DEFAULT_SETTINGS, (settings) => {
            if (!ensureExtensionAvailable() || chrome.runtime?.lastError) return;
            if (settingsHydratedFromChange) return;
            Object.assign(currentSettings, CRSettings.normalize(settings));
            if (currentSettings.secondLang === 'none' && !activeEpisodeSession.hasRenderer) {
                if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.remove();
                CRSubtitleUI.remove();
            } else if (activeEpisodeSession.refresh) {
                activeEpisodeSession.refresh(currentSettings);
            } else {
                CRSubtitleUI.apply(currentSettings, false);
            }
        });
    } catch (_) {
        // Storage read errors on startup fall back to normalized defaults.
    }
}

window.addEventListener('CR_SUBTITLE_DATA', (event) => {
    if (!ensureExtensionAvailable()) return;
    if (!event.detail) return;
    let detail;
    try { detail = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail; } catch (_) { return; }
    if (detail && !detail.url && !detail.data) detail = { url: '', options: {}, data: { subtitles: detail } };
    if (!detail || !detail.data) return;
    if (detail.url && !isTrustedCrunchyrollUrl(detail.url)) return;

    const currentEp = extractEpisodeId(location.pathname);
    const detailEp = detail.episodeId || extractEpisodeId(detail.pagePathname || '');
    if (currentEp && detailEp) {
        if (detailEp !== currentEp) return;
    } else if (detail.pagePathname && detail.pagePathname !== location.pathname) {
        return;
    }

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
            if (chrome.runtime?.lastError) { session.manifestState = 'failed'; return; }
            currentSettings = CRSettings.normalize(settings);
            if (currentSettings.secondLang !== 'none') initDualSubs(detail, currentSettings, session);
            else removeExistingSubtitles();
        });
    } catch (error) {
        session.manifestState = 'failed';
        if (ensureExtensionAvailable()) console.warn('[CR Bilingual Subtitles] Could not read settings:', error.message);
    }
});

// Live delay preview dispatched by subtitle-ui.js while dragging the delay slider.
window.addEventListener('CR_SUBTITLE_DELAY_PREVIEW', (event) => {
    if (!ensureExtensionAvailable()) return;
    let payload = event?.detail;
    if (typeof payload === 'string') {
        try { payload = JSON.parse(payload); } catch (_) { return; }
    }
    const rawDelay = payload?.subDelay;
    if (!Number.isFinite(Number(rawDelay))) return;
    const normalized = CRSettings.normalize({ ...currentSettings, subDelay: Number(rawDelay) });
    currentSettings.subDelay = normalized.subDelay;
    activeEpisodeSession.previewDelay?.(normalized.subDelay);
});

// Style controls and the popup share storage, so changes also apply while paused.
if (CRSettings.extensionAvailable()) chrome.storage.onChanged.addListener((changes, area) => {
    if (!ensureExtensionAvailable()) return;
    if (area !== 'local') return;
    const settingsSaved = Object.prototype.hasOwnProperty.call(changes, 'crSettingsSavedAt');
    const patch = Object.fromEntries(Object.entries(changes)
        .filter(([key]) => Object.prototype.hasOwnProperty.call(DEFAULT_SETTINGS, key))
        .map(([key, change]) => [key, change.newValue === undefined ? DEFAULT_SETTINGS[key] : change.newValue]));
    if (!Object.keys(patch).length && !settingsSaved) return;
    if (Object.keys(patch).length) {
        settingsHydratedFromChange = true;
        Object.assign(currentSettings, CRSettings.normalize({ ...currentSettings, ...patch }));
    }
    const translationKeys = ['secondLang', 'transMode', 'transEngine', 'apiUrl', 'aiModel', 'apiKey', 'reasoningEnabled'];
    if (translationKeys.some(key => key in patch) && lastManifest) {
        const session = resetSubtitlePipeline();
        if (currentSettings.secondLang === 'none') removeExistingSubtitles();
        else initDualSubs(lastManifest, currentSettings, session);
    } else if (patch.secondLang === 'none') {
        removeExistingSubtitles();
    } else if (activeEpisodeSession.refresh) {
        activeEpisodeSession.refresh(currentSettings, { resetErrors: settingsSaved });
    } else if (settingsSaved && lastManifest && currentSettings.secondLang !== 'none' && activeEpisodeSession.manifestState === 'failed') {
        const session = resetSubtitlePipeline();
        initDualSubs(lastManifest, currentSettings, session);
    }
});

/**
 * Resolve only a verified player root for this video, never a page-wide wrapper.
 *
 * @param {HTMLVideoElement|null} video - Current video in this document.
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
        videoRect ??= video.getBoundingClientRect?.();
        if (!videoRect || videoRect.width <= 0 || videoRect.height <= 0) break;
        const rect = root.getBoundingClientRect?.();
        if (!rect || rect.width <= 0 || rect.height <= 0) continue;
        const widthDiff = rect.width - videoRect.width;
        const heightDiff = rect.height - videoRect.height;
        const isOversizedShell = (heightDiff > 300 && rect.height > videoRect.height * 1.8)
            || (widthDiff > 350 && rect.width > videoRect.width * 2.2)
            || rect.top < videoRect.top - 200 || rect.bottom > videoRect.bottom + 300;
        if (isOversizedShell) continue;
        playerContainerCache.set(video, { root, stack });
        return root;
    }

    const knownRoots = [video.closest?.('.bitmovinplayer-container, #player-container'),
        document.querySelector('.bitmovinplayer-container'), document.getElementById('player-container')];
    for (const knownRoot of knownRoots) {
        if (validRoot(knownRoot)) return knownRoot;
    }
    return null;
}

/**
 * Determine the optimal DOM host for subtitle overlay, accounting for inner-container fullscreen.
 *
 * @param {HTMLElement|null} playerContainer - Resolved player container.
 * @returns {HTMLElement|null} Fullscreen element if nested inside player, otherwise playerContainer.
 */
function resolveSubtitleHost(playerContainer) {
    if (!playerContainer) return null;
    const fsElement = document.fullscreenElement || document.webkitFullscreenElement || null;
    if (fsElement && fsElement !== playerContainer
        && fsElement.tagName !== 'VIDEO'
        && fsElement.isConnected !== false
        && typeof playerContainer.contains === 'function'
        && playerContainer.contains(fsElement)) {
        return fsElement;
    }
    return playerContainer;
}

/**
 * Display a temporary non-interactive toast inside the player container.
 *
 * @param {string} message - Plain text notification message.
 * @param {boolean} [isError=true] - Whether to style as an error banner.
 * @returns {void}
 */
function showToast(message, isError = true) {
    if (!message) return;
    let toast = document.getElementById('cr-dual-sub-toast');
    if (toast) toast.remove();
    toast = document.createElement('div');
    toast.id = 'cr-dual-sub-toast';
    toast.style.cssText = `position:absolute; top:20px; left:20px; background:${isError ? 'rgba(220, 53, 69, 0.9)' : 'rgba(40, 167, 69, 0.9)'}; color:white; padding:10px 15px; border-radius:6px; z-index:99999; font-weight:bold; font-family:sans-serif; pointer-events:none; box-shadow:0 4px 6px rgba(0,0,0,0.3);`;
    toast.textContent = message;
    const container = resolveSubtitleHost(findPlayerContainer(selectPrimaryVideo()));
    if (!container) return;
    container.appendChild(toast);
    setTimeout(() => { if (toast && toast.isConnected !== false) toast.remove(); }, 6000);
}

/**
 * Check whether two BCP-47 language tags are compatible without conflating Simplified and Traditional Chinese.
 *
 * @param {string} requested - Target language tag.
 * @param {string} candidate - Candidate track language tag.
 * @returns {boolean} True when candidate satisfies requested language.
 */
function areLanguagesCompatible(requested, candidate) {
    if (typeof requested !== 'string' || typeof candidate !== 'string') return false;
    const req = requested.trim().toLowerCase();
    const cand = candidate.trim().toLowerCase();
    if (!req || !cand) return false;
    if (req === cand) return true;

    const reqBase = req.split('-')[0];
    const candBase = cand.split('-')[0];
    if (!reqBase || reqBase !== candBase) return false;

    if (reqBase === 'zh') {
        const reqSimplified = SIMPLIFIED_CHINESE_LOCALES.has(req);
        const reqTraditional = TRADITIONAL_CHINESE_LOCALES.has(req);
        const candSimplified = SIMPLIFIED_CHINESE_LOCALES.has(cand);
        const candTraditional = TRADITIONAL_CHINESE_LOCALES.has(cand);
        if (reqSimplified && candTraditional) return false;
        if (reqTraditional && candSimplified) return false;
        if ((reqSimplified || reqTraditional) && cand === 'zh') return false;
    }
    return true;
}

/**
 * Find a matching subtitle or caption track in a playback manifest.
 *
 * @param {Object} data - Playback manifest payload.
 * @param {string} lang - Target BCP-47 language code.
 * @param {boolean} [preferCaptions=false] - Prefer closed captions over subtitles when true.
 * @returns {{url: string, format: string, lang: string}|null} Matched track descriptor or null.
 */
function findTrackInManifest(data, lang, preferCaptions = false) {
    if (!data || typeof lang !== 'string' || !lang.trim()) return null;
    const normalizedLang = lang.trim();
    const checkCollection = (collection, defaultFormat) => {
        if (!collection || typeof collection !== 'object') return null;
        if (collection[normalizedLang] && collection[normalizedLang].url) {
            return {
                url: collection[normalizedLang].url,
                format: collection[normalizedLang].format || defaultFormat,
                lang: normalizedLang
            };
        }
        const exactKey = Object.keys(collection).find(
            k => k.toLowerCase() === normalizedLang.toLowerCase() && collection[k]?.url
        );
        if (exactKey) {
            return { url: collection[exactKey].url, format: collection[exactKey].format || defaultFormat, lang: exactKey };
        }
        const fuzzyKey = Object.keys(collection).find(
            k => areLanguagesCompatible(normalizedLang, k) && collection[k]?.url
        );
        if (fuzzyKey) {
            return { url: collection[fuzzyKey].url, format: collection[fuzzyKey].format || defaultFormat, lang: fuzzyKey };
        }
        return null;
    };
    const checkSubtitles = () => checkCollection(data.subtitles, 'ass');
    const checkCaptions = () => checkCollection(data.captions, 'vtt');
    return preferCaptions ? (checkCaptions() || checkSubtitles()) : (checkSubtitles() || checkCaptions());
}

/**
 * Request an authenticated cross-track manifest via MAIN-world inject.js CustomEvent bridge.
 *
 * @param {Object} session - Active episode session.
 * @param {number} requestGeneration - Captured playback request generation from inject.js.
 * @param {string} targetGuid - Target audio version GUID.
 * @returns {Promise<Object|null>} Cross-track manifest data or null.
 */
function requestCrossTrackViaBridge(session, requestGeneration, targetGuid) {
    if (!isCurrentSession(session)) return Promise.resolve(null);
    return new Promise((resolve, reject) => {
        const requestId = `ct-${session.id}-${++crossTrackRequestCounter}`;
        let settled = false;
        let timer = null;

        const finish = (error, data) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            window.removeEventListener('CR_CROSS_TRACK_RESPONSE', onResponse);
            session.cleanup.delete(onCancel);
            if (error) reject(error);
            else resolve(data);
        };

        const onCancel = () => finish(null, null);

        const onResponse = (event) => {
            if (!event || !event.detail) return;
            let payload;
            try { payload = typeof event.detail === 'string' ? JSON.parse(event.detail) : event.detail; } catch (_) { return; }
            if (!payload || payload.requestId !== requestId) return;
            if (!payload.ok) finish(new Error(payload.error || 'Cross-track request failed'));
            else finish(null, payload.data || null);
        };

        window.addEventListener('CR_CROSS_TRACK_RESPONSE', onResponse);
        session.cleanup.add(onCancel);
        timer = setTimeout(() => finish(new Error('Cross-track request timed out')), FETCH_TIMEOUT_MS);

        try {
            const EventCtor = typeof CustomEvent === 'function' ? CustomEvent : null;
            if (!EventCtor || typeof window.dispatchEvent !== 'function') {
                finish(new Error('Cross-track bridge unavailable'));
                return;
            }
            window.dispatchEvent(new EventCtor('CR_CROSS_TRACK_REQUEST', {
                detail: JSON.stringify({ requestId, requestGeneration, targetGuid })
            }));
        } catch (error) {
            finish(error);
        }
    });
}

/**
 * Fetch a cross-track manifest directly (legacy/test fallback) and always release temporary tokens.
 *
 * @param {string} fetchUrl - Cross-track playback manifest URL.
 * @param {Object} options - Request options containing optional headers.
 * @param {string} [originalToken] - Active playback token that must not be deleted.
 * @returns {Promise<Object|null>} Parsed manifest JSON or null.
 */
async function fetchCrossTrackManifestDirect(fetchUrl, options, originalToken) {
    const safeHeaders = new Headers(options.headers || {});
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    let result = null;
    try {
        const response = await fetch(fetchUrl, { headers: safeHeaders, signal: controller.signal });
        if (!response.ok) throw new Error(`HTTP ${response.status}`);
        result = await response.json();
        return result;
    } finally {
        clearTimeout(timer);
        // Release the allocated playback slot even if the episode session was cancelled mid-flight.
        if (result?.assetId && result.token && result.token !== originalToken) {
            const deleteController = new AbortController();
            const deleteTimer = setTimeout(() => deleteController.abort(), FETCH_TIMEOUT_MS);
            const base = (typeof location !== 'undefined' && location.href) ? location.href : 'https://www.crunchyroll.com/';
            const origin = new URL(fetchUrl, base).origin;
            const deleteUrl = `${origin}/playback/v1/token/${encodeURIComponent(result.assetId)}/${encodeURIComponent(result.token)}`;
            fetch(deleteUrl, { method: 'DELETE', headers: safeHeaders, signal: deleteController.signal })
                .catch(() => {})
                .finally(() => clearTimeout(deleteTimer));
        }
    }
}

/**
 * Initialize dual subtitles for a captured playback manifest, merging official and AI fallback cues.
 *
 * @param {Object} detail - Captured manifest event payload.
 * @param {Object} settings - Normalized extension settings.
 * @param {Object} [session=activeEpisodeSession] - Episode session owning async work.
 * @returns {Promise<void>}
 */
async function initDualSubs(detail, settings, session = activeEpisodeSession) {
    if (!isCurrentSession(session)) return;
    const { secondLang: targetLang, transMode } = settings;
    const { url, options = {}, data } = detail;
    session.manifestState = 'loading';
    let hasWaitedForCrossTrack = false;
    let crossTrackFailed = false;
    const manifests = new Map();
    const downloads = new Map();

    const findCrossTrack = async (lang, preferCaptions = false, targetAudioLocale = null, excludeTrack = null) => {
        if (!isCurrentSession(session)) return null;
        const versions = data.versions || [];
        const targetVersion = (targetAudioLocale === 'original' ? versions.find(v => v.original === true)
            : versions.find(v => v.audio_locale === targetAudioLocale))
            || versions.find(v => v.original === true) || versions.find(v => v.audio_locale === 'ja-JP');
        if (!targetVersion || !targetVersion.guid || !url) return null;
        const currentGuidMatch = url.match(PLAYBACK_GUID_PATTERN);
        if (!currentGuidMatch) return null;
        const allowTargetSource = transMode === 'force_ai';
        if (currentGuidMatch[2] === targetVersion.guid) {
            return lang
                ? findTrackInManifest(data, lang, preferCaptions)
                : findSourceTrack(data, targetLang, allowTargetSource, excludeTrack);
        }
        if (!hasWaitedForCrossTrack) {
            hasWaitedForCrossTrack = true;
            await new Promise(r => setTimeout(r, CROSS_TRACK_DELAY_MS));
        }
        if (!isCurrentSession(session)) return null;

        const cacheKey = `${targetVersion.guid}`;
        try {
            if (!manifests.has(cacheKey)) {
                if (detail.requestGeneration != null && typeof CustomEvent === 'function' && typeof window.dispatchEvent === 'function') {
                    manifests.set(cacheKey, requestCrossTrackViaBridge(session, detail.requestGeneration, targetVersion.guid));
                } else {
                    if (!isTrustedCrunchyrollUrl(url)) return null;
                    const newUrl = url.replace(PLAYBACK_GUID_PATTERN, (match, prefix) => {
                        const leading = match.startsWith('/playback/') ? '/playback/' : '/';
                        return `${leading}${prefix}/${encodeURIComponent(targetVersion.guid)}`;
                    });
                    const fetchUrl = newUrl.includes('?') ? `${newUrl}&cr_cross_track=1` : `${newUrl}?cr_cross_track=1`;
                    manifests.set(cacheKey, fetchCrossTrackManifestDirect(fetchUrl, options, data.token));
                }
            }
            const originalData = await manifests.get(cacheKey);
            if (!originalData || !isCurrentSession(session)) return null;
            return lang
                ? findTrackInManifest(originalData, lang, preferCaptions)
                : findSourceTrack(originalData, targetLang, allowTargetSource, excludeTrack);
        } catch (_) {
            crossTrackFailed = true;
            return null;
        }
    };

    const readTrack = async track => {
        if (!track || !track.url) return [];
        if (!isTrustedSubtitleUrl(track.url)) {
            throw new Error(`Blocked untrusted subtitle URL: ${track.url}`);
        }
        if (!downloads.has(track.url)) downloads.set(track.url, (async () => {
            const text = await fetchSessionResource(session, track.url, {}, 'text');
            if (text == null) return [];
            const fmt = String(track.format || '').toLowerCase();
            if (fmt === 'vtt' || fmt === 'webvtt' || fmt === 'srt') return parseVTT(text);
            if (!fmt && /^\uFEFF?\s*(?:WEBVTT\b|\d+\r?\n\d{1,2}:\d{2}:\d{2}[.,]\d+)/i.test(text)) {
                return parseVTT(text);
            }
            return parseASS(text);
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
            renderSubtitlesOnVideo(
                official.map((sub, cueId) => ({ ...sub, cueId, needsTranslation: false })),
                false,
                settings,
                session
            );
        }
        let source = [], sourceLoadFailed = false;
        if (transMode !== 'native') {
            const allowTargetSource = transMode === 'force_ai';
            let sourceTrack = findSourceTrack(data, targetLang, allowTargetSource, targetTrack);
            if (!sourceTrack) sourceTrack = await findCrossTrack('en-US', true, 'en-US', targetTrack);
            if (!sourceTrack) sourceTrack = await findCrossTrack(null, true, 'original', targetTrack);
            try { source = await readTrack(sourceTrack); }
            catch (error) { sourceLoadFailed = true; if (!official.length) throw error; }
        }
        if (!isCurrentSession(session)) return;
        const officialIndex = createSubtitleIndex(official);
        const missing = source.filter(sub => !officialIndex.isCovered(sub.start, sub.end))
            .map(sub => ({ ...sub, needsTranslation: true }));
        const parsedSubs = [...official.map(sub => ({ ...sub, needsTranslation: false })), ...missing]
            .map((sub, cueId) => ({ ...sub, cueId }));
        if (!parsedSubs.length) {
            session.manifestState = 'failed';
            showToast(safeGetMessage(
                transMode === 'native' ? 'toast_no_official_subs' : 'toast_parse_failed',
                transMode === 'native' ? 'No official subtitles found.' : 'No subtitle source is available for translation.'
            ));
            return;
        }
        session.cacheContext = await createTranslationCacheContext(detail, parsedSubs);
        if (!isCurrentSession(session)) return;
        session.manifestState = sourceLoadFailed || crossTrackFailed ? 'failed' : 'ready';
        if (!official.length || missing.length) {
            renderSubtitlesOnVideo(parsedSubs, missing.length > 0, settings, session, { preserveTools: official.length > 0 });
        }
        showToast(safeGetMessage('toast_loaded', 'Subtitles ready.'), false);
    } catch (error) {
        if (isCurrentSession(session)) {
            session.manifestState = 'failed';
            console.warn('[CR Bilingual Subtitles] Subtitle download failed:', error?.message || error, {
                trackUrl: session.trackUrl || ''
            });
            showToast(safeGetMessage('toast_download_failed', 'Subtitle file download failed.'));
        }
    }
}

/**
 * Hash stable episode/cue identity without expiring URLs.
 *
 * @param {Object} detail - Captured playback manifest and route.
 * @param {Array<Object>} cues - Complete merged track with numeric cue IDs.
 * @returns {Promise<string>} Opaque identity, or empty string when hashing is unavailable.
 */
async function createTranslationCacheContext(detail, cues) {
    if (!globalThis.crypto?.subtle || typeof TextEncoder === 'undefined') return '';
    const path = detail.pagePathname || location.pathname;
    const episode = detail.episodeId || extractEpisodeId(path) || detail.mediaId
        || detail.url?.match(PLAYBACK_GUID_PATTERN)?.[2] || path;
    const identity = JSON.stringify({
        version: 1,
        episode,
        cues: cues.map(sub => [sub.cueId, sub.start, sub.end, sub.text, sub.needsTranslation !== false])
    });
    try {
        const digest = await globalThis.crypto.subtle.digest('SHA-256', new TextEncoder().encode(identity));
        return `track-v1:${Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('')}`;
    } catch (_) {
        return '';
    }
}

/**
 * Prefer English captions, then any available non-excluded source track.
 *
 * @param {Object} data - Playback manifest payload.
 * @param {string} targetLang - Configured target language.
 * @param {boolean} [allowTarget=true] - Whether target language may be used as source.
 * @param {{url?: string, lang?: string}|null} [excludeTrack=null] - Already-selected official track to exclude.
 * @returns {{url: string, format: string, lang: string}|null} Selected source track or null.
 */
function findSourceTrack(data, targetLang, allowTarget = true, excludeTrack = null) {
    if (!data) return null;
    const isExcluded = (track, langKey) => {
        if (!track || !track.url) return true;
        if (excludeTrack?.url && track.url === excludeTrack.url) return true;
        if (!allowTarget) {
            if (areLanguagesCompatible(targetLang, langKey || track.lang)) return true;
            if (excludeTrack?.lang && areLanguagesCompatible(excludeTrack.lang, langKey || track.lang)) return true;
        }
        return false;
    };

    const english = findTrackInManifest(data, 'en-US', true);
    if (english && !isExcluded(english, english.lang)) return english;

    const languages = [...new Set([...Object.keys(data.captions || {}), ...Object.keys(data.subtitles || {})])];
    languages.sort((a, b) => Number(areLanguagesCompatible(targetLang, a)) - Number(areLanguagesCompatible(targetLang, b)));
    for (const lang of languages) {
        const track = findTrackInManifest(data, lang, true);
        if (track && !isExcluded(track, lang)) return track;
    }
    return null;
}

/**
 * Fetch a session-scoped resource with abort and body timeout protection.
 *
 * @param {Object} session - Active episode session.
 * @param {string} url - Resource URL.
 * @param {Object} options - Fetch init options.
 * @param {string} format - Response body parser method ('text' or 'json').
 * @returns {Promise<*|null>} Parsed response body or null if session ended.
 */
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

/**
 * Open a long-lived MV3 Port to background.js, stripping credentials and keeping the worker alive.
 *
 * @param {Array<Object>} lines - Subtitle cue payload objects.
 * @param {Object} settings - Normalized settings (apiKey stripped before transport).
 * @param {Object} callbacks - Port lifecycle callbacks ({ onPartial, onStatus, onDone }).
 * @param {Object} [requestOptions={}] - Extra options ({ cacheContext, bypassCache }).
 * @returns {{cancel: Function}} Handle to cancel the translation channel.
 */
function openTranslationChannel(lines, settings, callbacks, requestOptions = {}) {
    if (!ensureExtensionAvailable()) throw new Error('Extension context invalidated');
    const action = settings.streaming && settings.transEngine === 'custom_llm' ? 'translate_stream' : 'translate_batch';
    const port = chrome.runtime.connect({ name: action });
    const transportSettings = settings && typeof settings === 'object' ? { ...settings } : {};
    delete transportSettings.apiKey;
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
        port.postMessage({ action, lines, settings: transportSettings, ...requestOptions });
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

/**
 * Decode WebVTT/HTML named and numeric character entities safely into plain text.
 *
 * @param {string} value - Raw subtitle line with tags already removed.
 * @returns {string} Decoded plain text.
 */
function decodeSubtitleEntities(value) {
    const named = {
        amp: '&', lt: '<', gt: '>', nbsp: '\u00a0', lrm: '\u200e', rlm: '\u200f',
        apos: "'", quot: '"', ndash: '\u2013', mdash: '\u2014', hellip: '\u2026'
    };
    return value.replace(/&(?:(amp|lt|gt|nbsp|lrm|rlm|apos|quot|ndash|mdash|hellip)|#(\d+)|#x([0-9a-fA-F]+));/g,
        (match, key, dec, hex) => {
            if (key) return named[key];
            const codePoint = dec ? parseInt(dec, 10) : parseInt(hex, 16);
            if (!Number.isFinite(codePoint) || codePoint < 0 || codePoint > 0x10FFFF) return match;
            try { return String.fromCodePoint(codePoint); } catch (_) { return match; }
        });
}

/**
 * Parse WebVTT or SRT subtitle text into validated, finite-timestamp cues.
 *
 * @param {string} vttText - Raw WebVTT or SRT content.
 * @returns {Array<{cueId: number, start: number, end: number, text: string}>} Valid parsed cues.
 */
function parseVTT(vttText) {
    if (typeof vttText !== 'string' || !vttText) return [];
    const lines = vttText.replace(/^\uFEFF/, '').split(/\r?\n/);
    const result = [];
    let i = 0;
    let cueCounter = 0;

    const timeToSeconds = (timeStr) => {
        if (!timeStr) return NaN;
        const match = timeStr.trim().match(/^(?:(\d+):)?(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$/);
        if (!match) return NaN;
        const hours = match[1] ? parseInt(match[1], 10) : 0;
        const minutes = parseInt(match[2], 10);
        const seconds = parseFloat(match[3].replace(',', '.'));
        if (!Number.isFinite(hours) || !Number.isFinite(minutes) || !Number.isFinite(seconds)) return NaN;
        return hours * 3600 + minutes * 60 + seconds;
    };

    const skipBlock = () => {
        while (i < lines.length && lines[i].trim() !== '') i++;
    };

    while (i < lines.length) {
        const line = lines[i].trim();
        if (!line) { i++; continue; }
        if (/^(?:WEBVTT(?:[\s\t].*)?|NOTE(?:[\s\t:].*)?|STYLE\b.*|REGION\b.*)$/i.test(line)) {
            skipBlock();
            continue;
        }
        if (line.includes('-->')) {
            const times = line.split('-->');
            const startToken = (times[0] || '').trim().split(/\s+/)[0];
            const endToken = (times[1] || '').trim().split(/\s+/)[0];
            const start = timeToSeconds(startToken);
            const end = timeToSeconds(endToken);
            i++;
            let text = '';
            while (i < lines.length && lines[i].trim() !== '') {
                const stripped = lines[i]
                    .replace(/<rt\b[^>]*>[\s\S]*?<\/rt>/gi, '')
                    .replace(/<rp\b[^>]*>[\s\S]*?<\/rp>/gi, '')
                    .replace(/<[^>]+>/g, '');
                const cleanLine = decodeSubtitleEntities(stripped).trim();
                if (cleanLine) text += (text ? '\n' : '') + cleanLine;
                i++;
            }
            if (text && Number.isFinite(start) && Number.isFinite(end) && start >= 0 && end > start) {
                result.push({ cueId: cueCounter++, start, end, text });
            }
        } else {
            i++;
        }
    }
    return result;
}

/**
 * Parse ASS/SSA subtitle text with dynamic `[Events]` `Format:` mapping, drawing-mode resets,
 * and deduplication/merging of multi-layer and frame-tracked sign events.
 *
 * @param {string} assText - Raw ASS/SSA content.
 * @returns {Array<{cueId: number, start: number, end: number, text: string}>} Cleaned, merged cues.
 */
function parseASS(assText) {
    if (typeof assText !== 'string' || !assText) return [];
    const lines = assText.replace(/^\uFEFF/, '').split(/\r?\n/);
    const rawCues = [];

    let inEvents = false;
    let startIdx = 1;
    let endIdx = 2;
    let textIdx = 9;
    let minFields = 10;

    const timeToSeconds = (timeStr) => {
        if (!timeStr) return NaN;
        const match = timeStr.trim().match(/^(\d+):(\d{1,2}):(\d{1,2}(?:[.,]\d+)?)$/);
        if (!match) return NaN;
        return parseInt(match[1], 10) * 3600 + parseInt(match[2], 10) * 60 + parseFloat(match[3].replace(',', '.'));
    };

    const ESC_OPEN = '\uE000';
    const ESC_CLOSE = '\uE001';

    for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        if (line.startsWith('[') && line.endsWith(']')) {
            inEvents = line.toLowerCase() === '[events]';
            continue;
        }
        if (inEvents && /^Format\s*:/i.test(line)) {
            const fields = line.replace(/^Format\s*:/i, '').split(',').map(field => field.trim().toLowerCase());
            const s = fields.indexOf('start');
            const e = fields.indexOf('end');
            const t = fields.indexOf('text');
            if (s !== -1 && e !== -1 && t !== -1) {
                startIdx = s;
                endIdx = e;
                textIdx = t;
                minFields = fields.length;
            }
            continue;
        }
        if (!/^Dialogue\s*:/i.test(line)) continue;
        const body = line.replace(/^Dialogue\s*:/i, '');
        const parts = body.split(',');
        if (parts.length < minFields) continue;

        const start = timeToSeconds(parts[startIdx]);
        const end = timeToSeconds(parts[endIdx]);
        if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end <= start) continue;

        const rawText = textIdx === minFields - 1 ? parts.slice(textIdx).join(',') : (parts[textIdx] || '');
        const protectedText = rawText.replace(/\\\{/g, ESC_OPEN).replace(/\\\}/g, ESC_CLOSE);
        let drawing = false;
        const fragments = protectedText.split(/(\{[^}]*\})/g);
        const cleanText = fragments.map(fragment => {
            if (fragment.startsWith('{') && fragment.endsWith('}')) {
                for (const match of fragment.matchAll(/\\(?:(r)(?=[^\\}]*)|p(\d*)(?![a-zA-Z]))/g)) {
                    if (match[1] === 'r') drawing = false;
                    else drawing = match[2] !== '' && Number(match[2]) > 0;
                }
                return '';
            }
            return drawing ? '' : fragment;
        }).join('')
            .replaceAll(ESC_OPEN, '{')
            .replaceAll(ESC_CLOSE, '}')
            .replace(/\\[Nn]/g, '\n')
            .replace(/\\h/g, '\u00a0')
            .trim();

        if (cleanText) rawCues.push({ start, end, text: cleanText });
    }

    // Sort and coalesce overlapping multi-layer signs and contiguous frame-tracked sign events.
    rawCues.sort((a, b) => a.start - b.start || a.end - b.end);
    const merged = [];
    const activeByText = new Map();
    for (const cue of rawCues) {
        const norm = normalizeCueText(cue.text);
        if (!norm) continue;
        const prev = activeByText.get(norm);
        if (prev && cue.start <= prev.end + ASS_MERGE_GAP_SECONDS) {
            prev.end = Math.max(prev.end, cue.end);
            continue;
        }
        const entry = { cueId: merged.length, start: cue.start, end: cue.end, text: cue.text };
        merged.push(entry);
        activeByText.set(norm, entry);
    }
    return merged;
}

/**
 * Build a start-time sorted index with prefix maximum ends for O(log N) lookups and coverage math.
 *
 * @param {Array<Object>} cues - Subtitle cues.
 * @returns {Object} Indexed timeline helper ({ cues, firstEndingAfter, active, overlaps, overlapDuration, isCovered }).
 */
function createSubtitleIndex(cues) {
    const valid = (Array.isArray(cues) ? cues : []).filter(
        cue => cue && Number.isFinite(cue.start) && Number.isFinite(cue.end) && cue.end > cue.start
    );
    const sorted = [...valid].sort((a, b) => a.start - b.start || a.end - b.end);
    const maximumEnds = [];
    sorted.forEach((cue, index) => {
        maximumEnds[index] = Math.max(cue.end, maximumEnds[index - 1] ?? -Infinity);
    });
    const firstEndingAfter = time => {
        if (!Number.isFinite(time)) return sorted.length;
        let lo = 0, hi = sorted.length;
        while (lo < hi) {
            const middle = (lo + hi) >>> 1;
            if (maximumEnds[middle] <= time) lo = middle + 1;
            else hi = middle;
        }
        return lo;
    };
    const active = time => {
        if (!Number.isFinite(time)) return [];
        const result = [];
        for (let i = firstEndingAfter(time); i < sorted.length && sorted[i].start <= time; i++) {
            if (sorted[i].end > time) result.push(sorted[i]);
        }
        return result;
    };
    const overlaps = (start, end) => {
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return false;
        const i = firstEndingAfter(start);
        return i < sorted.length && sorted[i].start < end;
    };
    const overlapDuration = (start, end) => {
        if (!Number.isFinite(start) || !Number.isFinite(end) || end <= start) return 0;
        let covered = 0;
        let cursor = start;
        for (let i = firstEndingAfter(start); i < sorted.length && sorted[i].start < end; i++) {
            const cue = sorted[i];
            if (cue.end <= cursor) continue;
            const segStart = Math.max(cursor, cue.start);
            const segEnd = Math.min(end, cue.end);
            if (segEnd > segStart) {
                covered += segEnd - segStart;
                cursor = segEnd;
                if (cursor >= end) break;
            }
        }
        return covered;
    };
    const isCovered = (start, end) => {
        const duration = end - start;
        if (!Number.isFinite(duration) || duration <= 0) return false;
        const covered = overlapDuration(start, end);
        const minThreshold = Math.min(FALLBACK_OVERLAP_MIN_SECONDS, duration * FALLBACK_OVERLAP_RATIO);
        return covered >= minThreshold && (covered / duration) >= FALLBACK_OVERLAP_RATIO;
    };
    return { cues: sorted, firstEndingAfter, active, overlaps, overlapDuration, isCovered };
}

/**
 * Wait for the player without allowing an old episode to mount later.
 *
 * @param {Array<Object>} parsedSubs - Parsed subtitle cues.
 * @param {boolean} useAI - Whether AI translation is required for any cue.
 * @param {Object} settings - Active settings object.
 * @param {Object} [session=activeEpisodeSession] - Episode session.
 * @param {Object} [options={}] - Mount options ({ preserveTools }).
 * @returns {void}
 */
function renderSubtitlesOnVideo(parsedSubs, useAI, settings, session = activeEpisodeSession, options = {}) {
    session.cancelPendingMount?.();
    let intervalId;
    const cancel = () => {
        clearInterval(intervalId);
        session.cleanup.delete(cancel);
        if (session.cancelPendingMount === cancel) session.cancelPendingMount = null;
    };
    const mount = () => {
        if (!isCurrentSession(session)) { cancel(); return; }
        const video = selectPrimaryVideo();
        const player = findPlayerContainer(video);
        if (!video || !player) return;
        cancel();
        session.cleanup.delete(cancel);
        setupContainerAndListen(video, player, parsedSubs, useAI, settings, session, options);
    };
    intervalId = setInterval(mount, 500);
    session.cancelPendingMount = cancel;
    session.cleanup.add(cancel);
    mount();
}

/**
 * Extract display text from supported provider response shapes.
 *
 * @param {*} value - Provider output item.
 * @param {string|null} [fallback=''] - Value returned when shape is unsupported.
 * @returns {string|null} Extracted subtitle text or fallback.
 */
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

/**
 * Bind one episode session to the live video with indexed timing, fullscreen reparenting,
 * and a bounded translation scheduler.
 *
 * @param {HTMLVideoElement} video - Bound video element.
 * @param {HTMLElement} playerContainer - Resolved player container.
 * @param {Array<Object>} parsedSubs - Merged subtitle cue array.
 * @param {boolean} useAI - Whether AI translation is active.
 * @param {Object} inputSettings - Settings snapshot.
 * @param {Object} [session=activeEpisodeSession] - Episode session.
 * @param {Object} [options={}] - Setup options ({ preserveTools }).
 * @returns {void}
 */
function setupContainerAndListen(video, playerContainer, parsedSubs, useAI, inputSettings, session = activeEpisodeSession, options = {}) {
    if (!isCurrentSession(session)) return;
    session.disposeRenderer?.(Boolean(options.preserveTools));
    session.hasRenderer = true;
    const settings = CRSettings.normalize(inputSettings);
    const timeline = createSubtitleIndex(parsedSubs);
    let boundVideo = video;
    let currentHost = resolveSubtitleHost(playerContainer);

    let subContainer = document.getElementById('my-cr-dual-sub-container');
    if (!subContainer) {
        subContainer = document.createElement('div');
        subContainer.id = 'my-cr-dual-sub-container';
    }
    currentHost.appendChild(subContainer);

    let textElement = document.getElementById('my-cr-dual-sub-text');
    if (!textElement) {
        textElement = document.createElement('div');
        textElement.id = 'my-cr-dual-sub-text';
        subContainer.appendChild(textElement);
    }
    textElement.dir = 'auto';
    if (typeof textElement.setAttribute === 'function') textElement.setAttribute('dir', 'auto');

    CRSubtitleUI.setup(playerContainer, settings, useAI);

    const streamingCache = Object.create(null);
    const translatedByText = new Map();
    const inFlight = new Set();
    const jobs = new Set();
    const failures = new Map();
    const MAX_ATTEMPTS = MAX_RETRY_ATTEMPTS;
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
    const urgentLeadSeconds = () => Math.min(20, Math.max(5, (settings.preloadSeconds || 60) / 3));
    const relevant = (sub, time, end) => sub.end > time && sub.start <= end;
    const bypassCacheKeys = new Set();
    const totalCues = timeline.cues.reduce((count, sub) => count + Number(needsTranslation(sub)), 0);
    let completedCues = timeline.cues.reduce((count, sub) => count + Number(needsTranslation(sub) && isCached(cueKey(sub))), 0);
    let cacheHits = 0, lastError = '', nextRetryAt = 0;
    let historyRevision = 0, cachedHistoryRevision = -1, historyCache = [];
    let lastToolsSnapshot = '';

    const message = (key, fallback) => safeGetMessage(key, fallback);

    /**
     * Format provider/connection errors into bounded text with credentials redacted.
     *
     * @param {*} error - Raw error text or object.
     * @returns {string} Redacted diagnostic string.
     */
    function safeError(error) {
        let text = String(error || message('toast_api_error', 'Translation failed.'));
        if (settings.apiKey) text = text.split(settings.apiKey).join('[redacted]');
        return text.replace(/https?:\/\/[^\s<>"']+/gi, '[service]')
            .replace(/\bBearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
            .replace(/\b(api[_-]?key|access[_-]?token|authorization)\s*[:=]\s*[^\s,;]+/gi, '$1=[redacted]')
            .slice(0, 300);
    }

    /**
     * Format toast_api_error cleanly with sanitized detail appended.
     *
     * @param {string} detail - Redacted error description.
     * @returns {string} User-facing toast string.
     */
    function formatApiErrorToast(detail) {
        const prefix = message('toast_api_error', 'Translation API error: ');
        if (!detail || detail === prefix || detail.startsWith(prefix)) return detail || prefix.trim();
        return /[:：]\s*$/.test(prefix) ? `${prefix}${detail}` : `${prefix}: ${detail}`;
    }

    /**
     * Evict failed cues that have already scrolled past the playback window so stale errors clear.
     *
     * @returns {void}
     */
    function pruneExpiredFailures() {
        const cutoff = playbackTime() - FAILURE_EXPIRY_GRACE_SECONDS;
        let removed = false;
        failures.forEach((failure, key) => {
            if (failure.sub && failure.sub.end < cutoff && !inFlight.has(key)) {
                failures.delete(key);
                removed = true;
            }
        });
        if (removed && !failures.size && !fatalError) {
            lastError = '';
        }
    }

    /**
     * Reuse an in-episode completed translation when an identical source line appears later.
     *
     * @param {Object} sub - Subtitle cue object.
     * @returns {boolean} True if satisfied immediately from in-episode text map.
     */
    function reuseEpisodeTranslation(sub) {
        const key = cueKey(sub);
        if (!needsTranslation(sub) || isCached(key) || bypassCacheKeys.has(key)) return false;
        const norm = normalizeCueText(sub.text);
        if (!norm || !translatedByText.has(norm)) return false;
        translationCache[key] = translatedByText.get(norm);
        completedCues++;
        failures.delete(key);
        historyRevision++;
        return true;
    }

    /**
     * Lazily build source/translation history for the current session.
     *
     * @returns {Array<Object>} Chronological subtitle history entries.
     */
    function getHistory() {
        if (!isCurrentSession(session)) return [];
        if (cachedHistoryRevision !== historyRevision) {
            historyCache = timeline.cues.map(sub => ({
                id: cueKey(sub),
                start: sub.start,
                end: sub.end,
                source: sub.text,
                translation: needsTranslation(sub) && isCached(cueKey(sub))
                    ? subtitleText(translationCache[cueKey(sub)]) : '',
                isAI: needsTranslation(sub)
            }));
            cachedHistoryRevision = historyRevision;
        }
        return historyCache;
    }

    /**
     * Report current translation work counts and phase without scanning the whole track.
     *
     * @returns {Object} Tools panel status payload.
     */
    function getStatus() {
        if (!isCurrentSession(session)) {
            return { phase: 'idle', queued: 0, active: 0, completed: 0, total: 0, cacheHits: 0, canRetry: false };
        }
        const activeJobs = [...jobs];
        const phases = ['translating', 'retrying', 'rate_limited', 'queued', 'cache'];
        let phase = fatalError ? 'error' : phases.find(value => activeJobs.some(job => job.status.phase === value));
        const exhausted = currentActiveSubs.some(sub => (failures.get(cueKey(sub))?.attempts || 0) >= MAX_ATTEMPTS);
        if (!phase) {
            phase = retryTimer ? 'retrying' : exhausted ? 'error'
                : totalCues > 0 && completedCues === totalCues ? 'complete'
                : boundVideo.paused ? 'paused' : queued.size ? 'queued' : 'idle';
        }
        const waits = [nextRetryAt, ...activeJobs.map(job => job.status.retryAt || 0)].filter(at => at > Date.now());
        const retryAt = waits.length ? Math.min(...waits) : 0;
        const canRetry = currentActiveSubs.some(needsTranslation) && !activeJobs.some(job => job.bypassCache
            && job.cues.some(sub => currentActiveSubs.some(active => cueKey(active) === cueKey(sub))));
        const waitingJobs = activeJobs.filter(job => ['queued', 'rate_limited', 'retrying'].includes(job.status.phase));
        return {
            phase,
            queued: queued.size + waitingJobs.reduce((count, job) => count + job.cues.length, 0),
            active: activeJobs.reduce((count, job) => count + (waitingJobs.includes(job) ? 0 : job.cues.length), 0),
            completed: completedCues,
            total: totalCues,
            cacheHits,
            canRetry,
            ...(retryAt > Date.now() ? { retryAfterMs: retryAt - Date.now() } : {}),
            ...(lastError ? { error: lastError } : {})
        };
    }

    /**
     * Notify open tools only when status, active cues, or history actually changed.
     *
     * @returns {void}
     */
    function refreshTools() {
        if (typeof CRSubtitleTools === 'undefined' || !isCurrentSession(session)) return;
        const status = getStatus();
        const snapshot = JSON.stringify([status.phase, status.queued, status.active, status.completed, status.cacheHits,
            status.error, status.canRetry, Math.ceil((status.retryAfterMs || 0) / 1000), historyRevision, currentActiveSubs.map(cueKey)]);
        if (snapshot === lastToolsSnapshot) return;
        lastToolsSnapshot = snapshot;
        CRSubtitleTools.refresh();
    }

    /**
     * Bypass cached results for active AI cues without resetting other completed translations.
     *
     * @returns {Promise<{success: boolean, error?: string}>} Action status.
     */
    async function retryCurrent() {
        if (!ensureExtensionAvailable() || !isCurrentSession(session)) return { success: false, error: 'Playback session ended.' };
        const active = timeline.active(playbackTime()).filter(needsTranslation);
        if (!active.length) return { success: false, error: message('tools_no_ai_cue', 'No AI subtitle is active at this time.') };
        const keys = new Set(active.map(cueKey));
        if ([...jobs].some(job => job.bypassCache && job.cues.some(sub => keys.has(cueKey(sub))))) {
            return { success: false, error: message('tools_retry_in_progress', 'These subtitles are already being translated again.') };
        }
        [...jobs].forEach(job => { if (job.cues.some(sub => keys.has(cueKey(sub)))) job.cancel(); });
        active.forEach(sub => {
            const norm = normalizeCueText(sub.text);
            if (norm) translatedByText.delete(norm);
        });
        keys.forEach(key => {
            if (isCached(key)) { delete translationCache[key]; completedCues--; }
            delete streamingCache[key]; failures.delete(key); bypassCacheKeys.add(key);
        });
        fatalError = false; lastError = ''; historyRevision++;
        currentActiveSubs = timeline.active(playbackTime());
        cancelIrrelevant(); updateQueue(true); renderActive(); scheduleRetries(); pump(); refreshTools();
        return { success: true };
    }

    /**
     * Seek to a raw subtitle timestamp with configured subtitle delay applied.
     *
     * @param {number} seconds - Raw subtitle cue start time in seconds.
     * @returns {void}
     */
    function seekHistory(seconds) {
        if (!isCurrentSession(session) || !Number.isFinite(Number(seconds))) return;
        const maximum = Number.isFinite(boundVideo.duration) ? boundVideo.duration : Infinity;
        boundVideo.currentTime = Math.min(maximum, Math.max(0, Number(seconds) + settings.subDelay));
        onTimeUpdate(true); scheduleRetries();
    }

    /**
     * Clear persistent storage cache while keeping current playback translations.
     *
     * @returns {Promise<{success: boolean, error?: string}>} Clear result.
     */
    function clearPersistentCache() {
        if (!ensureExtensionAvailable() || !isCurrentSession(session)) {
            return Promise.resolve({ success: false, error: 'Playback session ended.' });
        }
        return clearPersistentCacheMessage(safeError);
    }

    function renderActive() {
        if (!isCurrentSession(session)) return;
        const seen = new Set();
        const lines = [];
        for (const sub of currentActiveSubs) {
            let display;
            if (!needsTranslation(sub)) {
                display = sub.text;
            } else {
                const key = cueKey(sub);
                if (isCached(key)) display = subtitleText(translationCache[key], sub.text);
                else if (streamingCache[key] != null) display = `${subtitleText(streamingCache[key])}▌`;
                else display = fatalError || failures.has(key) ? sub.text : '…';
            }
            const normalizedDisplay = normalizeCueText(display);
            if (!display) continue;
            if (normalizedDisplay && seen.has(normalizedDisplay)) continue;
            if (normalizedDisplay) seen.add(normalizedDisplay);
            lines.push(display);
        }
        const text = lines.join('\n');
        if (textElement.textContent !== text) textElement.textContent = text;
        textElement.style.setProperty('display', text ? 'inline-block' : 'none', 'important');
        refreshTools();
    }

    function enqueue(sub, priority = false) {
        const key = cueKey(sub);
        if (!needsTranslation(sub) || isCached(key) || inFlight.has(key) || queued.has(key)) return;
        if (reuseEpisodeTranslation(sub)) return;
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
        pruneExpiredFailures();
        const time = playbackTime(), end = horizon(time);
        let next = Infinity;
        failures.forEach((failure, key) => {
            if (failure.attempts < MAX_ATTEMPTS && !inFlight.has(key) && !queued.has(key) && relevant(failure.sub, time, end)) {
                next = Math.min(next, failure.retryAt);
            }
        });
        if (!Number.isFinite(next)) {
            refreshTools();
            return;
        }
        nextRetryAt = next;
        retryTimer = setTimeout(() => {
            retryTimer = null;
            if (!isCurrentSession(session)) return;
            pruneExpiredFailures();
            const now = playbackTime(), until = horizon(now);
            const urgentCutoff = now + urgentLeadSeconds();
            failures.forEach(failure => {
                if (relevant(failure.sub, now, until)) {
                    enqueue(failure.sub, failure.sub.start <= urgentCutoff);
                }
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
        chunk.forEach(item => {
            inFlight.add(item.id);
            delete streamingCache[item.id];
        });
        session.cleanup.add(job.cancel);
        const onDone = (data, success, error, metadata = {}) => {
            if (job.cancelled || job.finished) return;
            job.finished = true;
            release();
            if (!ensureExtensionAvailable() || !isCurrentSession(session)) return;
            let failed = false;
            let exhaustedAny = false;
            chunk.forEach((item, index) => {
                const translated = success && Array.isArray(data) ? subtitleText(data[index], null) : null;
                if (typeof translated === 'string' && translated.trim()) {
                    if (!isCached(item.id)) completedCues++;
                    translationCache[item.id] = translated;
                    const norm = normalizeCueText(item.text);
                    if (norm) translatedByText.set(norm, translated);
                    failures.delete(item.id); bypassCacheKeys.delete(item.id); historyRevision++;
                } else {
                    failed = true;
                    const attempts = (failures.get(item.id)?.attempts || 0) + 1;
                    if (attempts >= MAX_ATTEMPTS) exhaustedAny = true;
                    failures.set(item.id, {
                        sub: cues[index],
                        attempts,
                        retryAt: Date.now() + Math.max(Number(metadata.retryAfterMs) || 0, 1000 * 2 ** (attempts - 1))
                    });
                }
            });
            pruneExpiredFailures();
            if (failed) {
                fatalError = metadata.critical === true || metadata.retryable === false;
                let diagnostic = error;
                if (!diagnostic && Array.isArray(metadata.missingIds) && metadata.missingIds.length) {
                    const previewIds = metadata.missingIds.slice(0, 10).join(', ');
                    const suffix = metadata.missingIds.length > 10 ? ` (+${metadata.missingIds.length - 10})` : '';
                    diagnostic = `Missing translations for cue IDs: ${previewIds}${suffix}`;
                }
                lastError = safeError(diagnostic);
                if (fatalError || exhaustedAny) {
                    showToast(formatApiErrorToast(lastError), true);
                }
                if (fatalError) [...jobs].forEach(other => other.cancel());
            } else if (!failures.size) {
                lastError = '';
            }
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
                    if (status.phase === 'retrying') {
                        chunk.forEach(item => { delete streamingCache[item.id]; });
                        renderActive();
                    }
                    if (['queued', 'translating', 'rate_limited', 'retrying', 'cache'].includes(status.phase)) job.status.phase = status.phase;
                    job.status.retryAt = status.retryAfterMs > 0 ? Date.now() + status.retryAfterMs : 0;
                    const hits = Number.isFinite(status.cacheHits) ? Math.max(0, status.cacheHits) : 0;
                    cacheHits += Math.max(0, hits - job.cacheHits);
                    job.cacheHits = Math.max(job.cacheHits, hits);
                    refreshTools();
                },
                onDone
            }, { ...(session.cacheContext ? { cacheContext: session.cacheContext } : {}), bypassCache });
        } catch (error) {
            onDone(null, false, error.message, { retryable: true });
        }
    }

    /**
     * Decide whether a gathered chunk should be dispatched immediately or held to form a larger batch.
     *
     * @param {Array<Object>} chunk - Candidate cues gathered from the queue.
     * @param {boolean} bypassCache - Whether this chunk is a manual cache-bypass retranslation.
     * @param {number} time - Current adjusted playback timestamp in seconds.
     * @param {number} end - Current preload horizon timestamp in seconds.
     * @returns {boolean} True when the chunk is full, contains an urgent cue, paused, or at track end.
     */
    function shouldSendChunk(chunk, bypassCache, time, end) {
        if (chunk.length >= settings.batchSize || bypassCache || boundVideo.paused || end === Infinity) return true;
        if (scanCursor >= timeline.cues.length) return true;
        const urgentCutoff = time + urgentLeadSeconds();
        return chunk.some(item => item.start <= urgentCutoff);
    }

    function pump() {
        if (!useAI || fatalError || !isCurrentSession(session) || settings.secondLang === 'none') return;
        const time = playbackTime(), end = horizon(time);
        let reusedAny = false;
        while (jobs.size < settings.concurrency) {
            const startHead = queueHead;
            const chunk = [];
            let bypassCache = false;
            while (queueHead < queue.length && chunk.length < settings.batchSize) {
                const sub = queue[queueHead++], key = cueKey(sub);
                const failure = failures.get(key);
                if (isCached(key) || inFlight.has(key) || !relevant(sub, time, end)
                    || (failure && (failure.attempts >= MAX_ATTEMPTS || failure.retryAt > Date.now()))) {
                    queued.delete(key);
                    continue;
                }
                if (reuseEpisodeTranslation(sub)) {
                    queued.delete(key);
                    reusedAny = true;
                    continue;
                }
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
        if (reusedAny) renderActive();
        refreshTools();
    }

    function cancelIrrelevant() {
        const time = playbackTime(), end = horizon(time);
        [...jobs].forEach(job => {
            if (!job.cues.some(sub => relevant(sub, time, end))) job.cancel();
        });
        const active = timeline.active(time);
        if (active.some(sub => needsTranslation(sub) && !isCached(cueKey(sub)) && !inFlight.has(cueKey(sub)))) {
            const expendable = [...jobs].filter(job => !job.cues.some(sub => sub.start <= time && sub.end > time))
                .sort((a, b) => b.cues[0].start - a.cues[0].start);
            while (jobs.size >= settings.concurrency && expendable.length) expendable.shift().cancel();
        }
    }

    function onTimeUpdate(force = false) {
        if (!ensureExtensionAvailable() || !isCurrentSession(session) || settings.secondLang === 'none') return;
        pruneExpiredFailures();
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

    function syncSubtitleHost(targetPlayer) {
        const nextHost = resolveSubtitleHost(targetPlayer);
        if (!nextHost) return;
        currentHost = nextHost;
        if (subContainer.parentElement !== currentHost) {
            currentHost.appendChild(subContainer);
        }
        if (!textElement.isConnected) {
            subContainer.appendChild(textElement);
        }
    }

    const onFullscreenChange = () => {
        if (!isCurrentSession(session)) return;
        const currentPlayer = findPlayerContainer(selectPrimaryVideo()) || playerContainer;
        syncSubtitleHost(currentPlayer);
    };
    document.addEventListener('fullscreenchange', onFullscreenChange);
    document.addEventListener('webkitfullscreenchange', onFullscreenChange);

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

    session.previewDelay = (nextDelay) => {
        if (!isCurrentSession(session) || !Number.isFinite(Number(nextDelay))) return;
        settings.subDelay = Number(nextDelay);
        onTimeUpdate(true);
        scheduleRetries();
    };

    session.refresh = (updated, refreshOptions = {}) => {
        const policyKeys = [
            'streaming', 'rpmLimitEnabled', 'rpmValue', 'batchSize', 'concurrency',
            'preloadSeconds', 'preloadWholeEpisode', 'autoRepairEnabled', 'subDelay'
        ];
        const oldPolicy = JSON.stringify(policyKeys.map(key => settings[key]));
        const oldTransport = [
            settings.streaming, settings.rpmLimitEnabled, settings.rpmValue,
            settings.concurrency, settings.autoRepairEnabled
        ].join(':');
        if (updated) Object.assign(settings, CRSettings.normalize(updated));
        const newTransport = [
            settings.streaming, settings.rpmLimitEnabled, settings.rpmValue,
            settings.concurrency, settings.autoRepairEnabled
        ].join(':');
        if (oldTransport !== newTransport) [...jobs].forEach(job => job.cancel());
        CRSubtitleUI.apply(settings, useAI);
        const resetErrors = Boolean(refreshOptions.resetErrors);
        if (resetErrors) {
            fatalError = false;
            lastError = '';
            failures.clear();
        }
        if (!resetErrors && oldPolicy === JSON.stringify(policyKeys.map(key => settings[key]))) return;
        cancelIrrelevant();
        onTimeUpdate(true);
        scheduleRetries();
    };

    const toolsCallbacks = {
        getHistory,
        getStatus,
        onRetryCurrent: retryCurrent,
        onSeek: seekHistory,
        onClearCache: clearPersistentCache
    };
    if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.setup(playerContainer, toolsCallbacks);

    const heartbeatInterval = setInterval(() => {
        if (!isCurrentSession(session)) return;
        const currentVideo = selectPrimaryVideo();
        const currentPlayer = findPlayerContainer(currentVideo);
        const changed = currentVideo && currentPlayer && currentVideo !== boundVideo;
        if (changed) bindVideo(currentVideo);
        if (currentPlayer) {
            const expectedHost = resolveSubtitleHost(currentPlayer);
            if (subContainer.parentElement !== expectedHost || !textElement.isConnected || !document.getElementById('cr-inplayer-controls-wrapper')) {
                syncSubtitleHost(currentPlayer);
                CRSubtitleUI.setup(currentPlayer, settings, useAI);
            }
            if (typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.setup(currentPlayer, toolsCallbacks);
        }
        if (changed) onTimeUpdate(true);
    }, 1000);

    const dispose = (preserveTools = false) => {
        session.hasRenderer = false;
        clearInterval(heartbeatInterval);
        clearTimeout(retryTimer);
        document.removeEventListener('fullscreenchange', onFullscreenChange);
        document.removeEventListener('webkitfullscreenchange', onFullscreenChange);
        [...jobs].forEach(job => job.cancel());
        detachVideo();
        if (!preserveTools && typeof CRSubtitleTools !== 'undefined') CRSubtitleTools.remove();
        session.cleanup.delete(dispose);
        if (session.disposeRenderer === dispose) session.disposeRenderer = null;
        if (session.previewDelay) session.previewDelay = null;
    };
    session.disposeRenderer = dispose;
    session.cleanup.add(dispose);
    onTimeUpdate(true);
}

/**
 * Remove subtitle DOM together with its listeners, requests, tools, and style controls.
 *
 * @returns {void}
 */
function removeExistingSubtitles() {
    resetSubtitlePipeline();
    for (const id of ['my-cr-dual-sub-container', 'cr-dual-sub-toast']) {
        const node = document.getElementById(id);
        if (node) node.remove();
    }
}
