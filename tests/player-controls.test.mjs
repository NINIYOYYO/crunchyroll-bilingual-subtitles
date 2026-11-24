import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';

const source = fs.readFileSync(new URL('../player-controls.js', import.meta.url), 'utf8');
const css = fs.readFileSync(new URL('../player-controls.css', import.meta.url), 'utf8');

/** Load the real coordinator in a deterministic native-player DOM. Args: options. Returns: harness. */
function harness(options = {}) {
    const mutationObservers = [], resizeObservers = [], frames = new Map();
    let nextFrame = 0, geometryReads = 0, styleReads = 0, scans = 0;
    class Node {
        constructor(tag = 'div', namespaceURI = 'http://www.w3.org/1999/xhtml') {
            this.tagName = tag; this.namespaceURI = namespaceURI; this.nodeType = 1;
            this.children = []; this.parentNode = null; this.events = new Map(); this.attributes = new Map();
            this.dataset = {}; this.style = {}; this.computed = {}; this.hidden = false; this.tabIndex = 0;
            this.clientWidth = 0; this.clientHeight = 0; this._text = '';
            this.rect = { left: 0, top: 0, width: 100, height: 40 };
        }
        get parentElement() { return this.parentNode?.nodeType === 1 ? this.parentNode : null; }
        get lastElementChild() { return this.children.at(-1) || null; }
        get nextSibling() { return this.parentNode?.children[this.parentNode.children.indexOf(this) + 1] || null; }
        get nextElementSibling() { return this.nextSibling; }
        get isConnected() { return document.contains(this); }
        setAttribute(key, value) {
            this.attributes.set(key, String(value));
            if (key === 'id') this.id = value;
            if (key === 'tabindex') this.tabIndex = Number(value);
        }
        getAttribute(key) { return this.attributes.get(key) ?? null; }
        hasAttribute(key) { return this.attributes.has(key); }
        removeAttribute(key) { this.attributes.delete(key); }
        appendChild(child) { child.remove(); this.children.push(child); child.parentNode = this; return child; }
        insertBefore(child, reference) {
            if (reference === null || reference === undefined) return this.appendChild(child);
            if (reference.parentNode !== this) throw new Error('Reference must be a direct child.');
            if (child === reference) return child;
            child.remove(); this.children.splice(this.children.indexOf(reference), 0, child); child.parentNode = this; return child;
        }
        remove() { if (this.parentNode) this.parentNode.children = this.parentNode.children.filter(node => node !== this); this.parentNode = null; }
        contains(node) { return node === this || this.children.some(child => child.contains(node)); }
        set textContent(value) { this._text = String(value); this.children.slice().forEach(child => child.remove()); }
        get textContent() { return this._text + this.children.map(child => child.textContent).join(''); }
        set innerHTML(_) { throw new Error('Use safe DOM nodes, including SVG namespace construction.'); }
        matches(selector) {
            return selector.split(',').some(part => {
                const match = part.trim().match(/^\[data-testid=["']([^"']+)["']\]$/);
                return Boolean(match && this.getAttribute('data-testid') === match[1]);
            });
        }
        querySelector(selector) {
            scans++;
            const find = node => node.children.map(child => child.matches(selector) ? child : find(child)).find(Boolean);
            return find(this) || null;
        }
        getBoundingClientRect() { geometryReads++; return { ...this.rect, right: this.rect.left + this.rect.width, bottom: this.rect.top + this.rect.height }; }
        addEventListener(type, callback) { if (!this.events.has(type)) this.events.set(type, new Set()); this.events.get(type).add(callback); }
        removeEventListener(type, callback) { this.events.get(type)?.delete(callback); }
        focus() { document.activeElement = this; }
        emit(type, details = {}) {
            const event = { target: this, prevented: false, stopped: false,
                preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; }, ...details };
            [...(this.events.get(type) || [])].forEach(callback => callback(event));
            return event;
        }
    }
    const document = new Node('document'), window = new Node('window'); document.nodeType = 9;
    document.createElement = tag => new Node(tag);
    document.createElementNS = (namespace, tag) => new Node(tag, namespace);
    document.getElementById = id => {
        const find = node => node.id === id ? node : node.children.map(find).find(Boolean);
        return find(document) || null;
    };
    const player = document.appendChild(new Node());
    player.clientWidth = options.width || 1000; player.clientHeight = options.height || 600;
    player.rect = { left: 40, top: 30, width: player.clientWidth, height: player.clientHeight };
    const controlNames = ['next-episode-button', 'track-selection-button', 'playback-speed-button', 'player-settings-menu-button', 'fullscreen-button'];
    /** Build a native control with nested button/tooltip wrappers. Args: name, depth. Returns: wrapper. */
    function makeControl(name, depth = 1) {
        const wrapper = new Node(); wrapper.nativeName = name;
        let inner = wrapper;
        for (let i = 0; i < depth; i++) inner = inner.appendChild(new Node());
        const nativeButton = inner.appendChild(new Node('button'));
        nativeButton.setAttribute('data-testid', name); nativeButton.textContent = name;
        return wrapper;
    }
    /** Build the supplied native bottom-right wrapper/control structure. Args: target, names. Returns: stack. */
    function makeStack(target = player, names = options.controlNames || controlNames) {
        const native = target.appendChild(new Node()); native.setAttribute('data-testid', 'bottom-right-controls-stack');
        native.rect = { left: target.rect.left + target.clientWidth - 280, top: target.rect.top + target.clientHeight - 54, width: 260, height: 40 };
        names.forEach((name, index) => native.appendChild(makeControl(name, index % 3)));
        return native;
    }
    const initialStack = options.late ? null : makeStack();
    const context = vm.createContext({ document, window, console,
        chrome: { i18n: { getMessage: key => options.messages?.[key] || '' } },
        getComputedStyle(node) { styleReads++; return { position: node.style.position || 'static', display: 'block', visibility: 'visible', opacity: '1', ...node.computed }; },
        requestAnimationFrame(callback) { const id = ++nextFrame; frames.set(id, callback); return id; },
        cancelAnimationFrame(id) { frames.delete(id); },
        MutationObserver: class {
            constructor(callback) { this.callback = callback; this.targets = new Map(); mutationObservers.push(this); }
            observe(node, config) { this.targets.set(node, config); }
            disconnect() { this.targets.clear(); }
        },
        ResizeObserver: class {
            constructor(callback) { this.callback = callback; this.targets = new Set(); resizeObservers.push(this); }
            observe(node) { this.targets.add(node); }
            disconnect() { this.targets.clear(); }
        }
    });
    vm.runInContext(source, context);
    const appearances = [], histories = [];
    const appearance = new Node(), history = new Node(); appearance.id = 'cr-inplayer-controls-wrapper'; history.id = 'cr-translation-tools';
    const appearanceOptions = { element: appearance, setOpen: value => appearances.push(value) };
    const historyOptions = { element: history, setOpen: value => histories.push(value) };
    const api = context.CRPlayerControls;
    /** Trigger scoped structural observation without a browser clock. Args: records. Returns: void. */
    function mutate(records) {
        mutationObservers.filter(observer => [...observer.targets.values()].some(config => config.childList)).forEach(observer => observer.callback(records));
    }
    return { api, context, player, document, window, initialStack, makeStack, makeControl, controlNames, mutationObservers, resizeObservers,
        appearances, histories, appearance, history, appearanceOptions, historyOptions, mutate,
        get: id => document.getElementById(id),
        register() { api.register(player, 'appearance', appearanceOptions); api.register(player, 'history', historyOptions); },
        open() { document.getElementById('cr-subtitle-tools-button').emit('click'); },
        select(key) { document.getElementById(`cr-subtitle-menu-tab-${key}`).emit('click'); },
        frames: () => frames.size,
        flush() { for (const [id, callback] of [...frames]) { if (frames.delete(id)) callback(); } },
        counts: () => ({ geometryReads, styleReads, scans }),
        visibility() { mutationObservers.filter(observer => [...observer.targets.values()].some(config => config.attributes)).forEach(observer => observer.callback([])); },
        resize() { resizeObservers.filter(observer => observer.targets.size).forEach(observer => observer.callback()); }
    };
}

/** Return direct native wrapper order without counting querySelector work. Args: stack. Returns: Array<string>. */
function controlOrder(stack) { return stack.children.map(child => child.id || child.nativeName || 'unknown'); }

test('one safe SVG button mounts between speed and the settings wrapper in the right stack', () => {
    const h = harness(); h.register();
    const button = h.get('cr-subtitle-tools-button'), menu = h.get('cr-subtitle-menu');
    assert.deepEqual(controlOrder(h.initialStack), ['next-episode-button', 'track-selection-button', 'playback-speed-button',
        'cr-subtitle-tools-button', 'player-settings-menu-button', 'fullscreen-button']);
    assert.equal(button.nextSibling.nativeName, 'player-settings-menu-button');
    assert.equal(button.parentNode, h.initialStack, 'entry must be a sibling of the native wrapper, not nested in it');
    assert.equal(menu.parentNode, h.player); assert.equal(menu.hidden, true);
    assert.equal(button.getAttribute('aria-label'), 'Subtitle tools'); assert.equal(button.getAttribute('aria-expanded'), 'false');
    assert.equal(button.children[0].namespaceURI, 'http://www.w3.org/2000/svg');
    assert.ok(button.children[0].children.every(child => child.namespaceURI === 'http://www.w3.org/2000/svg'));
    assert.equal(button.children[0].getAttribute('stroke'), 'currentColor');
    assert.equal(h.appearance.dataset.crHosted, 'true'); assert.equal(h.history.dataset.crHosted, 'true');
    assert.equal(h.appearance.parentNode.getAttribute('role'), 'tabpanel');
    assert.deepEqual(h.appearances, [false]); assert.deepEqual(h.histories, [false]);
    assert.equal(h.frames(), 0); assert.equal(h.counts().geometryReads, 0);
    assert.ok(h.resizeObservers.every(observer => observer.targets.size === 0));
});

test('unchanged registration is a true no-op while closed and while a hosted input is focused', () => {
    const h = harness(); h.register(); const before = h.counts();
    for (let i = 0; i < 100; i++) h.register();
    assert.deepEqual(h.counts(), before); assert.deepEqual(h.appearances, [false]); assert.equal(h.frames(), 0);
    h.open(); h.flush();
    const input = h.history.appendChild(h.document.createElement('input')); h.select('history'); input.focus(); h.flush();
    const openCounts = h.counts();
    for (let i = 0; i < 100; i++) h.register();
    assert.deepEqual(h.counts(), openCounts); assert.equal(h.document.activeElement, input);
    assert.deepEqual(h.appearances, [false, true, false]); assert.deepEqual(h.histories, [false, true]);
    assert.equal(h.frames(), 0);
});

test('tabs call adapters only when visibility changes and support arrows/Home/End', () => {
    const h = harness(); h.register(); h.open();
    const appearance = h.get('cr-subtitle-menu-tab-appearance'), history = h.get('cr-subtitle-menu-tab-history');
    assert.equal(h.document.activeElement, appearance); assert.equal(appearance.tabIndex, 0); assert.equal(history.tabIndex, -1);
    const tablist = history.parentNode;
    tablist.emit('keydown', { target: appearance, key: 'ArrowRight' });
    assert.equal(h.document.activeElement, history); assert.equal(history.getAttribute('aria-selected'), 'true');
    h.select('history'); h.select('history');
    assert.deepEqual(h.histories, [false, true]); assert.deepEqual(h.appearances, [false, true, false]);
    tablist.emit('keydown', { target: history, key: 'Home' }); assert.equal(h.document.activeElement, appearance);
    tablist.emit('keydown', { target: appearance, key: 'End' }); assert.equal(h.document.activeElement, history);
    tablist.emit('keydown', { target: history, key: 'ArrowRight' }); assert.equal(h.document.activeElement, appearance);
    assert.equal(h.get('cr-subtitle-menu-page-history').hidden, true);
});

test('Escape/close restore focus and outside clicks preserve the outside action', () => {
    const h = harness(); h.register(); const button = h.get('cr-subtitle-tools-button'); button.focus(); h.open();
    const escape = h.document.emit('keydown', { key: 'Escape' });
    assert.equal(escape.prevented, true); assert.equal(escape.stopped, true); assert.equal(h.document.activeElement, button);
    assert.equal(h.get('cr-subtitle-menu').hidden, true); assert.equal(h.frames(), 0);
    h.open(); h.get('cr-subtitle-menu-close').emit('click'); assert.equal(h.document.activeElement, button);
    h.open(); const outside = h.document.appendChild(h.document.createElement('button')); outside.focus();
    h.document.emit('pointerdown', { target: outside });
    assert.equal(h.document.activeElement, outside); assert.equal(h.get('cr-subtitle-menu').hidden, true);
    const reads = h.counts(); h.window.emit('resize'); h.resize(); h.flush();
    assert.deepEqual(h.counts(), reads); assert.equal(h.frames(), 0);
});

test('missing/late/replaced native stacks never create a floating fallback or a duplicate entry', () => {
    const h = harness({ late: true }); h.register();
    assert.equal(h.get('cr-subtitle-tools-button'), null); assert.equal(h.get('cr-subtitle-menu').hidden, true);
    const stack = h.makeStack(); h.mutate([{ target: h.player, addedNodes: [stack], removedNodes: [] }]);
    const button = h.get('cr-subtitle-tools-button'); assert.equal(button.parentNode, stack);
    h.open(); h.select('history');
    stack.remove(); h.mutate([{ target: h.player, addedNodes: [], removedNodes: [stack] }]);
    assert.equal(h.get('cr-subtitle-tools-button'), null); assert.equal(h.get('cr-subtitle-menu').hidden, true);
    assert.deepEqual(h.histories, [false, true, false]); assert.equal(h.frames(), 0);
    const replacement = h.makeStack(); h.mutate([{ target: h.player, addedNodes: [replacement], removedNodes: [] }]);
    assert.equal(h.get('cr-subtitle-tools-button'), button); assert.equal(button.parentNode, replacement);
    const newNative = replacement.appendChild(h.document.createElement('button'));
    h.mutate([{ target: replacement, addedNodes: [newNative], removedNodes: [] }]);
    assert.equal(button.nextSibling.nativeName, 'player-settings-menu-button');
    assert.equal(replacement.children.filter(node => node === button).length, 1);
    assert.equal(h.get('cr-subtitle-menu').hidden, true);
});

test('right-stack placement falls back to fullscreen then append and relocates when settings arrives', () => {
    for (const hasFullscreen of [true, false]) {
        const names = ['next-episode-button', 'track-selection-button', 'playback-speed-button'];
        if (hasFullscreen) names.push('fullscreen-button');
        const h = harness({ controlNames: names }); h.register();
        const button = h.get('cr-subtitle-tools-button');
        assert.deepEqual(controlOrder(h.initialStack), [...names.slice(0, 3), 'cr-subtitle-tools-button',
            ...(hasFullscreen ? ['fullscreen-button'] : [])]);
        h.open(); h.select('history'); const calls = [...h.histories];
        const settingsWrapper = h.makeControl('player-settings-menu-button', 2);
        const fullscreen = h.initialStack.children.find(child => child.nativeName === 'fullscreen-button');
        // Insert a delayed settings wrapper before the icon to prove actual repositioning.
        h.initialStack.insertBefore(settingsWrapper, button);
        h.mutate([{ target: h.initialStack, addedNodes: [settingsWrapper], removedNodes: [] }]);
        assert.equal(button.nextSibling, settingsWrapper);
        assert.deepEqual(controlOrder(h.initialStack), ['next-episode-button', 'track-selection-button', 'playback-speed-button',
            'cr-subtitle-tools-button', 'player-settings-menu-button', ...(hasFullscreen ? ['fullscreen-button'] : [])]);
        assert.equal(settingsWrapper.nextSibling, fullscreen || null);
        assert.deepEqual(h.histories, calls); assert.equal(h.get('cr-subtitle-menu').hidden, false);
        settingsWrapper.remove();
        h.mutate([{ target: h.initialStack, addedNodes: [], removedNodes: [settingsWrapper] }]);
        assert.equal(button.nextSibling, fullscreen || null);
        assert.equal(h.initialStack.children.filter(child => child === button).length, 1);
    }
});

test('a full right-stack replacement restores native-wrapper order without duplicate icons', () => {
    const h = harness(); h.register(); const oldStack = h.initialStack, button = h.get('cr-subtitle-tools-button');
    const nextStack = h.makeStack(); oldStack.remove();
    h.mutate([{ target: h.player, addedNodes: [nextStack], removedNodes: [oldStack] }]);
    assert.equal(button.parentNode, nextStack);
    assert.deepEqual(controlOrder(nextStack), ['next-episode-button', 'track-selection-button', 'playback-speed-button',
        'cr-subtitle-tools-button', 'player-settings-menu-button', 'fullscreen-button']);
    assert.equal(oldStack.children.includes(button), false);
    h.register(); assert.equal(nextStack.children.filter(child => child === button).length, 1);
});

test('a settings button arriving inside an existing wrapper relocates the icon before that wrapper', () => {
    const h = harness({ controlNames: ['next-episode-button', 'track-selection-button', 'playback-speed-button', 'fullscreen-button'] });
    h.register(); const button = h.get('cr-subtitle-tools-button');
    const placeholder = h.document.createElement('div'); placeholder.nativeName = 'player-settings-menu-button';
    const nested = placeholder.appendChild(h.document.createElement('div'));
    h.initialStack.insertBefore(placeholder, button);
    h.mutate([{ target: h.initialStack, addedNodes: [placeholder], removedNodes: [] }]);
    assert.equal(button.nextSibling.nativeName, 'fullscreen-button', 'an empty wrapper is not a settings anchor');
    const settings = nested.appendChild(h.document.createElement('button'));
    settings.setAttribute('data-testid', 'player-settings-menu-button');
    h.mutate([{ target: nested, addedNodes: [settings], removedNodes: [] }]);
    assert.equal(button.nextSibling, placeholder);
    assert.equal(button.parentNode, h.initialStack);
    assert.deepEqual(controlOrder(h.initialStack), ['next-episode-button', 'track-selection-button', 'playback-speed-button',
        'cr-subtitle-tools-button', 'player-settings-menu-button', 'fullscreen-button']);
});

test('a left stack alone is not a fallback, and adding the right stack leaves left controls unchanged', () => {
    const h = harness({ late: true });
    const leftStack = h.player.appendChild(h.document.createElement('div'));
    leftStack.setAttribute('data-testid', 'bottom-left-controls-stack');
    const originalLeft = ['jump-backward-button', 'play-pause-button', 'jump-forward-button', 'volume-button', 'timestamp']
        .map(name => leftStack.appendChild(h.makeControl(name)));
    h.register(); assert.equal(h.get('cr-subtitle-tools-button'), null);
    const rightStack = h.makeStack();
    h.mutate([{ target: h.player, addedNodes: [rightStack], removedNodes: [] }]);
    assert.equal(h.get('cr-subtitle-tools-button').parentNode, rightStack);
    assert.deepEqual(leftStack.children, originalLeft);
});

test('React removing only the extension button or menu repairs immediately without a self-mutation loop', () => {
    const h = harness(); h.register(); h.open(); h.select('history'); h.flush();
    const button = h.get('cr-subtitle-tools-button'), menu = h.get('cr-subtitle-menu'), calls = [...h.histories];
    button.remove();
    h.mutate([{ target: h.initialStack, addedNodes: [], removedNodes: [button] }]);
    assert.equal(h.get('cr-subtitle-tools-button'), button);
    assert.equal(button.parentNode, h.initialStack, 'repair must not wait for the renderer heartbeat');
    const buttonRepair = h.counts();
    h.mutate([{ target: h.initialStack, addedNodes: [button], removedNodes: [] }]);
    assert.deepEqual(h.counts(), buttonRepair, 'the repair insertion itself must not trigger another scan');
    menu.remove();
    h.mutate([{ target: h.player, addedNodes: [], removedNodes: [menu] }]);
    assert.equal(h.get('cr-subtitle-menu'), menu); assert.equal(menu.parentNode, h.player);
    assert.equal(menu.hidden, false); assert.deepEqual(h.histories, calls);
    const menuRepair = h.counts();
    h.mutate([{ target: h.player, addedNodes: [menu], removedNodes: [] }]);
    assert.deepEqual(h.counts(), menuRepair, 'rehosting the shared dialog must not cause an observer loop');
});

test('the entry has an explicit light icon color even when the native stack inherits black', () => {
    const rule = css.match(/#cr-subtitle-tools-button\s*\{([^}]+)\}/)?.[1] || '';
    assert.match(rule, /color:\s*#fff\s*;/);
    assert.doesNotMatch(rule, /color:\s*inherit\s*;/);
    const h = harness(); h.initialStack.computed.color = 'rgb(0, 0, 0)'; h.register();
    assert.equal(h.get('cr-subtitle-tools-button').children[0].getAttribute('stroke'), 'currentColor');
});

test('native toolbar hidden semantics remove the icon from tab order without dismissing an active menu', () => {
    const h = harness(); h.register(); const button = h.get('cr-subtitle-tools-button');
    h.initialStack.setAttribute('aria-hidden', 'true'); h.visibility();
    assert.equal(button.tabIndex, -1); assert.equal(button.getAttribute('aria-hidden'), 'true');
    h.open(); assert.equal(h.get('cr-subtitle-menu').hidden, true);
    h.initialStack.removeAttribute('aria-hidden'); h.visibility(); h.open();
    h.initialStack.computed.opacity = '0'; h.player.emit('transitionend');
    assert.equal(button.tabIndex, -1); assert.equal(h.get('cr-subtitle-menu').hidden, false);
    h.document.emit('keydown', { key: 'Escape' }); assert.equal(h.document.activeElement, h.player);
    h.initialStack.computed.opacity = '1'; h.player.emit('transitionend');
    assert.equal(button.tabIndex, 0); assert.equal(button.getAttribute('aria-hidden'), 'false');
    h.initialStack.setAttribute('inert', ''); h.visibility(); assert.equal(button.tabIndex, -1);
});

test('moving the same native stack replaces its visibility ancestry without changing open tabs', () => {
    const h = harness(); h.register(); h.open(); h.select('history');
    const calls = [...h.histories], container = h.player.appendChild(h.document.createElement('div'));
    container.appendChild(h.initialStack);
    h.mutate([{ target: h.player, addedNodes: [container], removedNodes: [h.initialStack] }]);
    const visibility = h.mutationObservers.find(observer => [...observer.targets.values()].some(config => config.attributes));
    assert.ok(visibility.targets.has(container));
    container.setAttribute('aria-hidden', 'true'); h.visibility();
    assert.equal(h.get('cr-subtitle-tools-button').tabIndex, -1);
    assert.equal(h.get('cr-subtitle-menu').hidden, false); assert.deepEqual(h.histories, calls);
});

test('subtitle/history text updates and icon self-mutations perform no toolbar scans or layout reads', () => {
    const h = harness(); h.register(); h.open(); h.flush();
    const before = h.counts(), text = { nodeType: 3 };
    const subtitle = h.player.appendChild(h.document.createElement('div')); subtitle.id = 'my-cr-dual-sub-container';
    const row = h.document.createElement('div'), icon = h.get('cr-subtitle-tools-button');
    for (let i = 0; i < 50; i++) {
        h.mutate([{ target: subtitle, addedNodes: [text], removedNodes: [] },
            { target: h.history, addedNodes: [row], removedNodes: [] },
            { target: h.initialStack, addedNodes: [icon], removedNodes: [icon] }]);
    }
    assert.deepEqual(h.counts(), before); assert.equal(h.frames(), 0);
});

test('replacement players preserve open state/focus and restore only owned positioning', () => {
    const h = harness(); h.register(); h.open(); h.select('history');
    const input = h.history.appendChild(h.document.createElement('input')); input.focus();
    const next = h.document.appendChild(h.document.createElement('div'));
    next.clientWidth = 600; next.clientHeight = 360; next.rect = { left: 0, top: 0, width: 600, height: 360 };
    const stack = h.makeStack(next), originalCalls = [...h.histories];
    h.api.register(next, 'appearance', h.appearanceOptions); h.api.register(next, 'history', h.historyOptions);
    assert.equal(h.player.style.position, undefined); assert.equal(next.style.position, 'relative');
    assert.equal(h.get('cr-subtitle-menu').parentNode, next); assert.equal(h.get('cr-subtitle-tools-button').parentNode, stack);
    assert.equal(h.get('cr-subtitle-menu').hidden, false); assert.deepEqual(h.histories, originalCalls);
    assert.equal(h.document.activeElement, input);
    next.style.position = 'absolute'; h.api.unregister('appearance'); h.api.unregister('history');
    assert.equal(next.style.position, 'absolute', 'later native position changes must survive teardown');
});

test('unregistering one pane keeps the other usable and final teardown releases observers/listeners/frame', () => {
    const h = harness(); h.register(); h.open(); const menu = h.get('cr-subtitle-menu'), button = h.get('cr-subtitle-tools-button');
    h.api.unregister('appearance');
    assert.equal(h.get('cr-subtitle-menu'), menu); assert.equal(menu.hidden, false);
    assert.deepEqual(h.appearances, [false, true, false]); assert.deepEqual(h.histories, [false, true]);
    assert.equal(h.document.activeElement, h.get('cr-subtitle-menu-tab-history'));
    h.api.unregister('history');
    assert.deepEqual(h.histories, [false, true, false]); assert.equal(h.get('cr-subtitle-menu'), null);
    assert.equal(h.get('cr-subtitle-tools-button'), null); assert.equal(h.frames(), 0); assert.equal(h.player.style.position, undefined);
    assert.ok(h.mutationObservers.every(observer => observer.targets.size === 0));
    assert.ok(h.resizeObservers.every(observer => observer.targets.size === 0));
    for (const node of [button, menu, h.document, h.window, h.player]) assert.ok([...node.events.values()].every(set => set.size === 0));
    h.register(); assert.ok(h.get('cr-subtitle-tools-button')); assert.equal(h.get('cr-subtitle-menu').hidden, true);
});

test('600px, 380px, and scaled fullscreen bounds remain inside the player with coalesced open-only measurement', () => {
    for (const [width, height, scale] of [[600, 360, 1], [380, 240, 1], [1920, 1080, 0.75], [160, 90, 1]]) {
        const h = harness({ width, height }); h.player.rect.width *= scale; h.player.rect.height *= scale;
        h.initialStack.rect.top = h.player.rect.top + (height - 54) * scale;
        h.register(); const button = h.get('cr-subtitle-tools-button');
        button.rect.left = h.player.rect.left + (width - 90) * scale;
        button.rect.width = 36 * scale;
        h.open(); for (let i = 0; i < 20; i++) { h.resize(); h.window.emit('resize'); }
        assert.equal(h.frames(), 1); h.flush();
        const menu = h.get('cr-subtitle-menu'), left = parseFloat(menu.style.left), bottom = parseFloat(menu.style.bottom);
        const menuWidth = parseFloat(menu.style.width), maxHeight = parseFloat(menu.style.maxHeight);
        assert.ok(left >= 0 && left + menuWidth <= width, `horizontal bounds at ${width}`);
        assert.ok(bottom >= 0 && bottom + maxHeight <= height, `vertical bounds at ${height}`);
        if (width >= 600) assert.equal(left + menuWidth, width - 54, `right edge follows the icon at ${width}`);
        assert.equal(h.counts().geometryReads, 3); assert.equal(h.frames(), 0);
        h.document.emit('keydown', { key: 'Escape' }); h.resize(); h.window.emit('resize');
        assert.equal(h.frames(), 0);
    }
    assert.match(css, /#cr-subtitle-menu \[hidden\]\s*\{ display: none !important;/);
    assert.match(css, /\[data-cr-hosted="true"\]/);
    assert.doesNotMatch(css, /\.playercontrols|opacity\s*:\s*1\s*!important/);
});

test('right-aligned menu clamps both edges when the icon is outside the usable horizontal range', () => {
    for (const [iconRight, expectedLeft] of [[80, 12], [1100, 568]]) {
        const h = harness({ width: 1000, height: 600 }); h.register();
        const button = h.get('cr-subtitle-tools-button');
        button.rect.left = h.player.rect.left + iconRight - 36; button.rect.width = 36;
        h.open(); h.flush();
        const menu = h.get('cr-subtitle-menu');
        assert.equal(parseFloat(menu.style.left), expectedLeft);
        assert.equal(parseFloat(menu.style.width), 420);
    }
});

test('animationend, transitioncancel, and pre-click visibility sync unblock opening after fade-in', () => {
    const h = harness();
    h.initialStack.computed.opacity = '0';
    h.register();
    const button = h.get('cr-subtitle-tools-button');
    assert.equal(button.tabIndex, -1);
    h.initialStack.computed.opacity = '1';
    h.player.emit('animationend');
    assert.equal(button.tabIndex, 0);
    h.initialStack.computed.opacity = '0';
    h.player.emit('transitioncancel');
    assert.equal(button.tabIndex, -1);
    // Simulate visible button whose cached nativeVisible was still stale before click.
    h.initialStack.computed.opacity = '1';
    h.open();
    assert.equal(h.get('cr-subtitle-menu').hidden, false);
});

test('fallback Alt+Shift+S and toggle() open the menu safely when no native bottom-right stack exists', () => {
    const h = harness({ late: true });
    h.register();
    assert.equal(h.get('cr-subtitle-tools-button'), null, 'must never mount a floating button over video');
    const shortcut = h.document.emit('keydown', { key: 'S', code: 'KeyS', altKey: true, shiftKey: true });
    assert.equal(shortcut.prevented, true);
    assert.equal(h.get('cr-subtitle-menu').hidden, false);
    h.flush();
    const menu = h.get('cr-subtitle-menu');
    assert.ok(parseFloat(menu.style.left) >= 0 && parseFloat(menu.style.bottom) >= 0);
    h.api.toggle();
    assert.equal(menu.hidden, true);
});

test('Escape respects IME composition and editable inputs, button passes player hotkeys, and menu blocks dblclick', () => {
    const h = harness();
    h.register();
    h.open();
    const menu = h.get('cr-subtitle-menu');
    const button = h.get('cr-subtitle-tools-button');
    const searchInput = h.history.appendChild(h.document.createElement('input'));
    searchInput.focus();

    const imeEsc = h.document.emit('keydown', { key: 'Escape', isComposing: true, target: searchInput });
    assert.equal(imeEsc.prevented, false);
    assert.equal(menu.hidden, false);

    const inputEsc = h.document.emit('keydown', { key: 'Escape', target: searchInput });
    assert.equal(inputEsc.prevented, false);
    assert.equal(menu.hidden, false);

    const tablist = h.get('cr-subtitle-menu-tab-appearance').parentNode;
    const altArrow = tablist.emit('keydown', { target: h.get('cr-subtitle-menu-tab-appearance'), key: 'ArrowLeft', altKey: true });
    assert.equal(altArrow.prevented, false);

    const dbl = menu.emit('dblclick');
    assert.equal(dbl.stopped, true);

    const playerKeyF = button.emit('keydown', { key: 'f' });
    assert.equal(playerKeyF.stopped, false, 'player hotkeys like f/m must bubble');
    const buttonEnter = button.emit('keydown', { key: 'Enter' });
    assert.equal(buttonEnter.stopped, true);
});

test('cr-dual-sub-toast mutations are ignored without triggering native stack scans', () => {
    const h = harness();
    h.register();
    const before = h.counts();
    const toast = h.player.appendChild(h.document.createElement('div'));
    toast.id = 'cr-dual-sub-toast';
    h.mutate([{ target: h.player, addedNodes: [toast], removedNodes: [] }]);
    assert.deepEqual(h.counts(), before);
});

test('hosted subtitle-tools pagination resets the outer .cr-subtitle-menu-page scrollTop to 0', () => {
    const toolsSource = fs.readFileSync(new URL('../subtitle-tools.js', import.meta.url), 'utf8');
    const h = harness();
    // Add closest() and className support on nodes for hosted scroller resolution.
    const proto = Object.getPrototypeOf(h.player);
    proto.closest = function(selector) {
        let cur = this;
        while (cur) {
            if (selector === '.cr-subtitle-menu-page' && cur.getAttribute('class') === 'cr-subtitle-menu-page') return cur;
            cur = cur.parentNode;
        }
        return null;
    };
    const origSetAttr = proto.setAttribute;
    proto.setAttribute = function(key, value) {
        origSetAttr.call(this, key, value);
        if (key === 'class') this.className = value;
        if (key.startsWith('data-')) this.dataset[key.slice(5).replace(/-([a-z])/g, (_, c) => c.toUpperCase())] = value;
    };
    proto.replaceChildren = function(...children) {
        this.children.slice().forEach(c => c.remove());
        children.forEach(c => this.appendChild(c));
    };
    h.context.setTimeout = fn => { fn(); return 1; };
    h.context.clearTimeout = () => {};
    vm.runInContext(toolsSource, h.context);
    const historyRows = Array.from({ length: 80 }, (_, id) => ({
        id, start: id * 5, end: id * 5 + 2, source: `Line ${id}`, translation: `Trans ${id}`, isAI: true
    }));
    h.context.CRSubtitleTools.setup(h.player, {
        getHistory: () => historyRows,
        getStatus: () => ({ phase: 'idle', queued: 0, active: 0, completed: 80, total: 80, cacheHits: 0, canRetry: false })
    });
    h.open();
    const pageContainer = h.get('cr-subtitle-menu-page-history');
    pageContainer.scrollTop = 240;
    h.get('cr-tools-next').emit('click');
    assert.equal(pageContainer.scrollTop, 0);
});
