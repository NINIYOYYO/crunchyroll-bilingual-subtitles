// Shared defaults for the popup and the content script.
globalThis.CRSettings = (() => {
    const SUPPORTED_SECOND_LANGS = Object.freeze([
        'none',
        'zh-CN', 'zh-HK', 'en-US', 'ja-JP', 'ko-KR', 'es-419', 'es-ES', 'pt-BR',
        'fr-FR', 'de-DE', 'it-IT', 'ru-RU', 'tr-TR', 'hi-IN', 'pl-PL', 'nl-NL',
        'sv-SE', 'fi-FI', 'no-NO', 'da-DK', 'cs-CZ', 'hu-HU', 'ro-RO', 'uk-UA',
        'el-GR', 'he-IL', 'tl-PH', 'ar-SA', 'vi-VN', 'th-TH', 'id-ID', 'ms-MY'
    ]);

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

    /**
     * Return a finite number within a supported range, including legacy string values.
     *
     * Args:
     *   value (*): Raw setting value.
     *   fallback (number): Default value when parsing fails.
     *   min (number): Minimum inclusive bound.
     *   max (number): Maximum inclusive bound.
     *   integer (boolean): Whether to round parsed numbers to integers.
     *
     * Returns:
     *   number: Bounded finite numeric value.
     */
    function number(value, fallback, min, max, integer = true) {
        const parsed = value === '' || value == null ? NaN : Number(value);
        return Number.isFinite(parsed) ? Math.min(max, Math.max(min, integer ? Math.round(parsed) : parsed)) : fallback;
    }

    /**
     * Validate and normalize stored coordinates before exposing them as CSS values.
     * Safely snaps sub-pixel scientific notation (e.g. "9.21e-17%") to "0%".
     *
     * Args:
     *   value (*): Stored CSS coordinate string.
     *   fallback (string): Fallback coordinate when invalid.
     *
     * Returns:
     *   string: Safe CSS coordinate token.
     */
    function coordinate(value, fallback) {
        if (typeof value !== 'string') return fallback;
        const trimmed = value.trim();
        if (trimmed === 'auto' || trimmed === '0') return trimmed;
        const match = /^([+-]?(?:\d+(?:\.\d+)?|\.\d+)(?:e[+-]?\d+)?)(%|px)$/i.exec(trimmed);
        if (!match) return fallback;
        const numeric = Number(match[1]);
        if (!Number.isFinite(numeric) || numeric < 0) return fallback;
        const unit = match[2].toLowerCase();
        if (numeric < 0.01) return `0${unit}`;
        return `${Number(numeric.toFixed(2))}${unit}`;
    }

    /**
     * Normalize saved settings defensively; forms separately validate user input.
     *
     * Args:
     *   input (Object): Raw settings object from storage or UI.
     *
     * Returns:
     *   Object: Normalized settings object satisfying schema invariants.
     */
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
        if (result.subTop === 'auto' && result.subBottom === 'auto') {
            result.subBottom = DEFAULTS.subBottom;
        }
        for (const key of ['reasoningEnabled', 'streaming', 'autoRepairEnabled']) result[key] = result[key] !== false;
        for (const key of ['rpmLimitEnabled', 'subLocked', 'preloadWholeEpisode']) result[key] = result[key] === true;
        for (const key of ['apiUrl', 'aiModel', 'apiKey']) result[key] = typeof result[key] === 'string' ? result[key].trim() : DEFAULTS[key];
        // Repair the old bundled OpenRouter identifier without changing custom providers.
        if (result.aiModel === 'nemotron-3-super-120b-a12b:free' && /^https:\/\/openrouter\.ai(?:\/|$)/i.test(result.apiUrl)) {
            result.aiModel = DEFAULTS.aiModel;
        }
        if (!['fallback', 'force_ai', 'native'].includes(result.transMode)) result.transMode = DEFAULTS.transMode;
        if (!['google', 'custom_llm'].includes(result.transEngine)) result.transEngine = DEFAULTS.transEngine;
        if (typeof result.secondLang !== 'string' || !SUPPORTED_SECOND_LANGS.includes(result.secondLang)) {
            result.secondLang = DEFAULTS.secondLang;
        }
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

    return { DEFAULTS, SUPPORTED_SECOND_LANGS, normalize, extensionAvailable, createStyleSaver };
})();
