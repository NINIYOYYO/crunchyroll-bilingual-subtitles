import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

function harness(options = {}) {
    const frames = new Map(), writes = [], dispatchedEvents = [];
    const timers = new Map(), observers = [], trace = [], allNodes = [];
    let frameId = 0, timerId = 0;
    class Node {
        constructor(tag = 'div') {
            allNodes.push(this);
            this.tagName = tag; this.children = []; this.events = new Map(); this.attrs = new Map();
            this.dataset = {}; this.hidden = false; this.textContent = ''; this.value = ''; this.checked = false;
            const classes = new Set();
            this.classList = {
                toggle: (name, force) => {
                    if (force === undefined) { if (classes.has(name)) { classes.delete(name); return false; } classes.add(name); return true; }
                    if (force) classes.add(name); else classes.delete(name);
                    return Boolean(force);
                },
                contains: name => classes.has(name)
            };
            const properties = new Map();
            this.style = { setProperty: (k, v) => { trace.push('write'); properties.set(k, v); }, getPropertyValue: k => properties.get(k) || '' };
        }
        setAttribute(k, v) { this.attrs.set(k, v); if (k === 'id') this.id = v; }
        getAttribute(k) { return this.attrs.get(k); }
        appendChild(child) { child.remove(); this.children.push(child); child.parentNode = this; return child; }
        remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(child => child !== this); this.parentNode = null; }
        contains(node) { return node === this || this.children.some(child => child.contains(node)); }
        addEventListener(name, fn) { if (!this.events.has(name)) this.events.set(name, new Set()); this.events.get(name).add(fn); }
        removeEventListener(name, fn) { this.events.get(name)?.delete(fn); }
        focus() { document.activeElement = this; }
        setPointerCapture(id) { this.pointer = id; }
        hasPointerCapture(id) { return this.pointer === id; }
        releasePointerCapture() { this.pointer = null; }
        emit(name, props = {}) {
            const event = { target: this, button: 0, pointerId: 1, isPrimary: true, clientX: 500, clientY: 500, stopPropagation() {}, preventDefault() {}, ...props };
            [...(this.events.get(name) || [])].forEach(fn => fn(event));
        }
        getBoundingClientRect() { trace.push('read'); return this.rect || { left: 0, top: 0, width: 1000, height: 600 }; }
    }
    const document = new Node(), window = new Node();
    window.dispatchEvent = event => { dispatchedEvents.push(event); return true; };
    document.createElement = tag => new Node(tag);
    document.getElementById = id => {
        const find = node => node.id === id ? node : node.children.map(find).find(Boolean);
        return find(document) || null;
    };
    const player = new Node(); player.clientWidth = 1000; document.appendChild(player);
    const container = new Node(); container.id = 'my-cr-dual-sub-container'; player.appendChild(container);
    const text = new Node(); text.id = 'my-cr-dual-sub-text';
    text.rect = { left: 300, top: 480, width: 400, height: 60 }; container.appendChild(text);
    const chrome = { i18n: { getMessage: () => '' }, runtime: { id: 'test-extension' }, storage: { local: { set: (patch, callback) => { writes.push(patch); callback?.(); } } } };
    const context = vm.createContext({ document, window, chrome, console,
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        setTimeout: fn => { const id = ++timerId; timers.set(id, fn); return id; },
        clearTimeout: id => timers.delete(id),
        getComputedStyle: () => ({ position: options.playerPosition || 'relative' }),
        requestAnimationFrame: fn => { const id = ++frameId; frames.set(id, fn); return id; },
        cancelAnimationFrame: id => frames.delete(id), ResizeObserver: class {
            constructor(callback) { this.callback = callback; observers.push(this); }
            observe() { this.active = true; }
            disconnect() { this.active = false; }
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
    for (const name of ['settings.js', 'subtitle-ui.js']) vm.runInContext(fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8'), context);
    const settings = context.CRSettings.normalize();
    context.CRSubtitleUI.setup(player, settings, false);
    const flush = () => { for (const [id, fn] of [...frames]) { if (frames.delete(id)) fn(); } };
    flush();
    return { context, chrome, document, window, player, container, text, writes, dispatchedEvents, settings, flush, trace,
        coordinator, hosted, openCalls, unregistered, observers, allNodes,
        flushTimers() { for (const [id, fn] of [...timers]) { if (timers.delete(id)) fn(); } },
        resize() { observers.filter(item => item.active).forEach(item => item.callback()); },
        pendingFrames: () => frames.size,
        pending: () => frames.size + timers.size,
        get: id => document.getElementById(id) };
}

test('a click or movement under the drag threshold never changes subtitle position', () => {
    const h = harness();
    const previous = h.container.style.getPropertyValue('--cr-sub-left');
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 503, clientY: 502 }); h.text.emit('pointerup');
    h.flush();
    assert.equal(h.container.style.getPropertyValue('--cr-sub-left'), previous);
    assert.equal(h.container.style.getPropertyValue('--cr-sub-width'), '100%');
    assert.equal(h.writes.length, 0);
});

test('dragging starts at the visible text bounds and stays within the player', () => {
    const h = harness();
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 520, clientY: 490 }); h.flush();
    assert.equal(h.container.style.getPropertyValue('--cr-sub-left'), '32%');
    h.text.emit('pointerup', { clientX: 5000, clientY: -1000 });
    assert.equal(h.writes[0].subLeft, '60%');
    assert.equal(h.writes[0].subTop, '0%');
    assert.equal(h.writes[0].subWidth, 'auto');
});

test('locked subtitles ignore dragging and position reset preserves style', () => {
    const h = harness();
    h.context.CRSubtitleUI.apply({ ...h.settings, subLocked: true, subSize: 40, subColor: '#123456', subBottom: 30 }, false);
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 900 }); h.text.emit('pointerup'); h.flush();
    assert.equal(h.writes.length, 0);
    h.get('cr-reset-position-btn').emit('click');
    assert.equal(h.writes[0].subSize, undefined);
    assert.equal(h.text.style.getPropertyValue('--cr-sub-size'), '40px');
    assert.equal(h.text.style.getPropertyValue('--cr-sub-color'), '#123456');
});

test('style controls preview immediately, persist after debounce, and automatic color tracks source', () => {
    const h = harness();
    h.get('cr-range-size').value = '60'; h.get('cr-range-size').emit('input');
    assert.equal(h.writes.length, 0);
    assert.equal(h.text.style.getPropertyValue('--cr-sub-size'), '60px');
    h.flushTimers();
    assert.equal(h.writes[0].subSize, 60);
    h.context.CRSubtitleUI.apply({ ...h.settings, subColor: '#123456' }, true);
    h.get('cr-auto-color-btn').emit('click');
    assert.equal(h.text.style.getPropertyValue('--cr-sub-color'), '#00ffff');
});

test('style controls do not access missing storage after extension reload', () => {
    const h = harness();
    h.chrome.storage = undefined;
    h.chrome.runtime.id = undefined;
    h.get('cr-range-size').value = '40';
    assert.doesNotThrow(() => h.get('cr-range-size').emit('input'));
    assert.equal(h.writes.length, 0);
    assert.equal(h.text.style.getPropertyValue('--cr-sub-size'), '26px');
});

test('panel closes with Escape and its controls reattach to replacement players', () => {
    const h = harness();
    h.get('cr-inplayer-btn').emit('click'); assert.equal(h.get('cr-inplayer-panel').hidden, false);
    h.document.emit('keydown', { key: 'Escape' }); assert.equal(h.get('cr-inplayer-panel').hidden, true);
    const nextPlayer = h.document.createElement('div'); h.document.appendChild(nextPlayer);
    nextPlayer.appendChild(h.container);
    h.context.CRSubtitleUI.setup(nextPlayer, h.settings, false);
    assert.equal(h.get('cr-inplayer-controls-wrapper').parentNode, nextPlayer);
    h.context.CRSubtitleUI.remove();
    assert.equal(h.get('cr-inplayer-controls-wrapper'), null);
    assert.equal(h.text.events.get('pointerdown').size, 0);
});

test('continuous slider preview merges storage writes and unchanged echoes do not touch layout', () => {
    const h = harness();
    h.trace.length = 0;
    for (let value = 0; value < 60; value++) {
        h.get('cr-range-opacity').value = String(value);
        h.get('cr-range-opacity').emit('input');
        h.flush();
    }
    assert.equal(h.writes.length, 0);
    assert.equal(h.trace.filter(item => item === 'read').length, 0, 'opacity cannot change text dimensions');
    h.get('cr-range-opacity').emit('change'); h.flushTimers();
    assert.deepEqual(JSON.parse(JSON.stringify(h.writes)), [{ subBgOpacity: 59 }]);
    h.trace.length = 0;
    h.context.CRSubtitleUI.apply({ ...h.settings, subBgOpacity: 59 });
    h.flush();
    assert.deepEqual(h.trace, [], 'the storage echo must not reapply unchanged styles');
});

test('pending local styles survive stale external snapshots and flush on removal', () => {
    const h = harness();
    h.get('cr-range-size').value = '42'; h.get('cr-range-size').emit('input');
    h.context.CRSubtitleUI.apply({ ...h.settings, subBgOpacity: 20 });
    assert.equal(h.text.style.getPropertyValue('--cr-sub-size'), '42px');
    h.context.CRSubtitleUI.remove(); h.flushTimers();
    assert.equal(h.writes.length, 1);
    assert.equal(h.writes[0].subSize, 42);
});

test('dragging reads geometry once before writes and merges resize measurements into its frame', () => {
    const h = harness();
    h.text.emit('pointerdown');
    h.text.emit('pointermove', { clientX: 540 });
    h.resize(); h.resize();
    h.trace.length = 0;
    h.flush();
    assert.equal(h.trace.filter(item => item === 'read').length, 2);
    const firstWrite = h.trace.indexOf('write');
    assert.ok(firstWrite >= 2);
    assert.equal(h.trace.slice(firstWrite).includes('read'), false, 'no layout read may follow a style write in the drag frame');
    assert.equal(h.pendingFrames(), 0);
});

test('cancelled dragging restores the saved position and resize work stops after disposal', () => {
    const h = harness();
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 540 }); h.flush();
    assert.equal(h.container.style.getPropertyValue('--cr-sub-width'), 'auto');
    h.text.emit('pointercancel');
    assert.equal(h.container.style.getPropertyValue('--cr-sub-width'), '100%');
    assert.equal(h.container.style.getPropertyValue('--cr-sub-left'), '0');
    h.resize(); h.resize();
    assert.equal(h.pendingFrames(), 1);
    h.context.CRSubtitleUI.remove();
    h.trace.length = 0; h.flush(); h.resize(); h.flush();
    assert.deepEqual(h.trace, []);
    assert.equal(h.writes.length, 0);
});

test('hosted appearance hides legacy controls and repeated setup preserves its section and focus', () => {
    const h = harness({ hosted: true });
    const wrapper = h.get('cr-inplayer-controls-wrapper'), panel = h.get('cr-inplayer-panel');
    const entry = h.hosted.get('appearance'), toggle = h.get('cr-inplayer-btn');
    assert.equal(toggle.hidden, true);
    assert.equal(panel.children[0].hidden, true);
    assert.equal(panel.getAttribute('role'), 'group');
    assert.equal(wrapper.parentNode, entry.section);
    h.text.focus(); h.coordinator.setOpen('appearance', true);
    assert.equal(h.document.activeElement, h.text, 'the coordinator owns opening focus');
    h.get('cr-range-size').focus();
    for (let i = 0; i < 10; i++) h.context.CRSubtitleUI.setup(h.player, h.settings, false);
    h.flush();
    assert.equal(wrapper.parentNode, entry.section);
    assert.equal(h.document.activeElement, h.get('cr-range-size'));
    assert.equal(panel.hidden, false);
    assert.deepEqual(h.openCalls, [['appearance', true]]);
    toggle.emit('click'); assert.equal(panel.hidden, false, 'the hidden legacy toggle is inert');
    const nextPlayer = h.document.createElement('div'); h.document.appendChild(nextPlayer);
    nextPlayer.appendChild(h.container);
    h.context.CRSubtitleUI.setup(nextPlayer, h.settings, false); h.flush();
    assert.equal(wrapper.parentNode, entry.section);
    assert.equal(entry.section.parentNode, nextPlayer);
    assert.equal(panel.hidden, false);
});

test('hosted appearance delegates Escape and outside-pointer dismissal to its coordinator', () => {
    const h = harness({ hosted: true }); h.coordinator.setOpen('appearance', true);
    let prevented = 0, stopped = 0;
    h.document.emit('keydown', { key: 'Escape', target: h.get('cr-range-size'),
        preventDefault() { prevented++; }, stopPropagation() { stopped++; } });
    h.document.emit('pointerdown', { target: h.player });
    assert.equal(h.get('cr-inplayer-panel').hidden, false);
    assert.equal(prevented, 0); assert.equal(stopped, 0);
    h.coordinator.setOpen('appearance', false);
    assert.equal(h.get('cr-inplayer-panel').hidden, true);
});

test('closing hosted appearance flushes styles without interrupting subtitle dragging', () => {
    const h = harness({ hosted: true }); h.coordinator.setOpen('appearance', true);
    h.get('cr-range-size').value = '42'; h.get('cr-range-size').emit('input'); h.flush();
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 520, clientY: 490 }); h.flush();
    assert.equal(h.writes.length, 0);
    h.coordinator.setOpen('appearance', false);
    assert.equal(h.writes.length, 1); assert.equal(h.writes[0].subSize, 42);
    assert.equal(h.text.hasPointerCapture(1), true);
    assert.equal(h.text.events.get('pointerdown').size, 1);
    assert.ok(h.observers.some(observer => observer.active), 'text bounds still track player resizing');
    h.text.emit('pointermove', { clientX: 550, clientY: 480 }); h.flush();
    assert.equal(h.container.style.getPropertyValue('--cr-sub-left'), '35%');
    h.text.emit('pointerup', { clientX: 550, clientY: 480 });
    assert.equal(h.writes.at(-1).subLeft, '35%');
    assert.equal(h.writes.at(-1).subWidth, 'auto');
});

test('removing hosted appearance unregisters once and disposes listeners, observers and queued work', () => {
    const h = harness({ hosted: true }); h.coordinator.setOpen('appearance', true);
    h.get('cr-range-size').value = '44'; h.get('cr-range-size').emit('input');
    h.text.emit('pointerdown'); h.text.emit('pointermove', { clientX: 550 });
    h.context.CRSubtitleUI.remove(); h.context.CRSubtitleUI.remove();
    assert.deepEqual(h.unregistered, ['appearance']);
    assert.equal(h.hosted.size, 0); assert.equal(h.get('cr-inplayer-controls-wrapper'), null);
    assert.equal(h.writes.length, 1); assert.equal(h.writes[0].subSize, 44);
    assert.equal(h.text.hasPointerCapture(1), false);
    assert.equal(h.pending(), 0);
    assert.ok(h.observers.every(observer => !observer.active));
    assert.ok(h.allNodes.every(node => [...node.events.values()].every(handlers => handlers.size === 0)));
    h.trace.length = 0; h.resize(); h.window.emit('resize'); h.flush(); h.flushTimers();
    assert.deepEqual(h.trace, []); assert.equal(h.pending(), 0);
});

test('sub-pixel drag offsets snap to 0% without scientific notation and format to 2 decimals', () => {
    const h = harness();
    h.text.rect = { left: 1e-14, top: 5.526e-16, width: 400, height: 60 };
    h.text.emit('pointerdown', { clientX: 500, clientY: 500 });
    h.text.emit('pointermove', { clientX: 500, clientY: 500 });
    h.text.emit('pointermove', { clientX: 508, clientY: 500 });
    h.flush();
    h.text.emit('pointerup', { clientX: 508, clientY: 500 });
    assert.equal(h.writes[0].subTop, '0%');
    assert.equal(h.writes[0].subLeft, '0.8%');
    assert.doesNotMatch(h.writes[0].subTop, /e/i);
    assert.doesNotMatch(h.writes[0].subLeft, /e/i);
});

test('delay slider dispatches immediate CR_SUBTITLE_DELAY_PREVIEW before storage debounce', () => {
    const h = harness();
    const delay = h.get('cr-range-delay');
    delay.value = '1.4';
    delay.emit('input');
    assert.equal(h.writes.length, 0, 'storage write remains debounced');
    assert.equal(h.dispatchedEvents.length, 1);
    assert.equal(h.dispatchedEvents[0].type, 'CR_SUBTITLE_DELAY_PREVIEW');
    assert.deepEqual(JSON.parse(JSON.stringify(h.dispatchedEvents[0].detail)), { subDelay: 1.4 });
});

test('locked subtitles apply pointer-events-none class and content.css enforces RTL plaintext bidi', () => {
    const h = harness({ playerPosition: 'static' });
    assert.equal(h.player.style.position, 'relative');
    h.context.CRSubtitleUI.apply({ ...h.settings, subLocked: true }, false);
    assert.equal(h.text.dataset.crLocked, 'true');
    assert.equal(h.container.classList.contains('cr-dual-sub-locked'), true);
    h.player.style.position = 'absolute';
    h.context.CRSubtitleUI.remove();
    assert.equal(h.player.style.position, 'absolute', 'must not clobber host inline position updates');
    const css = fs.readFileSync(new URL('../content.css', import.meta.url), 'utf8');
    assert.match(css, /unicode-bidi:\s*plaintext\s*!important/);
    assert.match(css, /cr-dual-sub-locked[\s\S]*pointer-events:\s*none\s*!important/);
});
