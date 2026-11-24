import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const read = path => fs.readFileSync(new URL(path, import.meta.url), 'utf8');
const html = read('../popup.html');
const popupSource = read('../popup.js');
const settingsSource = read('../settings.js');

/** Loads actual popup/settings source with controls from the actual HTML. Args: options. Returns: test harness. */
function createPopup(options = {}) {
    const elements = new Map();
    const timers = new Map(), windowHandlers = {}, pendingWrites = [];
    let timerId = 0;
    for (const match of html.matchAll(/\bid="([^"]+)"/g)) {
        assert.ok(!elements.has(match[1]), 'HTML IDs must be unique');
        let value = '';
        const node = {
            get value() { return value; },
            set value(next) {
                const candidate = String(next);
                if (this.isSelect) {
                    value = this.options.some(option => option.value === candidate) ? candidate : '';
                } else {
                    value = candidate;
                }
                this.valueAssignments = (this.valueAssignments || 0) + 1;
            },
            isSelect: false, checked: false, disabled: false, hidden: false, textContent: '', style: {}, dataset: {},
            options: [], handlers: {},
            addEventListener(event, handler) { this.handlers[event] = handler; },
            setAttribute(name, next) { this[name] = next; },
            focus() { this.focused = true; sandbox.document.activeElement = this; }
        };
        elements.set(match[1], node);
    }
    for (const match of html.matchAll(/<select id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
        const select = elements.get(match[1]);
        select.isSelect = true;
        select.options = [...match[2].matchAll(/<option\s+value="([^"]+)"[^>]*>([^<]*)<\/option>/g)]
            .map(option => ({ value: option[1], textContent: option[2] }));
    }
    let ready;
    let changed;
    const writes = [];
    const reloads = [];
    const stored = { ...options.stored };
    const runtime = {};
    const chrome = {
        runtime,
        i18n: {
            getMessage: key => (options.messages && key in options.messages ? options.messages[key] : key),
            getUILanguage: () => options.uiLanguage || 'en-US'
        },
        ...(options.permissions ? { permissions: options.permissions } : {}),
        storage: {
            local: {
                get(defaults, callback) {
                    if (options.loadError) runtime.lastError = { message: options.loadError };
                    callback({ ...defaults, ...stored });
                    delete runtime.lastError;
                },
                set(patch, callback) {
                    writes.push(JSON.parse(JSON.stringify(patch)));
                    if (options.saveThrows) throw new Error('write exception');
                    const complete = () => {
                        if (options.saveError) runtime.lastError = { message: options.saveError };
                        else {
                            Object.assign(stored, patch);
                            changed?.(Object.fromEntries(Object.entries(patch).map(([key, newValue]) => [key, { newValue }])), 'local');
                        }
                        callback();
                        delete runtime.lastError;
                    };
                    if (options.deferWrites) pendingWrites.push(complete);
                    else complete();
                }
            },
            onChanged: { addListener(handler) { changed = handler; } }
        },
        tabs: {
            query(_query, callback) {
                if (options.queryError) runtime.lastError = { message: options.queryError };
                callback(options.tabs ?? [{ id: 9, url: 'https://www.crunchyroll.com/watch/episode' }]);
                delete runtime.lastError;
            },
            reload(id, callback) {
                reloads.push(id);
                if (options.reloadError) runtime.lastError = { message: options.reloadError };
                callback();
                delete runtime.lastError;
            }
        }
    };
    const sandbox = {
        URL, console, chrome,
        setTimeout(fn) { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout(id) { timers.delete(id); },
        window: { addEventListener: (name, handler) => { windowHandlers[name] = handler; } },
        document: {
            activeElement: null,
            documentElement: { dir: '' },
            addEventListener(event, handler) { if (event === 'DOMContentLoaded') ready = handler; },
            getElementById(id) { assert.ok(elements.has(id), 'Missing HTML element: ' + id); return elements.get(id); }
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(settingsSource, sandbox, { filename: 'settings.js' });
    vm.runInContext(popupSource, sandbox, { filename: 'popup.js' });
    ready();
    return {
        elements, writes, stored, reloads, sandbox, defaults: sandbox.CRSettings.DEFAULTS, normalize: sandbox.CRSettings.normalize,
        supportedLangs: sandbox.CRSettings.SUPPORTED_SECOND_LANGS,
        el: id => elements.get(id),
        fire(id, event = 'click') {
            if (event === 'blur') sandbox.document.activeElement = null;
            elements.get(id).handlers[event]({ target: elements.get(id) });
        },
        fireWindow(name) { windowHandlers[name](); },
        flushTimers() { for (const [id, fn] of [...timers]) { if (timers.delete(id)) fn(); } },
        completeWrites() { while (pendingWrites.length) pendingWrites.shift()(); },
        changeStorage(patch) {
            Object.assign(stored, patch);
            changed(Object.fromEntries(Object.entries(patch).map(([key, value]) => [key, { newValue: value }])), 'local');
        }
    };
}

test('popup uses shared defaults and loads settings.js before popup.js', () => {
    const p = createPopup();
    assert.equal(p.el('api-url').value, p.defaults.apiUrl);
    assert.equal(p.el('ai-model').value, p.defaults.aiModel);
    assert.equal(p.el('sub-size').value, String(p.defaults.subSize));
    assert.ok(html.indexOf('src="settings.js"') < html.indexOf('src="popup.js"'));
});

test('invalid batch, concurrency and RPM values never reach storage or reload', () => {
    for (const [id, values] of Object.entries({ 'batch-size': ['-1', '0', '51', '1.5', '', 'abc'], concurrency: ['-2', '0', '11', '2.5'], 'rpm-value': ['-1', '0', '1001', '1.5'], 'preload-seconds': ['9', '601', '10.5', ''] })) {
        for (const value of values) {
            const p = createPopup();
            if (id === 'rpm-value') {
                p.el('rpm-limit-toggle').checked = true;
                p.fire('rpm-limit-toggle', 'change');
            }
            p.el(id).value = value;
            p.fire('save-btn');
            assert.equal(p.writes.length, 0, `${id}=${value}`);
            assert.equal(p.reloads.length, 0);
            assert.equal(p.el('save-btn').disabled, false);
            assert.equal(p.el('save-status').className, 'status error');
        }
    }
});

test('custom API validation rejects invalid schemes, credentials and an empty model', () => {
    for (const url of ['', 'no-url', 'javascript:alert(1)', 'file:///tmp/api', 'https://name:secret@example.com/v1']) {
        const p = createPopup();
        p.el('api-url').value = url;
        p.fire('save-btn');
        assert.equal(p.writes.length, 0, url);
    }
    const p = createPopup();
    p.el('ai-model').value = '  ';
    p.fire('save-btn');
    assert.equal(p.writes.length, 0);
    assert.equal(p.el('save-status').textContent, 'validation_model');
});

test('API base URLs are completed exactly once while queries are preserved', () => {
    for (const [input, expected] of [
        [' https://api.example.com/v1/ ', 'https://api.example.com/v1/chat/completions'],
        ['http://localhost:8080', 'http://localhost:8080/chat/completions'],
        ['https://api.example.com/v1/chat/completions/', 'https://api.example.com/v1/chat/completions'],
        ['https://api.example.com/v1/chat/completions?api-version=1', 'https://api.example.com/v1/chat/completions?api-version=1']
    ]) {
        const p = createPopup();
        p.el('api-url').value = input;
        p.fire('save-btn');
        assert.equal(p.writes[0].apiUrl, expected);
        assert.equal(p.el('api-url').value, expected);
        assert.deepEqual(p.reloads, []);
        assert.equal(p.el('save-btn').disabled, false);
    }
});

test('Google selection does not require a custom endpoint or model', () => {
    const p = createPopup();
    p.el('engine-select').value = 'google';
    p.el('api-url').value = '';
    p.el('ai-model').value = '';
    p.fire('save-btn');
    assert.equal(p.writes.length, 1);
    assert.equal(p.writes[0].transEngine, 'google');
});

test('translation save applies live without reloading any tab, including Crunchyroll', () => {
    for (const tabs of [[], [{ id: 1 }], [{ id: 1, url: 'https://www.crunchyroll.com/watch/episode' }], [{ id: 1, url: 'https://example.com' }]]) {
        const p = createPopup({ tabs });
        p.fire('save-btn');
        assert.equal(p.writes.length, 1);
        assert.equal(p.reloads.length, 0);
        assert.equal(p.el('save-btn').disabled, false);
        assert.equal(p.el('save-status').textContent, 'settings_saved_live');
    }
});

test('storage failures surface an error and restore the save button', () => {
    for (const options of [{ saveError: 'quota' }, { saveThrows: true }]) {
        const p = createPopup(options);
        p.fire('save-btn');
        assert.equal(p.el('save-btn').disabled, false);
        assert.equal(p.el('save-status').className, 'status error');
    }
});

test('style changes save only their keys without page reload or translation overwrite', () => {
    const p = createPopup({ stored: { apiKey: 'keep-me', subTop: '120px', subLeft: '42px', subWidth: 'auto' } });
    p.el('sub-size').value = '40';
    p.fire('sub-size', 'input');
    p.flushTimers();
    assert.deepEqual(p.writes[0], { subSize: 40 });
    assert.equal(p.stored.apiKey, 'keep-me');
    assert.equal(p.stored.subTop, '120px');
    p.el('sub-bottom').value = '0';
    p.fire('sub-bottom', 'input');
    p.flushTimers();
    assert.deepEqual(p.writes[1], { subBottom: 0, subTop: 'auto', subLeft: '0', subWidth: '100%' });
    p.el('sub-opacity').value = '0';
    p.fire('sub-opacity', 'input');
    p.flushTimers();
    assert.equal(p.stored.subBgOpacity, 0);
    p.el('sub-delay').value = '-1.5';
    p.fire('sub-delay', 'input');
    p.flushTimers();
    assert.equal(p.stored.subDelay, -1.5);
    p.el('sub-locked').checked = true;
    p.fire('sub-locked', 'change');
    assert.equal(p.stored.subLocked, true);
    assert.deepEqual(p.reloads, []);
});

test('invalid style values are not persisted; failed writes restore the displayed saved value', () => {
    const p = createPopup();
    for (const [id, value] of [['sub-delay', '-11'], ['sub-size', '61'], ['sub-opacity', '-1']]) {
        p.el(id).value = value;
        p.fire(id, 'input');
    }
    assert.equal(p.writes.length, 0);
    const failed = createPopup({ saveError: 'quota' });
    failed.el('sub-size').value = '40';
    failed.fire('sub-size', 'input');
    failed.flushTimers();
    assert.equal(failed.el('sub-size').value, '26');
    assert.equal(failed.el('style-status').className, 'status error');
});

test('color auto, external style changes, and style reset preserve translation settings', () => {
    const p = createPopup({ stored: { apiKey: 'secret', transEngine: 'google', subColor: '#ff0000' } });
    p.el('color-auto').checked = true;
    p.fire('color-auto', 'change');
    assert.equal(p.stored.subColor, '');
    assert.equal(p.el('sub-color').disabled, true);
    p.changeStorage({ subSize: 44, subBottom: 'auto', subTop: '12px', subDelay: 2 });
    assert.equal(p.el('sub-size').value, '44');
    assert.equal(p.el('sub-delay').value, '2');
    assert.equal(p.el('bottom-value').textContent, 'subtitle_position_free');
    assert.notEqual(p.el('preview-position').style.bottom, 'NaN%');
    p.fire('reset-style-btn');
    assert.equal(p.stored.subSize, p.defaults.subSize);
    assert.equal(p.stored.subDelay, 0);
    assert.equal(p.stored.apiKey, 'secret');
    assert.equal(p.stored.transEngine, 'google');
    assert.equal(p.reloads.length, 0);
    assert.ok(p.writes.every(write => !Object.hasOwn(write, 'apiKey')));
});

test('initial read failure prevents overwriting existing settings', () => {
    const p = createPopup({ loadError: 'unavailable' });
    p.fire('save-btn');
    assert.equal(p.writes.length, 0);
    assert.equal(p.el('save-btn').disabled, true);
    assert.equal(p.el('save-status').className, 'status error');
});

test('old OpenRouter default migrates while custom model identifiers are preserved', () => {
    const p = createPopup({ stored: { aiModel: 'nemotron-3-super-120b-a12b:free' } });
    assert.equal(p.el('ai-model').value, 'nvidia/nemotron-3-super-120b-a12b:free');
    p.fire('save-btn');
    assert.equal(p.stored.aiModel, p.defaults.aiModel);
    const custom = createPopup({ stored: { apiUrl: 'http://localhost:8080/v1', aiModel: 'nemotron-3-super-120b-a12b:free' } });
    assert.equal(custom.el('ai-model').value, 'nemotron-3-super-120b-a12b:free');
});

test('preload defaults are bounded and whole-episode translation is explicit', () => {
    const p = createPopup();
    assert.equal(p.el('preload-seconds').value, '60');
    assert.equal(p.el('preload-whole').checked, false);
    assert.equal(p.normalize({ preloadSeconds: 2 }).preloadSeconds, 10);
    assert.equal(p.normalize({ preloadSeconds: 999 }).preloadSeconds, 600);
    assert.equal(p.normalize({ preloadWholeEpisode: 'true' }).preloadWholeEpisode, false);
    p.el('preload-whole').checked = true;
    p.fire('preload-whole', 'change');
    assert.equal(p.el('preload-seconds').disabled, true);
    p.fire('save-btn');
    assert.equal(p.stored.preloadWholeEpisode, true);
    assert.equal(p.reloads.length, 0);
});

test('decimal editing retains unfinished input through previews and storage echoes', () => {
    const p = createPopup();
    p.el('sub-delay').focus();
    for (const value of ['1', '1.', '1.5']) {
        p.el('sub-delay').value = value;
        const assignments = p.el('sub-delay').valueAssignments;
        p.fire('sub-delay', 'input');
        assert.equal(p.el('sub-delay').valueAssignments, assignments, 'editing must not assign value and reset the caret');
        assert.equal(p.el('sub-delay').value, value);
    }
    assert.equal(p.writes.length, 0);
    p.fire('sub-delay', 'change');
    assert.equal(p.stored.subDelay, 1.5);
    assert.equal(p.el('sub-delay').value, '1.5');
    p.fire('sub-delay', 'blur');
    assert.equal(p.writes.length, 1);
});

test('rapid style inputs coalesce and blur or closing the popup flushes the final value', () => {
    const p = createPopup();
    for (let value = 0; value < 60; value++) {
        p.el('sub-opacity').value = String(value);
        p.fire('sub-opacity', 'input');
    }
    assert.equal(p.writes.length, 0);
    assert.equal(p.el('preview-text').style.backgroundColor, 'rgba(0, 0, 0, 0.59)');
    p.fire('sub-opacity', 'blur');
    p.flushTimers();
    assert.deepEqual(p.writes, [{ subBgOpacity: 59 }]);
    p.el('sub-size').value = '44';
    p.fire('sub-size', 'input');
    p.fireWindow('pagehide');
    assert.equal(p.stored.subSize, 44);
});

test('older asynchronous storage echoes do not overwrite a newer local style edit', () => {
    const p = createPopup({ deferWrites: true });
    p.el('sub-size').value = '30'; p.fire('sub-size', 'input'); p.flushTimers();
    p.el('sub-size').value = '40'; p.fire('sub-size', 'input'); p.fire('sub-size', 'change');
    assert.equal(p.writes.length, 1, 'writes must remain serialized');
    p.completeWrites();
    assert.equal(p.el('sub-size').value, '40');
    assert.equal(p.stored.subSize, 40);
    assert.equal(p.writes.length, 2);
});

test('hidden rpm-value and disabled preload-seconds never deadlock saving and preserve valid saved values', () => {
    const p = createPopup({ stored: { rpmValue: 35, preloadSeconds: 90 } });
    p.el('rpm-limit-toggle').checked = false;
    p.fire('rpm-limit-toggle', 'change');
    p.el('rpm-value').value = '';
    p.el('preload-whole').checked = true;
    p.fire('preload-whole', 'change');
    p.el('preload-seconds').value = '5';
    p.fire('save-btn');
    assert.equal(p.writes.length, 1);
    assert.equal(p.writes[0].rpmValue, 35);
    assert.equal(p.writes[0].preloadSeconds, 90);
    assert.equal(p.writes[0].preloadWholeEpisode, true);
    assert.ok(Number.isFinite(p.writes[0].crSettingsSavedAt));
});

test('lang_none is selectable, unknown secondLang falls back safely, and select mock mirrors real DOM', () => {
    const p = createPopup({ stored: { secondLang: 'xx-INVALID' } });
    assert.ok(p.supportedLangs.includes('none'));
    assert.equal(p.el('lang-select').value, 'zh-CN');
    p.el('lang-select').value = 'nonexistent-locale';
    assert.equal(p.el('lang-select').value, '', 'real <select> clears value for unknown option');
    p.fire('save-btn');
    assert.equal(p.writes[0].secondLang, 'zh-CN');
    p.el('lang-select').value = 'none';
    assert.equal(p.el('lang-select').value, 'none');
    p.fire('save-btn');
    assert.equal(p.writes[1].secondLang, 'none');
});

test('Google engine save preserves existing or default apiUrl and aiModel instead of overwriting with empty strings', () => {
    const p = createPopup({ stored: { apiUrl: 'https://custom.example.com/v1/chat/completions', aiModel: 'my-model' } });
    p.el('engine-select').value = 'google';
    p.fire('engine-select', 'change');
    p.el('api-url').value = '';
    p.el('ai-model').value = '';
    p.fire('save-btn');
    assert.equal(p.writes.length, 1);
    assert.equal(p.writes[0].transEngine, 'google');
    assert.equal(p.writes[0].apiUrl, 'https://custom.example.com/v1/chat/completions');
    assert.equal(p.writes[0].aiModel, 'my-model');
});

test('custom LLM API URL enforces HTTPS for remote hosts and IPv6 loopback while allowing localhost/127.0.0.1 and explicit endpoint paths', () => {
    for (const url of ['http://api.example.com/v1', 'http://[::1]:8080/v1']) {
        const insecure = createPopup();
        insecure.el('api-url').value = url;
        insecure.fire('save-btn');
        assert.equal(insecure.writes.length, 0, url);
        assert.equal(insecure.el('save-status').className, 'status error');
        assert.equal(insecure.el('save-status').textContent, 'error_insecure_api_url');
    }

    for (const [input, expected] of [
        ['http://localhost:8080/v1', 'http://localhost:8080/v1/chat/completions'],
        ['http://127.0.0.1:8080/v1', 'http://127.0.0.1:8080/v1/chat/completions'],
        ['https://api.openai.com/v1/responses', 'https://api.openai.com/v1/responses'],
        ['https://api.anthropic.com/v1/messages', 'https://api.anthropic.com/v1/messages'],
        ['https://api.example.com/v1/completions', 'https://api.example.com/v1/completions'],
        ['https://api.example.com/v1/generate', 'https://api.example.com/v1/generate']
    ]) {
        const p = createPopup();
        p.el('api-url').value = input;
        p.fire('save-btn');
        assert.equal(p.writes.length, 1, input);
        assert.equal(p.writes[0].apiUrl, expected);
    }
});

test('custom non-OpenRouter endpoints synchronously call permissions.request inside the click gesture before saving', async () => {
    const calls = [];
    let pendingDeniedCallback;
    const denied = createPopup({
        permissions: {
            contains() { throw new Error('must not await permissions.contains before request'); },
            request(details, cb) { calls.push(['request', details]); pendingDeniedCallback = cb; }
        }
    });
    denied.el('api-url').value = 'https://api.deepseek.com/v1';
    denied.fire('save-btn');
    // Request must have been invoked synchronously inside the click handler to preserve Chrome user gesture.
    assert.deepEqual(JSON.parse(JSON.stringify(calls)), [
        ['request', { origins: ['https://api.deepseek.com/*'] }]
    ]);
    pendingDeniedCallback(false);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(denied.writes.length, 0);
    assert.equal(denied.el('save-btn').disabled, false);
    assert.equal(denied.el('save-status').textContent, 'error_host_permission_denied');

    const grantedCalls = [];
    let pendingGrantedCallback;
    const granted = createPopup({
        permissions: {
            contains() { throw new Error('must not await permissions.contains before request'); },
            request(details, cb) { grantedCalls.push(['request', details]); pendingGrantedCallback = cb; }
        }
    });
    granted.el('api-url').value = 'https://api.deepseek.com/v1';
    granted.fire('save-btn');
    assert.deepEqual(JSON.parse(JSON.stringify(grantedCalls)), [
        ['request', { origins: ['https://api.deepseek.com/*'] }]
    ]);
    pendingGrantedCallback(true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(granted.writes.length, 1);
    assert.equal(granted.writes[0].apiUrl, 'https://api.deepseek.com/v1/chat/completions');
    assert.ok(Number.isFinite(granted.writes[0].crSettingsSavedAt));

    const openRouterCalls = [];
    const openRouter = createPopup({
        permissions: {
            request(details, cb) { openRouterCalls.push(details); cb(false); }
        }
    });
    openRouter.fire('save-btn');
    assert.equal(openRouterCalls.length, 0);
    assert.equal(openRouter.writes.length, 1);
});

test('RTL direction initializes from bidi_dir or UI language, and coordinate invariants prevent auto%', () => {
    const rtlBidi = createPopup({ messages: { '@@bidi_dir': 'rtl' } });
    assert.equal(rtlBidi.sandbox.document.documentElement.dir, 'rtl');
    const rtlLang = createPopup({ messages: { '@@bidi_dir': '' }, uiLanguage: 'ar-SA' });
    assert.equal(rtlLang.sandbox.document.documentElement.dir, 'rtl');

    const normalizedSci = rtlBidi.normalize({ subTop: '9.21e-17%', subLeft: '1.4e-15%', subBottom: 'auto', subWidth: 'auto' });
    assert.equal(normalizedSci.subTop, '0%');
    assert.equal(normalizedSci.subLeft, '0%');

    const normalizedAuto = rtlBidi.normalize({ subTop: 'auto', subBottom: 'auto', subWidth: 'auto' });
    assert.equal(normalizedAuto.subBottom, 10);

    const p = createPopup({ stored: { subTop: 'auto', subBottom: 'auto' } });
    assert.notEqual(p.el('bottom-value').textContent, 'auto%');
});

test('automatic color preview tracks mode/engine, transient delay sign avoids false errors, and storage.onChanged syncs translation fields', () => {
    const p = createPopup({ stored: { transMode: 'native', transEngine: 'custom_llm', subColor: '' } });
    assert.equal(p.el('preview-text').style.color, '#ffff00');
    p.el('mode-select').value = 'force_ai';
    p.fire('mode-select', 'change');
    assert.equal(p.el('preview-text').style.color, '#00ffff');
    p.el('engine-select').value = 'google';
    p.fire('engine-select', 'change');
    assert.equal(p.el('preview-text').style.color, '#55ff55');

    p.el('sub-delay').focus();
    p.el('sub-delay').value = '-';
    p.fire('sub-delay', 'input');
    assert.notEqual(p.el('style-status').className, 'status error');
    p.el('sub-delay').value = '-15';
    p.fire('sub-delay', 'input');
    assert.equal(p.el('style-status').className, 'status error');
    p.el('sub-delay').value = '0';
    p.fire('sub-delay', 'input');
    assert.equal(p.el('style-status').hidden, true);

    p.changeStorage({ secondLang: 'ja-JP', batchSize: 25, transEngine: 'custom_llm', subSize: 999 });
    assert.equal(p.el('lang-select').value, 'ja-JP');
    assert.equal(p.el('batch-size').value, '25');
    assert.equal(p.el('sub-size').value, '60');
});
