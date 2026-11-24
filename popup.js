/** Initializes popup controls. Returns: void. */
document.addEventListener('DOMContentLoaded', () => {
    const el = id => document.getElementById(id);
    const message = (key, fallback = '') => {
        try { return chrome.i18n.getMessage(key) || fallback || key; }
        catch (_) { return fallback || key; }
    };
    const defaults = CRSettings.DEFAULTS;
    const supportedLangs = CRSettings.SUPPORTED_SECOND_LANGS || [];
    let settings = { ...defaults };
    let savedSettings = { ...defaults };
    let loaded = false;
    const saveButton = el('save-btn');
    const styleKeys = ['subSize', 'subBottom', 'subColor', 'subBgOpacity', 'subTop', 'subLeft', 'subWidth', 'subLocked', 'subDelay'];
    const valueFields = {
        'lang-select': 'secondLang', 'mode-select': 'transMode', 'engine-select': 'transEngine',
        'api-url': 'apiUrl', 'ai-model': 'aiModel', 'api-key': 'apiKey',
        'batch-size': 'batchSize', concurrency: 'concurrency', 'rpm-value': 'rpmValue', 'preload-seconds': 'preloadSeconds'
    };
    const toggleFields = {
        'reasoning-toggle': 'reasoningEnabled', 'streaming-toggle': 'streaming',
        'autorepair-toggle': 'autoRepairEnabled', 'rpm-limit-toggle': 'rpmLimitEnabled', 'preload-whole': 'preloadWholeEpisode'
    };

    /**
     * Set document text direction for RTL/LTR locales.
     *
     * Returns:
     *   void
     */
    function applyDocumentDirection() {
        if (!document.documentElement) return;
        let dir = '';
        try { dir = chrome.i18n?.getMessage?.('@@bidi_dir') || ''; } catch (_) {}
        if (dir !== 'rtl' && dir !== 'ltr') {
            let uiLang = '';
            try { uiLang = chrome.i18n?.getUILanguage?.() || ''; } catch (_) {}
            dir = /^(?:ar|he|fa|ur)(?:[-_]|$)/i.test(uiLang) ? 'rtl' : 'ltr';
        }
        document.documentElement.dir = dir;
    }
    applyDocumentDirection();

    const labels = {
        title: 'popup_title', 'translation-title': 'translation_section_title',
        'label-lang': 'target_language', 'label-mode': 'translation_mode', 'label-engine': 'translation_engine',
        'label-api-url': 'api_url_label', 'label-model': 'model_label', 'label-api-key': 'api_key_label',
        'label-effort': 'reasoning_effort_label', 'label-streaming': 'streaming_label',
        'label-autorepair': 'auto_repair_label', 'label-rpm-limit': 'rpm_limit_label',
        'label-rpm-value': 'rpm_value_label', 'label-batch': 'batch_size_label',
        'label-concurrency': 'concurrency_label', 'save-btn': 'save_button',
        'label-preload-seconds': 'preload_seconds_label', 'label-preload-whole': 'preload_whole_episode_label',
        'preload-hint': 'preload_hint',
        'style-title': 'style_section_title', 'style-hint': 'style_live_hint',
        'label-sub-size': 'font_size_label', 'label-sub-bottom': 'vertical_pos_label',
        'label-sub-color': 'font_color_label', 'label-color-auto': 'color_auto',
        'label-sub-opacity': 'bg_opacity_label', 'label-sub-locked': 'sub_locked_label',
        'label-sub-delay': 'sub_delay_label', 'delay-hint': 'sub_delay_hint',
        'reset-style-btn': 'reset_all_style_btn', 'reset-position-btn': 'reset_position_btn',
        'preview-caption': 'preview_caption', 'preview-text': 'preview_text',
        'api-url-hint': 'api_url_hint', 'translation-hint': 'translation_save_hint'
    };
    Object.entries(labels).forEach(([id, key]) => { el(id).textContent = message(key); });
    el('api-url').placeholder = defaults.apiUrl;
    el('ai-model').placeholder = defaults.aiModel;
    el('api-key').placeholder = message('api_key_placeholder');
    el('sub-color').setAttribute('aria-label', message('font_color_label'));
    [['lang-select', 'lang_', value => value.replace('-', '_').toLowerCase()],
        ['mode-select', 'mode_', value => value], ['engine-select', 'engine_', value => value.replace('_llm', '')]]
        .forEach(([id, prefix, format]) => Array.from(el(id).options).forEach(option => {
            option.textContent = message(prefix + format(option.value), option.textContent);
        }));

    /**
     * Display a status banner.
     *
     * Args:
     *   text (string): Status message to display.
     *   type (string): CSS status class ("success" or "error").
     *   target (string): Element ID of the status container.
     *
     * Returns:
     *   void
     */
    function showStatus(text, type = 'success', target = 'save-status') {
        const status = el(target);
        status.textContent = text;
        status.className = 'status ' + type;
        status.hidden = false;
    }

    /**
     * Clear an error status banner when input recovers.
     *
     * Args:
     *   target (string): Element ID of the status container.
     *
     * Returns:
     *   void
     */
    function clearErrorStatus(target = 'style-status') {
        const status = el(target);
        if (status && typeof status.className === 'string' && status.className.includes('error')) {
            status.textContent = '';
            status.className = 'status';
            status.hidden = true;
        }
    }

    /**
     * Resolve the automatic subtitle color matching subtitle-ui.js semantics.
     *
     * Returns:
     *   string: Hex color representing the active subtitle source.
     */
    function automaticColor() {
        const mode = el('mode-select').value || settings.transMode;
        const engine = el('engine-select').value || settings.transEngine;
        if (mode === 'native') return '#ffff00';
        return engine === 'custom_llm' ? '#00ffff' : '#55ff55';
    }

    /** Updates engine-specific controls. Returns: void. */
    function updateVisibility() {
        el('ai-fields').hidden = el('engine-select').value !== 'custom_llm';
        el('rpm-input-container').hidden = !el('rpm-limit-toggle').checked;
        el('preload-seconds').disabled = el('preload-whole').checked;
    }

    /** Renders saved style controls and their preview. Returns: void. */
    function renderStyle(force = false) {
        // Reassigning a focused number input destroys unfinished decimals and its caret.
        const value = (id, next) => { if (force || document.activeElement !== el(id)) el(id).value = next; };
        const effectiveColor = settings.subColor || automaticColor();
        value('sub-size', settings.subSize);
        const bottom = settings.subBottom === 'auto' ? defaults.subBottom : settings.subBottom;
        value('sub-bottom', bottom);
        value('sub-opacity', settings.subBgOpacity);
        value('sub-color', effectiveColor);
        el('color-auto').checked = !settings.subColor;
        el('sub-color').disabled = !settings.subColor;
        el('sub-locked').checked = settings.subLocked;
        value('sub-delay', settings.subDelay);
        el('size-value').textContent = settings.subSize + ' px';
        el('bottom-value').textContent = (settings.subBottom === 'auto' || settings.subTop !== 'auto')
            ? message('subtitle_position_free') : settings.subBottom + '%';
        el('opacity-value').textContent = settings.subBgOpacity + '%';
        const preview = el('preview-text');
        preview.style.fontSize = settings.subSize + 'px';
        preview.style.color = effectiveColor;
        preview.style.backgroundColor = 'rgba(0, 0, 0, ' + settings.subBgOpacity / 100 + ')';
        if (preview.dataset) preview.dataset.colorAuto = String(!settings.subColor);
        el('preview-position').style.bottom = Math.min(bottom, 65) + '%';
    }

    /** Validates numeric input. Args: id, min, max, integer. Returns: number. Raises: Error on invalid input. */
    function readNumber(id, min, max, integer = true) {
        const input = el(id);
        const value = Number(input.value);
        if (String(input.value).trim() === '' || !Number.isFinite(value) || value < min || value > max || (integer && !Number.isInteger(value))) {
            input.focus();
            throw new Error(message('validation_number').replace('{min}', String(min)).replace('{max}', String(max)));
        }
        return value;
    }

    /**
     * Check whether a URL hostname targets local loopback.
     *
     * Args:
     *   hostname (string): Parsed URL hostname.
     *
     * Returns:
     *   boolean: True when hostname is localhost, 127.0.0.1, or ::1.
     */
    function isLocalhostHost(hostname) {
        const normalized = String(hostname || '').toLowerCase();
        return normalized === 'localhost' || normalized === '127.0.0.1' || normalized === '::1' || normalized === '[::1]';
    }

    /**
     * Canonicalize a chat API URL while enforcing HTTPS for non-loopback endpoints
     * and preserving explicit endpoint suffixes.
     *
     * Args:
     *   value (string): User-entered API URL.
     *
     * Returns:
     *   string: Validated canonical URL string.
     *
     * Raises:
     *   Error: When URL syntax, protocol, credentials, or transport security is invalid.
     */
    function normalizeApiUrl(value) {
        let url;
        try { url = new URL(value.trim()); } catch (_) { throw new Error(message('validation_api_url')); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
            throw new Error(message('validation_api_url'));
        }
        if (url.protocol === 'http:' && !isLocalhostHost(url.hostname)) {
            throw new Error(message('error_insecure_api_url', 'Custom API URL must use HTTPS (HTTP is only allowed for localhost).'));
        }
        const pathname = url.pathname.replace(/\/+$/, '');
        const hasExplicitEndpoint = /\/(?:completions|responses|messages|generate)$/i.test(pathname);
        url.pathname = hasExplicitEndpoint ? pathname : pathname + '/chat/completions';
        url.hash = '';
        return url.href;
    }

    /**
     * Invoke a chrome.permissions method supporting both Promise and callback styles.
     *
     * Args:
     *   method (Function): chrome.permissions.contains or chrome.permissions.request.
     *   details (Object): Permissions descriptor.
     *
     * Returns:
     *   Promise<boolean>: Whether permission is granted.
     */
    function callPermissionsApi(method, details) {
        return new Promise((resolve, reject) => {
            let settled = false;
            const finish = (granted, error) => {
                if (settled) return;
                settled = true;
                if (error) reject(error);
                else resolve(Boolean(granted));
            };
            try {
                const result = method.call(chrome.permissions, details, granted => {
                    const runtimeError = chrome.runtime?.lastError;
                    finish(granted, runtimeError ? new Error(runtimeError.message) : null);
                });
                if (result && typeof result.then === 'function') {
                    result.then(granted => finish(granted, null), error => finish(false, error));
                }
            } catch (error) {
                finish(false, error);
            }
        });
    }

    /**
     * Request optional host permission for non-OpenRouter custom LLM origins.
     *
     * Args:
     *   apiUrl (string): Validated custom API URL.
     *
     * Returns:
     *   Promise<boolean>|null: Promise resolving to permission state, or null if unnecessary/unavailable.
     */
    function ensureHostPermission(apiUrl) {
        if (!chrome.permissions || typeof chrome.permissions.contains !== 'function'
            || typeof chrome.permissions.request !== 'function') {
            return null;
        }
        const origin = new URL(apiUrl).origin;
        if (origin === 'https://openrouter.ai') return null;
        const descriptor = { origins: [origin + '/*'] };
        return callPermissionsApi(chrome.permissions.contains, descriptor).then(hasPermission => {
            if (hasPermission) return true;
            return callPermissionsApi(chrome.permissions.request, descriptor);
        });
    }

    const styleSaver = CRSettings.createStyleSaver(patch => {
        Object.assign(savedSettings, patch);
        showStatus(message('style_saved'), 'success', 'style-status');
    }, (error, patch) => {
        const pending = styleSaver.pending();
        Object.keys(patch).forEach(key => {
            if (!(key in pending) && settings[key] === patch[key]) settings[key] = savedSettings[key];
        });
        settings = CRSettings.normalize(settings);
        renderStyle();
        showStatus(message('save_failed') + ' ' + error.message, 'error', 'style-status');
    });

    /** Preview immediately; persist a coalesced patch after editing settles. */
    function saveStyle(patch, immediate = false) {
        if (!loaded) return;
        const next = CRSettings.normalize({ ...settings, ...patch });
        const changed = Object.fromEntries(Object.keys(patch).filter(key => next[key] !== settings[key]).map(key => [key, next[key]]));
        settings = next;
        renderStyle();
        clearErrorStatus('style-status');
        if (Object.keys(changed).length) styleSaver.queue(changed, immediate);
        else if (immediate) styleSaver.flush();
    }

    /** Binds a numeric style field. Args: id, key, min, max, integer. Returns: void. */
    function bindStyleNumber(id, key, min, max, integer = true) {
        el(id).addEventListener('input', () => {
            const raw = String(el(id).value).trim();
            if (!integer && (raw === '' || raw === '-' || raw === '+' || raw === '.' || raw === '-.' || raw === '+.')) {
                clearErrorStatus('style-status');
                return;
            }
            try {
                const patch = { [key]: readNumber(id, min, max, integer) };
                if (key === 'subBottom') Object.assign(patch, { subTop: 'auto', subLeft: '0', subWidth: '100%' });
                saveStyle(patch);
            } catch (error) { showStatus(error.message, 'error', 'style-status'); }
        });
        el(id).addEventListener('change', () => styleSaver.flush());
        el(id).addEventListener('blur', () => {
            styleSaver.flush();
            clearErrorStatus('style-status');
            renderStyle(true);
        });
    }
    bindStyleNumber('sub-size', 'subSize', 14, 60);
    bindStyleNumber('sub-bottom', 'subBottom', 0, 95);
    bindStyleNumber('sub-opacity', 'subBgOpacity', 0, 100);
    bindStyleNumber('sub-delay', 'subDelay', -10, 10, false);
    el('sub-color').addEventListener('input', () => saveStyle({ subColor: el('sub-color').value }));
    el('sub-color').addEventListener('change', () => styleSaver.flush());
    el('sub-color').addEventListener('blur', () => styleSaver.flush());
    el('color-auto').addEventListener('change', () => saveStyle({ subColor: el('color-auto').checked ? '' : el('sub-color').value }, true));
    el('sub-locked').addEventListener('change', () => saveStyle({ subLocked: el('sub-locked').checked }, true));
    el('reset-style-btn').addEventListener('click', () => saveStyle(Object.fromEntries(styleKeys.map(key => [key, defaults[key]])), true));
    el('reset-position-btn').addEventListener('click', () => saveStyle({ subBottom: defaults.subBottom, subTop: defaults.subTop, subLeft: defaults.subLeft, subWidth: defaults.subWidth }, true));
    el('mode-select').addEventListener('change', () => renderStyle());
    el('engine-select').addEventListener('change', () => { updateVisibility(); renderStyle(); });
    el('rpm-limit-toggle').addEventListener('change', updateVisibility);
    el('preload-whole').addEventListener('change', updateVisibility);
    window.addEventListener('pagehide', () => styleSaver.flush());
    window.addEventListener('blur', () => styleSaver.flush());

    /** Restores the translation save button. Returns: void. */
    function finishSave() {
        saveButton.disabled = false;
        saveButton.textContent = message('save_button');
    }

    /**
     * Persist validated translation settings to chrome.storage.local with save timestamp.
     *
     * Args:
     *   patch (Object): Validated settings patch.
     *
     * Returns:
     *   void
     */
    function persistTranslationPatch(patch) {
        try {
            chrome.storage.local.set({ ...patch, crSettingsSavedAt: Date.now() }, () => {
                const error = chrome.runtime.lastError;
                if (error) { showStatus(message('save_failed') + ' ' + error.message, 'error'); finishSave(); return; }
                settings = CRSettings.normalize({ ...settings, ...patch });
                savedSettings = { ...savedSettings, ...settings };
                el('api-url').value = settings.apiUrl;
                el('ai-model').value = settings.aiModel;
                showStatus(message('settings_saved_live'));
                finishSave();
            });
        } catch (error) { showStatus(message('save_failed') + ' ' + error.message, 'error'); finishSave(); }
    }

    saveButton.addEventListener('click', () => {
        if (!loaded) return;
        styleSaver.flush();
        let patch;
        try {
            const transEngine = el('engine-select').value;
            const rpmLimitEnabled = el('rpm-limit-toggle').checked;
            const preloadWholeEpisode = el('preload-whole').checked;
            const rawLang = el('lang-select').value;
            const secondLang = supportedLangs.length && !supportedLangs.includes(rawLang)
                ? defaults.secondLang : (rawLang || defaults.secondLang);
            const rawApiUrl = el('api-url').value.trim();
            const rawAiModel = el('ai-model').value.trim();
            patch = {
                secondLang, transMode: el('mode-select').value,
                transEngine,
                apiUrl: transEngine === 'custom_llm' ? rawApiUrl : (rawApiUrl || savedSettings.apiUrl || defaults.apiUrl),
                aiModel: transEngine === 'custom_llm' ? rawAiModel : (rawAiModel || savedSettings.aiModel || defaults.aiModel),
                apiKey: el('api-key').value.trim(),
                batchSize: readNumber('batch-size', 1, 50),
                concurrency: readNumber('concurrency', 1, 10),
                preloadSeconds: preloadWholeEpisode ? settings.preloadSeconds : readNumber('preload-seconds', 10, 600),
                preloadWholeEpisode,
                rpmValue: rpmLimitEnabled ? readNumber('rpm-value', 1, 1000) : settings.rpmValue,
                reasoningEnabled: el('reasoning-toggle').checked,
                streaming: el('streaming-toggle').checked,
                autoRepairEnabled: el('autorepair-toggle').checked,
                rpmLimitEnabled
            };
            if (patch.transEngine === 'custom_llm') {
                patch.apiUrl = normalizeApiUrl(patch.apiUrl);
                if (!patch.aiModel) { el('ai-model').focus(); throw new Error(message('validation_model')); }
            }
        } catch (error) { showStatus(error.message, 'error'); return; }
        saveButton.disabled = true;
        saveButton.textContent = message('saving');
        const permissionCheck = patch.transEngine === 'custom_llm' ? ensureHostPermission(patch.apiUrl) : null;
        if (permissionCheck) {
            permissionCheck.then(granted => {
                if (!granted) {
                    showStatus(message('error_host_permission_denied', 'Host permission is required to connect to this custom API endpoint.'), 'error');
                    finishSave();
                    return;
                }
                persistTranslationPatch(patch);
            }, () => {
                showStatus(message('error_host_permission_denied', 'Host permission is required to connect to this custom API endpoint.'), 'error');
                finishSave();
            });
            return;
        }
        persistTranslationPatch(patch);
    });

    /**
     * Synchronize non-style translation controls from normalized settings.
     *
     * Args:
     *   force (boolean): Whether to overwrite focused inputs as well.
     *
     * Returns:
     *   void
     */
    function renderTranslationFields(force = false) {
        Object.entries(valueFields).forEach(([id, key]) => {
            if (force || document.activeElement !== el(id)) el(id).value = settings[key];
        });
        Object.entries(toggleFields).forEach(([id, key]) => {
            if (force || document.activeElement !== el(id)) el(id).checked = settings[key];
        });
    }

    saveButton.disabled = true;
    el('style-controls').disabled = true;
    try {
        chrome.storage.local.get(defaults, stored => {
            const error = chrome.runtime.lastError;
            if (error) { showStatus(message('settings_load_failed') + ' ' + error.message, 'error'); return; }
            settings = CRSettings.normalize(stored);
            savedSettings = { ...settings };
            renderTranslationFields(true);
            loaded = true;
            el('style-controls').disabled = false;
            finishSave(); renderStyle(); updateVisibility();
        });
    } catch (error) { showStatus(message('settings_load_failed') + ' ' + error.message, 'error'); }

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !loaded) return;
        const incoming = {};
        Object.keys(defaults).forEach(key => {
            if (!changes[key]) return;
            incoming[key] = changes[key].newValue === undefined ? defaults[key] : changes[key].newValue;
        });
        if (!Object.keys(incoming).length) return;
        const normalizedSaved = CRSettings.normalize({ ...savedSettings, ...incoming });
        const pending = styleSaver.pending();
        let styleChanged = false;
        let translationChanged = false;
        Object.keys(incoming).forEach(key => {
            const value = normalizedSaved[key];
            savedSettings[key] = value;
            if (styleKeys.includes(key)) {
                if (!(key in pending) && settings[key] !== value) {
                    settings[key] = value;
                    styleChanged = true;
                }
            } else if (settings[key] !== value) {
                settings[key] = value;
                translationChanged = true;
            }
        });
        if (styleChanged || translationChanged) {
            settings = CRSettings.normalize(settings);
        }
        if (translationChanged) {
            renderTranslationFields(false);
            updateVisibility();
        }
        if (styleChanged || translationChanged) {
            renderStyle();
        }
    });
});
