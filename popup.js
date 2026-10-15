/** Initializes popup controls. Returns: void. */
document.addEventListener('DOMContentLoaded', () => {
    const el = id => document.getElementById(id);
    const message = (key, fallback = '') => chrome.i18n.getMessage(key) || fallback || key;
    const defaults = CRSettings.DEFAULTS;
    let settings = { ...defaults };
    let savedSettings = { ...defaults };
    let loaded = false;
    const saveButton = el('save-btn');
    const styleKeys = ['subSize', 'subBottom', 'subColor', 'subBgOpacity', 'subTop', 'subLeft', 'subWidth', 'subLocked', 'subDelay'];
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

    /** Displays a save result. Args: text, type, target. Returns: void. */
    function showStatus(text, type = 'success', target = 'save-status') {
        const status = el(target);
        status.textContent = text;
        status.className = 'status ' + type;
        status.hidden = false;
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
        value('sub-size', settings.subSize);
        const bottom = settings.subBottom === 'auto' ? defaults.subBottom : settings.subBottom;
        value('sub-bottom', bottom);
        value('sub-opacity', settings.subBgOpacity);
        value('sub-color', settings.subColor || '#00ffff');
        el('color-auto').checked = !settings.subColor;
        el('sub-color').disabled = !settings.subColor;
        el('sub-locked').checked = settings.subLocked;
        value('sub-delay', settings.subDelay);
        el('size-value').textContent = settings.subSize + ' px';
        el('bottom-value').textContent = settings.subTop !== 'auto' ? message('subtitle_position_free') : settings.subBottom + '%';
        el('opacity-value').textContent = settings.subBgOpacity + '%';
        const preview = el('preview-text');
        preview.style.fontSize = settings.subSize + 'px';
        preview.style.color = settings.subColor || '#00ffff';
        preview.style.backgroundColor = 'rgba(0, 0, 0, ' + settings.subBgOpacity / 100 + ')';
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

    /** Canonicalizes a chat API base URL. Args: value. Returns: string. Raises: Error for invalid URLs. */
    function normalizeApiUrl(value) {
        let url;
        try { url = new URL(value.trim()); } catch (_) { throw new Error(message('validation_api_url')); }
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || !url.hostname) {
            throw new Error(message('validation_api_url'));
        }
        const pathname = url.pathname.replace(/\/+$/, '');
        url.pathname = pathname.endsWith('/chat/completions') ? pathname : pathname + '/chat/completions';
        url.hash = '';
        return url.href;
    }

    const styleSaver = CRSettings.createStyleSaver(patch => {
        Object.assign(savedSettings, patch);
        showStatus(message('style_saved'), 'success', 'style-status');
    }, (error, patch) => {
        const pending = styleSaver.pending();
        Object.keys(patch).forEach(key => {
            if (!(key in pending) && settings[key] === patch[key]) settings[key] = savedSettings[key];
        });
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
        if (Object.keys(changed).length) styleSaver.queue(changed, immediate);
        else if (immediate) styleSaver.flush();
    }

    /** Binds a numeric style field. Args: id, key, min, max, integer. Returns: void. */
    function bindStyleNumber(id, key, min, max, integer = true) {
        el(id).addEventListener('input', () => {
            try {
                const patch = { [key]: readNumber(id, min, max, integer) };
                if (key === 'subBottom') Object.assign(patch, { subTop: 'auto', subLeft: '0', subWidth: '100%' });
                saveStyle(patch);
            } catch (error) { showStatus(error.message, 'error', 'style-status'); }
        });
        el(id).addEventListener('change', () => styleSaver.flush());
        el(id).addEventListener('blur', () => { styleSaver.flush(); renderStyle(true); });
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
    el('engine-select').addEventListener('change', updateVisibility);
    el('rpm-limit-toggle').addEventListener('change', updateVisibility);
    el('preload-whole').addEventListener('change', updateVisibility);
    window.addEventListener('pagehide', () => styleSaver.flush());
    window.addEventListener('blur', () => styleSaver.flush());

    /** Restores the translation save button. Returns: void. */
    function finishSave() {
        saveButton.disabled = false;
        saveButton.textContent = message('save_button');
    }

    saveButton.addEventListener('click', () => {
        if (!loaded) return;
        styleSaver.flush();
        let patch;
        try {
            patch = {
                secondLang: el('lang-select').value, transMode: el('mode-select').value,
                transEngine: el('engine-select').value, apiUrl: el('api-url').value.trim(),
                aiModel: el('ai-model').value.trim(), apiKey: el('api-key').value.trim(),
                batchSize: readNumber('batch-size', 1, 50), concurrency: readNumber('concurrency', 1, 10),
                preloadSeconds: readNumber('preload-seconds', 10, 600), preloadWholeEpisode: el('preload-whole').checked,
                rpmValue: readNumber('rpm-value', 1, 1000), reasoningEnabled: el('reasoning-toggle').checked,
                streaming: el('streaming-toggle').checked, autoRepairEnabled: el('autorepair-toggle').checked,
                rpmLimitEnabled: el('rpm-limit-toggle').checked
            };
            if (patch.transEngine === 'custom_llm') {
                patch.apiUrl = normalizeApiUrl(patch.apiUrl);
                if (!patch.aiModel) { el('ai-model').focus(); throw new Error(message('validation_model')); }
            }
        } catch (error) { showStatus(error.message, 'error'); return; }
        saveButton.disabled = true;
        saveButton.textContent = message('saving');
        try {
            chrome.storage.local.set(patch, () => {
                const error = chrome.runtime.lastError;
                if (error) { showStatus(message('save_failed') + ' ' + error.message, 'error'); finishSave(); return; }
                settings = CRSettings.normalize({ ...settings, ...patch });
                el('api-url').value = patch.apiUrl;
                showStatus(message('settings_saved_live'));
                finishSave();
            });
        } catch (error) { showStatus(message('save_failed') + ' ' + error.message, 'error'); finishSave(); }
    });

    saveButton.disabled = true;
    el('style-controls').disabled = true;
    try {
        chrome.storage.local.get(defaults, stored => {
            const error = chrome.runtime.lastError;
            if (error) { showStatus(message('settings_load_failed') + ' ' + error.message, 'error'); return; }
            settings = CRSettings.normalize(stored);
            savedSettings = { ...settings };
            const values = { 'lang-select': 'secondLang', 'mode-select': 'transMode', 'engine-select': 'transEngine', 'api-url': 'apiUrl', 'ai-model': 'aiModel', 'api-key': 'apiKey', 'batch-size': 'batchSize', concurrency: 'concurrency', 'rpm-value': 'rpmValue', 'preload-seconds': 'preloadSeconds' };
            const toggles = { 'reasoning-toggle': 'reasoningEnabled', 'streaming-toggle': 'streaming', 'autorepair-toggle': 'autoRepairEnabled', 'rpm-limit-toggle': 'rpmLimitEnabled', 'preload-whole': 'preloadWholeEpisode' };
            Object.entries(values).forEach(([id, key]) => { el(id).value = settings[key]; });
            Object.entries(toggles).forEach(([id, key]) => { el(id).checked = settings[key]; });
            loaded = true;
            el('style-controls').disabled = false;
            finishSave(); renderStyle(); updateVisibility();
        });
    } catch (error) { showStatus(message('settings_load_failed') + ' ' + error.message, 'error'); }

    chrome.storage.onChanged.addListener((changes, area) => {
        if (area !== 'local' || !loaded) return;
        let styleChanged = false;
        const pending = styleSaver.pending();
        styleKeys.forEach(key => {
            if (!changes[key]) return;
            const value = changes[key].newValue === undefined ? defaults[key] : changes[key].newValue;
            savedSettings[key] = value;
            if (!(key in pending) && settings[key] !== value) { settings[key] = value; styleChanged = true; }
        });
        if (styleChanged) { settings = CRSettings.normalize(settings); renderStyle(); }
    });
});
