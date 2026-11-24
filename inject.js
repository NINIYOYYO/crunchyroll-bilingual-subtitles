// inject.js
// Network interceptor for Crunchyroll subtitle API
(function() {
    if (window.__CR_DUAL_SUBS_INJECTED__) return;
    window.__CR_DUAL_SUBS_INJECTED__ = true;

    console.log("[CR Bilingual Subtitles] Network interceptor loaded");

    const originalFetch = window.fetch;
    const MAX_PLAYBACK_CONTEXTS = 8;
    const CROSS_TRACK_TIMEOUT_MS = 15000;
    const TARGET_GUID_PATTERN = /^[A-Za-z0-9_-]{4,64}$/;
    const PLAYBACK_GUID_PATH_PATTERN = /\/playback\/(v\d+\/manifest|v\d+)\/[^/?]+/;

    let nextRequestGeneration = 0;
    let latestCommittedGeneration = 0;
    const playbackContexts = new Map();

    /**
     * Extract the stable episode identifier from a Crunchyroll watch pathname.
     *
     * @param {string} pathname - Current window pathname.
     * @returns {string} Extracted episode ID, or empty string when absent.
     */
    function extractEpisodeId(pathname) {
        const match = String(pathname || '').match(/\/watch\/([^/?#]+)/);
        return match ? match[1] : '';
    }

    /**
     * Determine whether the browser is still on the same watch context,
     * tolerating history.replaceState slug canonicalization for the same episode.
     *
     * @param {string} startPathname - Pathname captured when the request started.
     * @param {string} startEpisodeId - Episode ID captured when the request started.
     * @returns {boolean} True if still on the same episode or exact pathname.
     */
    function isSameWatchContext(startPathname, startEpisodeId) {
        const currentPathname = (window.location && window.location.pathname) || '';
        const currentEpisodeId = extractEpisodeId(currentPathname);
        if (startEpisodeId && currentEpisodeId) {
            return startEpisodeId === currentEpisodeId;
        }
        return currentPathname === startPathname;
    }

    /**
     * Determine whether a URL targets a Crunchyroll playback manifest endpoint.
     *
     * @param {string} reqUrl - Raw request URL.
     * @returns {boolean} True when the request should be intercepted.
     */
    function isPlaybackRequest(reqUrl) {
        if (!reqUrl) return false;
        const isInternal = /[?&]cr_cross_track=1(?:&|$)/.test(reqUrl);
        if (isInternal) return false;
        const isPlaybackPlay = /\/playback\/v\d+\/[^?#]+\/play(?:[?#]|$)/.test(reqUrl);
        const isPlaybackV2 = /\/playback\/v2\/manifest\/[^?#]+/.test(reqUrl);
        return isPlaybackPlay || isPlaybackV2;
    }

    /**
     * Extract the playback media ID from a playback URL.
     *
     * @param {string} reqUrl - Playback endpoint URL.
     * @returns {string} Extracted media ID, or empty string.
     */
    function extractMediaId(reqUrl) {
        const manifestMatch = reqUrl.match(/\/playback\/v\d+\/manifest\/([^/?#]+)/);
        if (manifestMatch) return manifestMatch[1];
        const playMatch = reqUrl.match(/\/playback\/v\d+\/([^/?#]+)/);
        return playMatch ? playMatch[1] : '';
    }

    /**
     * Resolve a possibly relative request URL against the current location.
     *
     * @param {string} reqUrl - Raw request URL.
     * @returns {string} Absolute URL string when resolvable, otherwise raw URL.
     */
    function resolveAbsoluteUrl(reqUrl) {
        try {
            const base = (window.location && window.location.href) || undefined;
            return new URL(reqUrl, base).href;
        } catch (_) {
            return reqUrl;
        }
    }

    /**
     * Validate that a URL uses HTTPS and targets crunchyroll.com or crunchyrollsvc.com.
     *
     * @param {string} rawUrl - Candidate absolute URL.
     * @returns {URL|null} Parsed trusted URL, or null if untrusted.
     */
    function parseTrustedCrunchyrollUrl(rawUrl) {
        if (typeof rawUrl !== 'string' || !rawUrl) return null;
        try {
            const parsed = new URL(rawUrl);
            if (parsed.protocol !== 'https:') return null;
            const host = parsed.hostname.toLowerCase();
            const trusted = host === 'crunchyroll.com'
                || host.endsWith('.crunchyroll.com')
                || host === 'crunchyrollsvc.com'
                || host.endsWith('.crunchyrollsvc.com');
            if (!trusted) return null;
            return parsed;
        } catch (_) {
            return null;
        }
    }

    /**
     * Store private playback auth context inside the MAIN-world closure only.
     *
     * @param {number} generation - Request generation key.
     * @param {Object} context - Private playback context { url, headers, credentials, token }.
     * @returns {void}
     */
    function rememberPlaybackContext(generation, context) {
        if (playbackContexts.has(generation)) {
            playbackContexts.delete(generation);
        }
        playbackContexts.set(generation, context);
        while (playbackContexts.size > MAX_PLAYBACK_CONTEXTS) {
            const oldestKey = playbackContexts.keys().next().value;
            playbackContexts.delete(oldestKey);
        }
    }

    /**
     * Commit a validated playback manifest, updating the monotonic commit watermark
     * and dispatching a header-free CR_SUBTITLE_DATA event.
     *
     * @param {Object} params - Intercepted playback manifest parameters.
     * @returns {void}
     */
    function commitPlaybackManifest({ reqUrl, pagePathname, pageEpisodeId, requestGeneration, headers, credentials, data }) {
        if (!isSameWatchContext(pagePathname, pageEpisodeId)) return;
        if (requestGeneration < latestCommittedGeneration) return;
        if (!data || typeof data !== 'object' || (!data.subtitles && !data.captions)) return;

        latestCommittedGeneration = requestGeneration;
        rememberPlaybackContext(requestGeneration, {
            url: resolveAbsoluteUrl(reqUrl),
            headers: { ...(headers || {}) },
            credentials: credentials || 'same-origin',
            token: typeof data.token === 'string' ? data.token : ''
        });

        const payload = JSON.stringify({
            url: reqUrl,
            pagePathname,
            episodeId: pageEpisodeId,
            requestGeneration,
            mediaId: extractMediaId(reqUrl),
            options: {},
            data
        });
        window.dispatchEvent(new CustomEvent("CR_SUBTITLE_DATA", { detail: payload }));
    }

    /**
     * Dispatch a CR_CROSS_TRACK_RESPONSE event back to the content script.
     *
     * @param {string} requestId - Correlation ID from the request.
     * @param {boolean} ok - Whether the cross-track request succeeded.
     * @param {Object|null} data - Sanitized manifest data without token.
     * @returns {void}
     */
    function dispatchCrossTrackResponse(requestId, ok, data) {
        window.dispatchEvent(new CustomEvent("CR_CROSS_TRACK_RESPONSE", {
            detail: JSON.stringify({ requestId, ok, data })
        }));
    }

    /**
     * Handle authenticated cross-track manifest requests inside MAIN world so
     * Authorization headers never leave the closure.
     *
     * @param {CustomEvent} event - CR_CROSS_TRACK_REQUEST event.
     * @returns {Promise<void>}
     */
    async function handleCrossTrackRequest(event) {
        let detail = event && event.detail;
        if (typeof detail === 'string') {
            try { detail = JSON.parse(detail); } catch (_) { return; }
        }
        if (!detail || typeof detail !== 'object' || !detail.requestId) return;

        const { requestId, requestGeneration, targetGuid } = detail;
        if (typeof targetGuid !== 'string' || !TARGET_GUID_PATTERN.test(targetGuid)) {
            dispatchCrossTrackResponse(requestId, false, null);
            return;
        }

        const ctx = playbackContexts.get(Number(requestGeneration));
        const parsedBase = ctx ? parseTrustedCrunchyrollUrl(ctx.url) : null;
        if (!ctx || !parsedBase || !PLAYBACK_GUID_PATH_PATTERN.test(parsedBase.pathname)) {
            dispatchCrossTrackResponse(requestId, false, null);
            return;
        }

        const targetUrl = new URL(parsedBase.href);
        targetUrl.pathname = targetUrl.pathname.replace(
            PLAYBACK_GUID_PATH_PATTERN,
            `/playback/$1/${encodeURIComponent(targetGuid)}`
        );
        targetUrl.searchParams.set('cr_cross_track', '1');

        const controller = typeof AbortController !== 'undefined' ? new AbortController() : null;
        const timer = controller ? setTimeout(() => controller.abort(), CROSS_TRACK_TIMEOUT_MS) : null;

        try {
            const response = await originalFetch.call(window, targetUrl.href, {
                headers: { ...(ctx.headers || {}) },
                credentials: ctx.credentials || 'same-origin',
                ...(controller ? { signal: controller.signal } : {})
            });
            if (!response || !response.ok) {
                dispatchCrossTrackResponse(requestId, false, null);
                return;
            }
            const result = await response.json();
            if (!result || typeof result !== 'object') {
                dispatchCrossTrackResponse(requestId, false, null);
                return;
            }

            // Release temporary playback slot independently of the fetch AbortController.
            if (result.assetId && result.token && result.token !== ctx.token) {
                const deleteController = typeof AbortController !== 'undefined' ? new AbortController() : null;
                const deleteTimer = deleteController ? setTimeout(() => deleteController.abort(), CROSS_TRACK_TIMEOUT_MS) : null;
                const deleteUrl = `${parsedBase.origin}/playback/v1/token/${encodeURIComponent(result.assetId)}/${encodeURIComponent(result.token)}`;
                Promise.resolve()
                    .then(() => originalFetch.call(window, deleteUrl, {
                        method: 'DELETE',
                        headers: { ...(ctx.headers || {}) },
                        credentials: ctx.credentials || 'same-origin',
                        ...(deleteController ? { signal: deleteController.signal } : {})
                    }))
                    .catch(() => {})
                    .finally(() => { if (deleteTimer !== null) clearTimeout(deleteTimer); });
            }

            const { token: _strippedToken, ...safeData } = result;
            dispatchCrossTrackResponse(requestId, true, safeData);
        } catch (_) {
            dispatchCrossTrackResponse(requestId, false, null);
        } finally {
            if (timer !== null) clearTimeout(timer);
        }
    }

    if (typeof window.addEventListener === 'function') {
        window.addEventListener("CR_CROSS_TRACK_REQUEST", (event) => {
            void handleCrossTrackRequest(event);
        });
    }

    window.fetch = async function(...args) {
        const pagePathname = (window.location && window.location.pathname) || '';
        const pageEpisodeId = extractEpisodeId(pagePathname);
        let reqUrl = '';
        let reqOptions = {};
        let reqHeaders = null;
        let reqCredentials = 'same-origin';

        if (typeof args[0] === 'string') {
            reqUrl = args[0];
            reqOptions = args[1] || {};
            reqHeaders = reqOptions.headers;
            reqCredentials = reqOptions.credentials || 'same-origin';
        } else if (args[0] && typeof args[0] === 'object') {
            // Support Request and URL objects by checking url and href.
            reqUrl = args[0].url || args[0].href || String(args[0]);
            reqOptions = args[1] || {};
            reqHeaders = reqOptions.headers || args[0].headers;
            reqCredentials = reqOptions.credentials || args[0].credentials || 'same-origin';
        }

        // Skip internal cross-track requests to avoid interception loops.
        const intercept = isPlaybackRequest(reqUrl);
        // Assign monotonic generation at start, but advance latestCommittedGeneration
        // only when a valid manifest succeeds so failed requests never poison active playback.
        const requestGeneration = intercept ? ++nextRequestGeneration : 0;
        const response = await originalFetch.apply(this, args);
        if (!intercept || requestGeneration < latestCommittedGeneration || !isSameWatchContext(pagePathname, pageEpisodeId)) {
            return response;
        }

        const safeHeaders = {};
        if (reqHeaders) {
            try {
                new Headers(reqHeaders).forEach((val, key) => { safeHeaders[key] = val; });
            } catch (e) {
                console.debug("[CR Bilingual Subtitles] Failed to parse request headers", e);
            }
        }

        if (response && response.ok) {
            const clone = response.clone();
            clone.json().then(data => {
                commitPlaybackManifest({
                    reqUrl,
                    pagePathname,
                    pageEpisodeId,
                    requestGeneration,
                    headers: safeHeaders,
                    credentials: reqCredentials,
                    data
                });
            }).catch(() => { /* Invalid manifests do not affect the player's fetch. */ });
        }

        return response;
    };

    // Intercept XMLHttpRequest playback calls as well.
    if (typeof window.XMLHttpRequest !== 'undefined' && window.XMLHttpRequest.prototype) {
        const originalOpen = window.XMLHttpRequest.prototype.open;
        const originalSend = window.XMLHttpRequest.prototype.send;

        window.XMLHttpRequest.prototype.open = function(method, url, ...rest) {
            this._crReqUrl = typeof url === 'string' ? url : String(url || '');
            this._crHeaders = {};
            return originalOpen.call(this, method, url, ...rest);
        };

        const originalSetRequestHeader = window.XMLHttpRequest.prototype.setRequestHeader;
        if (originalSetRequestHeader) {
            window.XMLHttpRequest.prototype.setRequestHeader = function(header, value) {
                if (this._crHeaders && header) {
                    const key = String(header);
                    const existingKey = Object.keys(this._crHeaders).find(k => k.toLowerCase() === key.toLowerCase());
                    if (existingKey) {
                        this._crHeaders[existingKey] = `${this._crHeaders[existingKey]}, ${value}`;
                    } else {
                        this._crHeaders[key] = value;
                    }
                }
                return originalSetRequestHeader.call(this, header, value);
            };
        }

        window.XMLHttpRequest.prototype.send = function(...args) {
            const reqUrl = this._crReqUrl || '';
            const intercept = isPlaybackRequest(reqUrl);

            if (intercept) {
                const pagePathname = (window.location && window.location.pathname) || '';
                const pageEpisodeId = extractEpisodeId(pagePathname);
                const requestGeneration = ++nextRequestGeneration;
                const headers = { ...(this._crHeaders || {}) };
                const credentials = this.withCredentials ? 'include' : 'same-origin';

                this.addEventListener('load', function() {
                    if (!(this.status >= 200 && this.status < 300)) return;
                    if (requestGeneration < latestCommittedGeneration || !isSameWatchContext(pagePathname, pageEpisodeId)) return;
                    try {
                        let data = null;
                        if (this.responseType === '' || this.responseType === 'text') {
                            data = JSON.parse(this.responseText);
                        } else if (this.responseType === 'json') {
                            data = this.response;
                        }
                        commitPlaybackManifest({
                            reqUrl,
                            pagePathname,
                            pageEpisodeId,
                            requestGeneration,
                            headers,
                            credentials,
                            data
                        });
                    } catch (_) {}
                }, { once: true });
            }
            return originalSend.apply(this, args);
        };
    }
})();
