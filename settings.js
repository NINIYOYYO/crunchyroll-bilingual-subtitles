// Shared defaults for the popup and the content script.
globalThis.CRSettings = (() => {
    const DEFAULTS = Object.freeze({
        secondLang: 'zh-CN', transMode: 'fallback', transEngine: 'custom_llm',
        apiUrl: 'https://openrouter.ai/api/v1/chat/completions',
        aiModel: 'nvidia/nemotron-3-super-120b-a12b:free', apiKey: '',
        batchSize: 10, concurrency: 3, reasoningEnabled: true, streaming: true,
        preloadSeconds: 60, preloadWholeEpisode: false,
        autoRepairEnabled: true, rpmLimitEnabled: false, rpmValue: 20,
        subSize: 26, subBottom: 10, subColor: '', subBgOpacity: 65,
        subTop: 'auto', subLeft: '0', subWidth: '100%', subLocked: false, subDelay: 0
    });

    /** Return a finite number within a supported range, including legacy string values. */
    function number(value, fallback, min, max, integer = true) {
        const parsed = value === '' || value == null ? NaN : Number(value);
        return Number.isFinite(parsed) ? Math.min(max, Math.max(min, integer ? Math.round(parsed) : parsed)) : fallback;
    }

    /** Validate stored coordinates before exposing them as CSS values. */
    function coordinate(value, fallback) {
        return typeof value === 'string' && /^(?:auto|0|(?:\d+(?:\.\d+)?)(?:%|px))$/.test(value) ? value : fallback;
    }

    /** Normalize saved settings defensively; forms separately validate user input. */
    function normalize(input = {}) {
        const result = { ...DEFAULTS, ...input };
        result.batchSize = number(result.batchSize, 10, 1, 50);
        result.concurrency = number(result.concurrency, 3, 1, 10);
        result.preloadSeconds = number(result.preloadSeconds, 60, 10, 600);
        result.rpmValue = number(result.rpmValue, 20, 1, 1000);
        result.subSize = number(result.subSize, 26, 14, 60);
        result.subBgOpacity = number(result.subBgOpacity, 65, 0, 100);
        result.subBottom = result.subBottom === 'auto' ? 'auto' : number(result.subBottom, 10, 0, 95);
        result.subDelay = number(result.subDelay, 0, -10, 10, false);
        result.subColor = /^#[\da-f]{6}$/i.test(result.subColor) ? result.subColor : '';
        result.subTop = coordinate(result.subTop, 'auto');
        result.subLeft = coordinate(result.subLeft, '0');
        result.subWidth = result.subWidth === 'auto' ? 'auto' : '100%';
        for (const key of ['reasoningEnabled', 'streaming', 'autoRepairEnabled']) result[key] = result[key] !== false;
        for (const key of ['rpmLimitEnabled', 'subLocked', 'preloadWholeEpisode']) result[key] = result[key] === true;
        for (const key of ['apiUrl', 'aiModel', 'apiKey']) result[key] = typeof result[key] === 'string' ? result[key].trim() : DEFAULTS[key];
        // Repair the old bundled OpenRouter identifier without changing custom providers.
        if (result.aiModel === 'nemotron-3-super-120b-a12b:free' && /^https:\/\/openrouter\.ai(?:\/|$)/i.test(result.apiUrl)) {
            result.aiModel = DEFAULTS.aiModel;
        }
        if (!['fallback', 'force_ai', 'native'].includes(result.transMode)) result.transMode = DEFAULTS.transMode;
        if (!['google', 'custom_llm'].includes(result.transEngine)) result.transEngine = DEFAULTS.transEngine;
        if (typeof result.secondLang !== 'string') result.secondLang = DEFAULTS.secondLang;
        return result;
    }

    /** Content scripts can outlive their extension after it is reloaded or disabled. */
    function extensionAvailable() {
        try {
            return typeof chrome !== 'undefined' && Boolean(chrome.runtime?.id && chrome.storage?.local);
        } catch (_) {
            return false;
        }
    }

    /** Coalesce slider writes, serialize storage callbacks, and retain newer local edits. */
    function createStyleSaver(onSaved, onError) {
        let pending = {}, writing = null, timer = null;
        function flush() {
            if (timer !== null) clearTimeout(timer);
            timer = null;
            if (writing || !Object.keys(pending).length) return;
            const patch = pending;
            pending = {}; writing = patch;
            const complete = error => {
                writing = null;
                if (error) onError?.(error, patch);
                else onSaved?.(patch);
                if (timer === null && Object.keys(pending).length) flush();
            };
            try {
                chrome.storage.local.set(patch, () => {
                    const error = chrome.runtime.lastError;
                    complete(error ? new Error(error.message) : null);
                });
            } catch (error) { complete(error); }
        }
        return {
            queue(patch, immediate = false) {
                Object.assign(pending, patch);
                if (timer !== null) clearTimeout(timer);
                timer = null;
                if (immediate) flush();
                else timer = setTimeout(flush, 150);
            },
            flush,
            pending: () => ({ ...writing, ...pending })
        };
    }

    return { DEFAULTS, normalize, extensionAvailable, createStyleSaver };
})();
