import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../subtitle-tools.js', import.meta.url), 'utf8');

/** Build a deterministic DOM/clock around the actual tools source. Args: options. Returns: test harness. */
function harness(options = {}) {
    let now = 0, timerId = 0, frameId = 0;
    const timers = new Map(), frames = new Map(), observers = [], copies = [], seeks = [], allNodes = [];
    const reads = { history: 0, status: 0 };
    let geometryReads = 0, styleWrites = 0;
    class Node {
        constructor(tag = 'div') {
            allNodes.push(this);
            this.tagName = tag; this.children = []; this.parentNode = null; this.events = new Map();
            this.attributes = new Map(); this.dataset = {}; this._text = ''; this.hidden = false;
            this.disabled = false; this.value = ''; this.clientWidth = 1000; this.clientHeight = 600;
            const properties = new Map();
            this.style = { setProperty: (key, value) => { styleWrites++; properties.set(key, value); }, getPropertyValue: key => properties.get(key) || '' };
        }
        setAttribute(key, value) {
            this.attributes.set(key, value);
            if (key === 'id') this.id = value;
            if (key === 'class') this.className = value;
            if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, char) => char.toUpperCase())] = value;
        }
        getAttribute(key) { return this.attributes.get(key); }
        set textContent(value) { this._text = String(value); this.replaceChildren(); }
        get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
        set innerHTML(_) { throw new Error('HTML insertion is not allowed'); }
        appendChild(child) { child.remove(); this.children.push(child); child.parentNode = this; return child; }
        replaceChildren(...children) { this.children.slice().forEach(child => child.remove()); children.forEach(child => this.appendChild(child)); }
        remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; }
        contains(node) { return node === this || this.children.some(child => child.contains(node)); }
        addEventListener(name, handler) { if (!this.events.has(name)) this.events.set(name, new Set()); this.events.get(name).add(handler); }
        removeEventListener(name, handler) { this.events.get(name)?.delete(handler); }
        focus() { document.activeElement = this; }
        emit(name, props = {}) {
            if (name === 'click' && this.disabled) return;
            const event = { target: this, stopPropagation() {}, preventDefault() {}, ...props };
            [...(this.events.get(name) || [])].forEach(handler => handler(event));
        }
    }
    const document = new Node('document'), window = new Node('window');
    document.createElement = tag => new Node(tag);
    document.getElementById = id => {
        const find = node => node.id === id ? node : node.children.map(find).find(Boolean);
        return find(document) || null;
    };
    const player = new Node(); document.appendChild(player);
    Object.defineProperties(player, {
        clientWidth: { get() { geometryReads++; return 1000; } },
        clientHeight: { get() { geometryReads++; return 600; } }
    });
    const state = {
        history: Array.from({ length: 123 }, (_, id) => ({ id, start: id * 10, end: id * 10 + 2,
            source: `Source ${id}`, translation: `Translation ${id}`, isAI: true })),
        status: { phase: 'translating', queued: 20, active: 2, completed: 40, total: 123, cacheHits: 9, canRetry: true },
        retry: options.retry || (() => ({ success: true })), clear: options.clear || (() => ({ success: true }))
    };
    let retries = 0, clears = 0;
    const callbacks = {
        getHistory() { reads.history++; return state.history; },
        getStatus() { reads.status++; return state.status; },
        onSeek(seconds) { seeks.push(seconds); },
        onRetryCurrent() { retries++; return state.retry(); },
        onClearCache() { clears++; return state.clear(); }
    };
    const context = vm.createContext({ document, window, console, chrome: { i18n: { getMessage: () => '' } },
        navigator: { clipboard: { writeText: async text => { if (options.copyError) throw new Error('Denied'); copies.push(text); } } },
        getComputedStyle: () => ({ position: 'relative' }),
        setTimeout: (callback, ms) => { const id = ++timerId; timers.set(id, { at: now + ms, callback }); return id; },
        clearTimeout: id => timers.delete(id),
        requestAnimationFrame: callback => { const id = ++frameId; frames.set(id, callback); return id; },
        cancelAnimationFrame: id => frames.delete(id),
        ResizeObserver: class {
            constructor(callback) { this.callback = callback; this.targets = new Set(); observers.push(this); }
            observe(target) { this.targets.add(target); }
            disconnect() { this.targets.clear(); }
        }
    });
    const hosted = new Map(), openCalls = [], unregistered = [];
    const coordinator = {
        register(nextPlayer, key, config) {
            let entry = hosted.get(key);
            const fresh = !entry;
            if (!entry) {
                entry = { section: new Node('section'), open: false };
                hosted.set(key, entry);
            }
            entry.config = config;
            config.element.dataset.crHosted = 'true';
            if (entry.section.parentNode !== nextPlayer) nextPlayer.appendChild(entry.section);
            if (config.element.parentNode !== entry.section) entry.section.appendChild(config.element);
            if (fresh) { entry.section.hidden = true; config.setOpen(false); }
        },
        unregister(key) {
            unregistered.push(key);
            const entry = hosted.get(key);
            if (!entry) return;
            entry.config.setOpen(false); entry.section.remove(); hosted.delete(key);
        },
        setOpen(key, open) {
            const entry = hosted.get(key);
            if (entry.open === open) return;
            entry.open = open; entry.section.hidden = !open;
            openCalls.push([key, open]); entry.config.setOpen(open);
        }
    };
    if (options.hosted) context.CRPlayerControls = coordinator;
    vm.runInContext(source, context);
    context.CRSubtitleTools.setup(player, callbacks);
    return { context, document, window, player, callbacks, state, reads, copies, seeks, observers,
        coordinator, hosted, openCalls, unregistered, allNodes,
        get geometryReads() { return geometryReads; }, get styleWrites() { return styleWrites; },
        get: id => document.getElementById(id),
        open() {
            if (options.hosted) coordinator.setOpen('history', !hosted.get('history').open);
            else document.getElementById('cr-tools-toggle').emit('click');
        },
        rows: () => document.getElementById('cr-tools-history').children,
        get retries() { return retries; }, get clears() { return clears; },
        pending: () => timers.size + frames.size,
        advance(ms) {
            now += ms;
            for (const [id, timer] of [...timers]) { if (timer.at <= now && timers.delete(id)) timer.callback(); }
        },
        flushFrames() { for (const [id, callback] of [...frames]) { if (frames.delete(id)) callback(); } },
        resize() { observers.filter(observer => observer.targets.size).forEach(observer => observer.callback()); }
    };
}

/** Settle async UI actions. Args: none. Returns: Promise<void>. */
async function settle() { for (let i = 0; i < 10; i++) await Promise.resolve(); }

test('closed tools are lazy and perform no status/history reads or scheduled work', () => {
    const h = harness();
    assert.equal(h.get('cr-translation-tools-panel'), null);
    for (let i = 0; i < 100; i++) h.context.CRSubtitleTools.refresh();
    h.window.emit('resize'); h.advance(10000);
    assert.deepEqual(h.reads, { history: 0, status: 0 });
    assert.equal(h.pending(), 0);
    h.open();
    assert.deepEqual(h.reads, { history: 1, status: 1 });
    assert.equal(h.document.activeElement.getAttribute('aria-label'), 'Close translation tools');
    assert.equal(h.get('cr-tools-toggle').getAttribute('aria-expanded'), 'true');
    for (let i = 0; i < 50; i++) h.context.CRSubtitleTools.refresh();
    h.advance(149); assert.equal(h.reads.history, 1);
    h.advance(1); assert.equal(h.reads.history, 2);
    h.state.status.retryAfterMs = 5000;
    h.context.CRSubtitleTools.refresh(); h.advance(150);
    h.document.emit('keydown', { key: 'Escape' });
    assert.equal(h.get('cr-translation-tools-panel').hidden, true);
    assert.equal(h.document.activeElement, h.get('cr-tools-toggle'));
    assert.equal(h.pending(), 0);
    const reads = { ...h.reads };
    h.resize(); h.advance(10000); h.context.CRSubtitleTools.refresh();
    assert.deepEqual(h.reads, reads);
});

test('history renders at most 50 rows and search covers original and translated text', () => {
    const h = harness();
    h.state.history[57].source = 'Needle ORIGINAL'; h.state.history[88].translation = '独特译文';
    h.open(); assert.equal(h.rows().length, 50);
    h.get('cr-tools-next').emit('click'); assert.equal(h.rows()[0].children[0].dataset.crToolsId, '50');
    h.get('cr-tools-next').emit('click'); assert.equal(h.rows().length, 23);
    assert.equal(h.get('cr-tools-next').disabled, true);
    assert.match(h.get('cr-tools-page').textContent, /Page 3 of 3/);
    for (const value of ['n', 'need', 'needle']) { h.get('cr-tools-search').value = value; h.get('cr-tools-search').emit('input'); }
    h.advance(149); assert.equal(h.rows().length, 23);
    h.advance(1); assert.equal(h.rows().length, 1);
    assert.equal(h.rows()[0].children[0].dataset.crToolsId, '57');
    assert.match(h.get('cr-tools-page').textContent, /Page 1 of 1/);
    h.get('cr-tools-search').value = '独特'; h.get('cr-tools-search').emit('input'); h.advance(150);
    assert.equal(h.rows()[0].children[0].dataset.crToolsId, '88');
    h.get('cr-tools-search').value = 'not present'; h.get('cr-tools-search').emit('input'); h.advance(150);
    assert.equal(h.rows().length, 0);
    assert.match(h.get('cr-translation-tools-panel').textContent, /No subtitles match/);
});

test('row seeking uses raw subtitle time and copying preserves literal original/translation text', async () => {
    const h = harness();
    h.state.history = [{ id: 7, start: 125.5, end: 129, source: '<img src=x onerror=alert(1)>', translation: '译文', isAI: true }];
    h.open();
    const [seek, copy] = h.rows()[0].children;
    seek.emit('click'); assert.deepEqual(h.seeks, [125.5]);
    assert.match(seek.textContent, /<img src=x onerror=alert\(1\)>/);
    copy.emit('click'); await settle();
    assert.deepEqual(h.copies, ['02:05 – 02:09\n<img src=x onerror=alert(1)>\n译文']);
    assert.deepEqual(h.seeks, [125.5]);
    assert.equal(h.get('cr-tools-feedback').textContent, 'Subtitle copied.');
});

test('status exposes queue/rate limit/error/cache information and disables unavailable retry', () => {
    const h = harness();
    h.state.status = { phase: 'rate_limited', queued: 8, active: 1, completed: 7, total: 20, retryAfterMs: 2500,
        cacheHits: 4, error: '<script>provider error</script>', canRetry: false };
    h.open();
    const text = h.get('cr-translation-tools-panel').textContent;
    assert.match(text, /Waiting for rate limit/);
    assert.match(text, /7 \/ 20 translated · 1 active · 8 queued/);
    assert.match(text, /Loaded from cache: 4/);
    assert.match(text, /Retry in 3s/);
    assert.match(text, /<script>provider error<\/script>/);
    assert.equal(h.get('cr-tools-retry').disabled, true);
    h.get('cr-tools-retry').emit('click'); assert.equal(h.retries, 0);
    const historyReads = h.reads.history;
    h.state.status.retryAfterMs = 1500; h.advance(1000);
    assert.match(h.get('cr-translation-tools-panel').textContent, /Retry in 2s/);
    assert.equal(h.reads.history, historyReads, 'countdown updates must not scan the history');
    h.open(); assert.equal(h.pending(), 0);
});

test('frequent updates cannot starve the throttled render', () => {
    const h = harness(); h.open();
    for (let tick = 0; tick < 10; tick++) {
        h.context.CRSubtitleTools.refresh();
        h.advance(100);
    }
    assert.ok(h.reads.status >= 5, 'updates every 100ms must still render during the burst');
    assert.ok(h.reads.status <= 7, 'the burst must be coalesced rather than rendered every time');
});

test('retry and cache clear report async results without dropping the current history', async () => {
    let finishRetry;
    const h = harness({ retry: () => new Promise(resolve => { finishRetry = resolve; }) });
    h.open(); h.get('cr-tools-retry').emit('click'); h.get('cr-tools-retry').emit('click');
    assert.equal(h.retries, 1);
    assert.equal(h.get('cr-tools-retry').disabled, true);
    assert.equal(h.get('cr-tools-feedback').textContent, 'Working…');
    finishRetry({ success: true }); await settle();
    assert.match(h.get('cr-tools-feedback').textContent, /queued for translation/);
    h.advance(150); assert.equal(h.get('cr-tools-retry').disabled, false);
    h.get('cr-tools-clear-cache').emit('click'); await settle(); h.advance(150);
    assert.equal(h.clears, 1);
    assert.equal(h.rows().length, 50);
    assert.equal(h.get('cr-tools-feedback').textContent, 'Translation cache cleared. Current subtitles are kept.');
    h.state.clear = () => ({ success: false, error: 'Storage unavailable' });
    h.get('cr-tools-clear-cache').emit('click'); await settle();
    assert.equal(h.get('cr-tools-feedback').textContent, 'Storage unavailable');
    assert.equal(h.get('cr-tools-feedback').dataset.error, 'true');
});

test('copy failure is visible and stale action completion after removal cannot recreate UI', async () => {
    const h = harness({ copyError: true }); h.open();
    h.rows()[0].children[1].emit('click'); await settle();
    assert.equal(h.get('cr-tools-feedback').textContent, 'Could not copy the subtitle.');
    let complete;
    h.state.clear = () => new Promise(resolve => { complete = resolve; });
    h.get('cr-tools-clear-cache').emit('click');
    h.context.CRSubtitleTools.remove(); complete({ success: true }); await settle();
    assert.equal(h.get('cr-translation-tools'), null);
    assert.equal(h.pending(), 0);
});

test('setup is idempotent, remount preserves open/search state, and remove disposes everything', () => {
    const h = harness(); h.open();
    h.get('cr-tools-search').value = 'Source 1'; h.get('cr-tools-search').emit('input'); h.advance(150);
    const reads = { ...h.reads }, panel = h.get('cr-translation-tools-panel'), toggle = h.get('cr-tools-toggle');
    h.context.CRSubtitleTools.setup(h.player, h.callbacks);
    assert.equal(h.pending(), 0); assert.deepEqual(h.reads, reads);
    const nextPlayer = h.document.createElement('div'); nextPlayer.clientWidth = 600; nextPlayer.clientHeight = 300; h.document.appendChild(nextPlayer);
    h.context.CRSubtitleTools.setup(nextPlayer, h.callbacks);
    assert.equal(h.get('cr-translation-tools').parentNode, nextPlayer);
    assert.equal(h.get('cr-translation-tools-panel'), panel); assert.equal(panel.hidden, false);
    assert.equal(h.get('cr-tools-search').value, 'Source 1');
    assert.equal(h.get('cr-translation-tools').style.getPropertyValue('--cr-tools-max-height'), '228px');
    h.get('cr-translation-tools').remove(); h.context.CRSubtitleTools.setup(nextPlayer, h.callbacks);
    assert.equal(h.get('cr-translation-tools').parentNode, nextPlayer);
    h.resize(); h.context.CRSubtitleTools.remove(); h.flushFrames(); h.advance(1000);
    assert.equal(h.get('cr-translation-tools'), null); assert.equal(h.pending(), 0);
    assert.equal(toggle.events.get('click').size, 0);
    assert.ok([...h.document.events.values()].every(set => set.size === 0));
    assert.ok(h.observers.every(observer => observer.targets.size === 0));
});

test('history refresh preserves the focused row action and avoids rebuilding unchanged pages', () => {
    const h = harness(); h.open();
    const copy = h.rows()[0].children[1]; copy.focus();
    h.context.CRSubtitleTools.refresh(); h.advance(150);
    assert.equal(h.rows()[0].children[1], copy);
    h.state.history[0].translation = 'Updated translation';
    h.context.CRSubtitleTools.refresh(); h.advance(150);
    assert.notEqual(h.rows()[0].children[1], copy);
    assert.equal(h.document.activeElement, h.rows()[0].children[1]);
    h.document.emit('pointerdown', { target: h.player });
    assert.equal(h.get('cr-translation-tools-panel').hidden, true);
});

test('hosted tools remain lazy, hide legacy controls and leave opening focus to the coordinator', () => {
    const h = harness({ hosted: true });
    const wrapper = h.get('cr-translation-tools'), toggle = h.get('cr-tools-toggle');
    assert.equal(wrapper.parentNode, h.hosted.get('history').section);
    assert.equal(toggle.hidden, true);
    assert.equal(h.get('cr-translation-tools-panel'), null);
    toggle.emit('click'); h.context.CRSubtitleTools.refresh(); h.window.emit('resize');
    assert.equal(h.get('cr-translation-tools-panel'), null);
    assert.deepEqual(h.reads, { history: 0, status: 0 }); assert.equal(h.pending(), 0);
    h.player.focus(); h.open();
    const panel = h.get('cr-translation-tools-panel');
    assert.equal(panel.children[0].hidden, true); assert.equal(panel.getAttribute('role'), 'group');
    assert.equal(h.document.activeElement, h.player);
    assert.equal(panel.hidden, false); assert.equal(toggle.getAttribute('aria-expanded'), 'true');
    assert.deepEqual(h.reads, { history: 1, status: 1 });
    assert.equal(h.geometryReads, 0); assert.equal(h.styleWrites, 0);
});

test('repeated hosted setup retains the section, row focus and history without scheduling work', () => {
    const h = harness({ hosted: true }); h.open();
    const wrapper = h.get('cr-translation-tools'), section = h.hosted.get('history').section;
    const copy = h.rows()[0].children[1], reads = { ...h.reads };
    copy.focus();
    for (let i = 0; i < 10; i++) {
        h.context.CRSubtitleTools.setup(h.player, h.callbacks);
        h.window.emit('resize'); h.resize(); h.flushFrames(); h.advance(1000);
    }
    assert.equal(wrapper.parentNode, section); assert.equal(section.parentNode, h.player);
    assert.equal(h.rows()[0].children[1], copy); assert.equal(h.document.activeElement, copy);
    assert.deepEqual(h.reads, reads); assert.deepEqual(h.openCalls, [['history', true]]);
    assert.equal(h.geometryReads, 0); assert.equal(h.styleWrites, 0); assert.equal(h.pending(), 0);
    wrapper.remove(); h.context.CRSubtitleTools.setup(h.player, h.callbacks);
    assert.equal(wrapper.parentNode, section); assert.deepEqual(h.reads, reads);
    assert.equal(h.document.activeElement, copy); assert.equal(h.pending(), 0);
});

test('hosted tools delegate dismissal and coordinator close stops refresh, countdown and measurements', () => {
    const h = harness({ hosted: true }); h.state.status.retryAfterMs = 5000; h.open();
    h.context.CRSubtitleTools.refresh(); h.window.emit('resize');
    assert.equal(h.pending(), 2, 'one countdown and one pending refresh are active');
    let prevented = 0, stopped = 0;
    h.document.emit('keydown', { key: 'Escape', target: h.get('cr-tools-search'),
        preventDefault() { prevented++; }, stopPropagation() { stopped++; } });
    h.document.emit('pointerdown', { target: h.player });
    assert.equal(h.get('cr-translation-tools-panel').hidden, false);
    assert.equal(prevented, 0); assert.equal(stopped, 0);
    const reads = { ...h.reads };
    h.coordinator.setOpen('history', false);
    assert.equal(h.get('cr-translation-tools-panel').hidden, true); assert.equal(h.pending(), 0);
    h.window.emit('resize'); h.resize(); h.flushFrames(); h.advance(10000); h.context.CRSubtitleTools.refresh();
    assert.deepEqual(h.reads, reads); assert.equal(h.pending(), 0);
    assert.equal(h.geometryReads, 0); assert.equal(h.styleWrites, 0);
    assert.ok(h.observers.every(observer => observer.targets.size === 0));
});

test('hosted player replacement preserves search and delegates wrapper placement', () => {
    const h = harness({ hosted: true }); h.open();
    h.get('cr-tools-search').value = 'Source 1'; h.get('cr-tools-search').emit('input'); h.advance(150);
    const wrapper = h.get('cr-translation-tools'), section = h.hosted.get('history').section;
    const panel = h.get('cr-translation-tools-panel'), search = h.get('cr-tools-search'); search.focus();
    const nextPlayer = h.document.createElement('div'); h.document.appendChild(nextPlayer);
    h.context.CRSubtitleTools.setup(nextPlayer, h.callbacks); h.advance(150);
    assert.equal(wrapper.parentNode, section); assert.equal(section.parentNode, nextPlayer);
    assert.equal(h.get('cr-translation-tools-panel'), panel); assert.equal(panel.hidden, false);
    assert.equal(search.value, 'Source 1'); assert.equal(h.document.activeElement, search);
    assert.equal(h.rows().length, 34); assert.equal(h.pending(), 0);
});

test('removing hosted tools unregisters and disposes every listener and pending asynchronous update', async () => {
    let complete;
    const h = harness({ hosted: true, retry: () => new Promise(resolve => { complete = resolve; }) });
    h.state.status.retryAfterMs = 5000; h.open();
    for (let i = 0; i < 10; i++) h.context.CRSubtitleTools.setup(h.player, h.callbacks);
    const retry = h.get('cr-tools-retry'), copy = h.rows()[0].children[1];
    retry.emit('click'); assert.equal(h.retries, 1);
    h.context.CRSubtitleTools.refresh();
    h.context.CRSubtitleTools.remove(); h.context.CRSubtitleTools.remove();
    assert.deepEqual(h.unregistered, ['history']); assert.equal(h.hosted.size, 0);
    assert.equal(h.get('cr-translation-tools'), null); assert.equal(h.pending(), 0);
    assert.ok(h.observers.every(observer => observer.targets.size === 0));
    assert.ok(h.allNodes.every(node => [...node.events.values()].every(handlers => handlers.size === 0)));
    complete({ success: true }); await settle();
    retry.emit('click'); copy.emit('click'); h.window.emit('resize'); h.resize(); h.advance(10000); h.flushFrames();
    assert.equal(h.retries, 1); assert.deepEqual(h.copies, []); assert.equal(h.pending(), 0);
    assert.equal(h.get('cr-translation-tools'), null);
});
