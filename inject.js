// inject.js
// Network interceptor for Crunchyroll subtitle API
(function() {
    if (window.__CR_DUAL_SUBS_INJECTED__) return;
    window.__CR_DUAL_SUBS_INJECTED__ = true;

    console.log("[CR Bilingual Subtitles] Network interceptor loaded");

    const originalFetch = window.fetch;
    let latestPlaybackRequest = 0;

    window.fetch = async function(...args) {
        const pagePathname = window.location.pathname;
        let reqUrl = '';
        let reqOptions = {};
        let reqHeaders = null;

        if (typeof args[0] === 'string') {
            reqUrl = args[0];
            reqOptions = args[1] || {};
            reqHeaders = reqOptions.headers;
        } else if (args[0] && typeof args[0] === 'object') {
            // Fix: support URL objects by checking href
            reqUrl = args[0].url || args[0].href || String(args[0]);
            reqOptions = args[1] || {};
            reqHeaders = reqOptions.headers || args[0].headers;
        }

        // ✨ 核心修复：跳过插件内部发起的跨轨请求，彻底切断无限死循环！
        const isInternal = /[?&]cr_cross_track=1(?:&|$)/.test(reqUrl);
        const isPlaybackPlay = /\/playback\/v\d+\/[^?]+\/play(?:[?#]|$)/.test(reqUrl);
        const isPlaybackV2 = reqUrl.includes('/playback/v2/manifest/');
        const intercept = !isInternal && (isPlaybackPlay || isPlaybackV2);
        // Audio changes reuse the watch URL. Order requests before awaiting either
        // their headers or their JSON bodies, so an old audio response cannot win.
        const requestGeneration = intercept ? ++latestPlaybackRequest : 0;
        const response = await originalFetch.apply(this, args);
        if (!intercept || requestGeneration !== latestPlaybackRequest || window.location.pathname !== pagePathname) return response;

        let safeHeaders = {};
        if (reqHeaders) {
            try {
                new Headers(reqHeaders).forEach((val, key) => { safeHeaders[key] = val; });
            } catch (e) {
                console.debug("[CR双语插件] Failed to parse request headers", e);
            }
        }

        if (response.ok !== false) {
            const clone = response.clone();

            clone.json().then(data => {
                if (window.location.pathname !== pagePathname || requestGeneration !== latestPlaybackRequest) return;
                if (data && (data.subtitles || data.captions)) {
                    let mediaId = '';
                    const v2Match = reqUrl.match(/\/playback\/v2\/manifest\/([^\/\?]+)/);
                    const vPlayMatch = reqUrl.match(/\/playback\/v\d+\/([^\/\?]+)/);
                    if (v2Match) mediaId = v2Match[1];
                    else if (vPlayMatch) mediaId = vPlayMatch[1];

                    const payload = JSON.stringify({
                        url: reqUrl,
                        pagePathname,
                        requestGeneration,
                        mediaId: mediaId,
                        options: { headers: safeHeaders },
                        data: data
                    });
                    window.dispatchEvent(new CustomEvent("CR_SUBTITLE_DATA", { detail: payload }));
                }
            }).catch(() => { /* Invalid manifests do not affect the player's fetch. */ });
        }

        return response;
    };

    // 补充对 XMLHttpRequest 的监听与拦截支持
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
                if (this._crHeaders && header) this._crHeaders[header] = value;
                return originalSetRequestHeader.call(this, header, value);
            };
        }

        window.XMLHttpRequest.prototype.send = function(...args) {
            const reqUrl = this._crReqUrl || '';
            const isInternal = /[?&]cr_cross_track=1(?:&|$)/.test(reqUrl);
            const isPlaybackPlay = /\/playback\/v\d+\/[^?]+\/play(?:[?#]|$)/.test(reqUrl);
            const isPlaybackV2 = reqUrl.includes('/playback/v2/manifest/');
            const intercept = !isInternal && (isPlaybackPlay || isPlaybackV2);

            if (intercept) {
                const pagePathname = window.location.pathname;
                const requestGeneration = ++latestPlaybackRequest;
                const headers = { ...(this._crHeaders || {}) };

                this.addEventListener('load', function() {
                    if (window.location.pathname !== pagePathname || requestGeneration !== latestPlaybackRequest) return;
                    try {
                        let data = null;
                        if (this.responseType === '' || this.responseType === 'text') {
                            data = JSON.parse(this.responseText);
                        } else if (this.responseType === 'json') {
                            data = this.response;
                        }
                        if (data && (data.subtitles || data.captions)) {
                            let mediaId = '';
                            const v2Match = reqUrl.match(/\/playback\/v2\/manifest\/([^\/\?]+)/);
                            const vPlayMatch = reqUrl.match(/\/playback\/v\d+\/([^\/\?]+)/);
                            if (v2Match) mediaId = v2Match[1];
                            else if (vPlayMatch) mediaId = vPlayMatch[1];

                            const payload = JSON.stringify({
                                url: reqUrl,
                                pagePathname,
                                requestGeneration,
                                mediaId: mediaId,
                                options: { headers },
                                data: data
                            });
                            window.dispatchEvent(new CustomEvent("CR_SUBTITLE_DATA", { detail: payload }));
                        }
                    } catch (_) {}
                });
            }
            return originalSend.apply(this, args);
        };
    }
})();
