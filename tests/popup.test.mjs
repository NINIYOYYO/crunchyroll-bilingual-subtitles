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
        elements.set(match[1], {
            get value() { return value; }, set value(next) { value = String(next); this.valueAssignments = (this.valueAssignments || 0) + 1; },
            checked: false, disabled: false, hidden: false, textContent: '', style: {}, options: [], handlers: {},
            addEventListener(event, handler) { this.handlers[event] = handler; },
            setAttribute(name, next) { this[name] = next; },
            focus() { this.focused = true; sandbox.document.activeElement = this; }
        });
    }
    for (const match of html.matchAll(/<select id="([^"]+)"[^>]*>([\s\S]*?)<\/select>/g)) {
        elements.get(match[1]).options = [...match[2].matchAll(/<option value="([^"]+)">([^<]*)<\/option>/g)]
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
        i18n: { getMessage: key => key },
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
            addEventListener(event, handler) { if (event === 'DOMContentLoaded') ready = handler; },
            getElementById(id) { assert.ok(elements.has(id), 'Missing HTML element: ' + id); return elements.get(id); }
        }
    };
    vm.createContext(sandbox);
    vm.runInContext(settingsSource, sandbox, { filename: 'settings.js' });
    vm.runInContext(popupSource, sandbox, { filename: 'popup.js' });
    ready();
    return {
        elements, writes, stored, reloads, defaults: sandbox.CRSettings.DEFAULTS, normalize: sandbox.CRSettings.normalize,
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
