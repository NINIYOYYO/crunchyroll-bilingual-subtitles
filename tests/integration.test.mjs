/**
 * Five-script integration tests loading the real manifest.json content script stack in order:
 * settings.js -> player-controls.js -> subtitle-ui.js -> subtitle-tools.js -> content.js.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function createFiveScriptSandbox(options = {}) {
    let now = 0;
    let timerId = 0;
    let frameId = 0;
    const intervals = new Map();
    const timeouts = new Map();
    const frames = new Map();
    const storageListeners = [];
    const allNodes = [];

    class DOMNode {
        constructor(tag = 'div') {
            allNodes.push(this);
            this.nodeType = 1;
            this.tagName = String(tag).toUpperCase();
            this.children = [];
            this.parentNode = null;
            this.parentElement = null;
            this.isConnected = false;
            this.ownerDocument = null;
            this.attributes = new Map();
            this.dataset = {};
            this.events = new Map();
            this._text = '';
            this.hidden = false;
            this.disabled = false;
            this.value = '';
            this.checked = false;
            this.tabIndex = 0;
            this.clientWidth = 960;
            this.clientHeight = 540;
            this.bounds = { left: 0, top: 0, width: 960, height: 540, right: 960, bottom: 540 };
            const props = new Map();
            this.style = {
                position: '',
                width: '',
                left: '',
                bottom: '',
                maxHeight: '',
                cssText: '',
                setProperty: (k, v) => props.set(k, String(v)),
                getPropertyValue: k => props.get(k) || ''
            };
        }
        setAttribute(key, value) {
            const str = String(value);
            this.attributes.set(key, str);
            if (key === 'id') this.id = str;
            if (key === 'class') this.className = str;
            if (key === 'dir') this.dir = str;
            if (key.startsWith('data-')) {
                const camel = key.slice(5).replace(/-([a-z])/g, (_, ch) => ch.toUpperCase());
                this.dataset[camel] = str;
            }
        }
        getAttribute(key) { return this.attributes.has(key) ? this.attributes.get(key) : null; }
        hasAttribute(key) { return this.attributes.has(key); }
        removeAttribute(key) { this.attributes.delete(key); }
        set textContent(value) { this._text = String(value); this.replaceChildren(); }
        get textContent() { return this._text + this.children.map(c => c.textContent).join(''); }
        get nextSibling() {
            if (!this.parentNode) return null;
            const idx = this.parentNode.children.indexOf(this);
            return idx >= 0 && idx + 1 < this.parentNode.children.length ? this.parentNode.children[idx + 1] : null;
        }
        _setConnected(flag) {
            this.isConnected = flag;
            this.children.forEach(child => child._setConnected(flag));
        }
        appendChild(child) {
            child.remove();
            this.children.push(child);
            child.parentNode = this;
            child.parentElement = this;
            child.ownerDocument = this.ownerDocument || document;
            child._setConnected(this.isConnected);
            return child;
        }
        insertBefore(child, ref) {
            child.remove();
            const idx = ref ? this.children.indexOf(ref) : -1;
            if (idx === -1) this.children.push(child);
            else this.children.splice(idx, 0, child);
            child.parentNode = this;
            child.parentElement = this;
            child.ownerDocument = this.ownerDocument || document;
            child._setConnected(this.isConnected);
            return child;
        }
        replaceChildren(...nodes) {
            this.children.slice().forEach(c => c.remove());
            nodes.forEach(n => this.appendChild(n));
        }
        remove() {
            if (this.parentNode) {
                this.parentNode.children = this.parentNode.children.filter(c => c !== this);
            }
            this.parentNode = null;
            this.parentElement = null;
            this._setConnected(false);
        }
        contains(target) {
            for (let cur = target; cur; cur = cur.parentNode) {
                if (cur === this) return true;
            }
            return false;
        }
        matches(selector) {
            if (selector === 'video') return this.tagName === 'VIDEO';
            if (selector.startsWith('#')) return this.id === selector.slice(1);
            if (selector.startsWith('.')) return (this.className || '').split(/\s+/).includes(selector.slice(1));
            const attrMatch = selector.match(/^\[data-testid="([^"]+)"\]$/);
            if (attrMatch) return this.getAttribute('data-testid') === attrMatch[1];
            return false;
        }
        closest(selector) {
            const parts = selector.split(',').map(s => s.trim());
            for (let cur = this; cur; cur = cur.parentElement) {
                if (parts.some(p => cur.matches(p))) return cur;
            }
            return null;
        }
        querySelector(selector) {
            for (const child of this.children) {
                if (child.matches(selector)) return child;
                const found = child.querySelector(selector);
                if (found) return found;
            }
            return null;
        }
        querySelectorAll(selector) {
            const matched = [];
            const walk = node => {
                for (const child of node.children) {
                    if (child.matches(selector)) matched.push(child);
                    walk(child);
                }
            };
            walk(this);
            return matched;
        }
        getBoundingClientRect() { return this.bounds; }
        addEventListener(type, handler) {
            if (!this.events.has(type)) this.events.set(type, new Set());
            this.events.get(type).add(handler);
        }
        removeEventListener(type, handler) { this.events.get(type)?.delete(handler); }
        focus() { document.activeElement = this; }
        emit(type, props = {}) {
            if (type === 'click' && this.disabled) return;
            const event = { type, target: this, stopPropagation() {}, preventDefault() {}, ...props };
            [...(this.events.get(type) || [])].forEach(fn => fn(event));
        }
        dispatchEvent(event) {
            [...(this.events.get(event.type) || [])].forEach(fn => fn(event));
            return true;
        }
    }

    const document = new DOMNode('document');
    document.isConnected = true;
    document.ownerDocument = document;
    document.activeElement = null;
    document.fullscreenElement = null;
    document.documentElement = new DOMNode('html');
    document.head = new DOMNode('head');
    document.body = new DOMNode('body');
    document.appendChild(document.documentElement);
    document.documentElement.appendChild(document.head);
    document.documentElement.appendChild(document.body);
    document.createElement = tag => { const n = new DOMNode(tag); n.ownerDocument = document; return n; };
    document.createElementNS = (_ns, tag) => { const n = new DOMNode(tag); n.ownerDocument = document; return n; };
    document.getElementById = id => {
        const find = node => {
            if (node.id === id && node.isConnected) return node;
            for (const child of node.children) {
                const hit = find(child);
                if (hit) return hit;
            }
            return null;
        };
        return find(document);
    };

    const player = document.createElement('div');
    const media = document.createElement('div');
    const video = document.createElement('video');
    video.currentTime = 1;
    video.paused = false;
    video.readyState = 4;
    video.videoWidth = 1280;
    video.videoHeight = 720;
    const controls = document.createElement('div');
    const stack = document.createElement('div');
    stack.setAttribute('data-testid', 'bottom-right-controls-stack');
    const settingsBtn = document.createElement('button');
    settingsBtn.setAttribute('data-testid', 'player-settings-menu-button');
    stack.appendChild(settingsBtn);
    controls.appendChild(stack);
    media.appendChild(video);
    player.appendChild(media);
    player.appendChild(controls);
    document.body.appendChild(player);

    const location = {
        origin: 'https://www.crunchyroll.com',
        href: 'https://www.crunchyroll.com/watch/G77777/episode-1',
        pathname: '/watch/G77777/episode-1'
    };
    const window = new DOMNode('window');
    window.location = location;

    const sentMessages = [];
    const ports = [];
    const chrome = {
        runtime: {
            id: 'integration-ext',
            lastError: null,
            getURL: p => p,
            sendMessage(message, cb) {
                sentMessages.push({ message, cb });
                if (options.onSendMessage) options.onSendMessage(message, cb);
                else cb({ success: true });
            },
            connect({ name }) {
                const onMsg = [], onDisc = [];
                const port = {
                    name, sent: [], disconnected: false,
                    onMessage: { addListener: fn => onMsg.push(fn) },
                    onDisconnect: { addListener: fn => onDisc.push(fn) },
                    postMessage(msg) { this.sent.push(msg); },
                    disconnect() { if (this.disconnected) return; this.disconnected = true; onDisc.forEach(fn => fn()); },
                    emit(msg) { onMsg.forEach(fn => fn(msg)); }
                };
                ports.push(port);
                return port;
            }
        },
        storage: {
            local: {
                get: (defaults, cb) => cb({ ...defaults, ...options.settings }),
                set: (patch, cb) => {
                    storageListeners.forEach(fn => fn(
                        Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { newValue: v }])),
                        'local'
                    ));
                    cb?.();
                }
            },
            onChanged: { addListener: fn => storageListeners.push(fn) }
        },
        i18n: { getMessage: () => '' }
    };

    const context = vm.createContext({
        window,
        document,
        location,
        chrome,
        console,
        URL,
        Headers,
        AbortController,
        TextEncoder,
        CustomEvent: class { constructor(type, init = {}) { this.type = type; this.detail = init.detail; } },
        navigator: { clipboard: { writeText: async () => {} } },
        getComputedStyle: () => ({ display: 'block', visibility: 'visible', opacity: '1', position: 'relative' }),
        Date: class extends Date { static now() { return now; } },
        setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id; },
        clearInterval: id => intervals.delete(id),
        setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, dueAt: now + Math.max(0, Number(ms) || 0) }); return id; },
        clearTimeout: id => timeouts.delete(id),
        requestAnimationFrame: fn => { const id = ++frameId; frames.set(id, fn); return id; },
        cancelAnimationFrame: id => frames.delete(id),
        MutationObserver: class { observe() {} disconnect() {} },
        ResizeObserver: class { observe() {} disconnect() {} },
        fetch: options.fetch || (async () => ({ ok: true, text: async () => '' }))
    });

    // Load all five scripts in exact manifest.json order.
    for (const file of ['settings.js', 'player-controls.js', 'subtitle-ui.js', 'subtitle-tools.js', 'content.js']) {
        vm.runInContext(source(file), context);
    }

    return {
        context,
        window,
        document,
        location,
        player,
        video,
        stack,
        chrome,
        intervals,
        timeouts,
        frames,
        sentMessages,
        ports,
        allNodes,
        runPathPoll() {
            const poll = [...intervals.values()].find(t => t.ms === 500);
            if (poll) poll.fn();
        },
        advance(ms) {
            const target = now + Math.max(0, Number(ms) || 0);
            while (true) {
                let next = null;
                for (const [id, t] of timeouts) {
                    if (t.dueAt <= target && (!next || t.dueAt < next[1].dueAt)) next = [id, t];
                }
                if (!next) break;
                timeouts.delete(next[0]);
                now = Math.max(now, next[1].dueAt);
                next[1].fn();
            }
            now = target;
        }
    };
}

test('five-script stack has no 500ms reset storm and preserves clear-cache feedback while waiting for subtitles', async () => {
    let finishClear;
    const h = createFiveScriptSandbox({
        onSendMessage: (msg, cb) => {
            if (msg.action === 'clear_translation_cache') finishClear = () => cb({ success: true });
        }
    });

    // Proactive mount before subtitles arrive.
    h.runPathPoll();
    const toolsBtn = h.document.getElementById('cr-subtitle-tools-button');
    assert.ok(toolsBtn, 'unified player controls button should mount');
    toolsBtn.emit('click');
    const historyTab = h.document.getElementById('cr-subtitle-menu-tab-history');
    assert.ok(historyTab, 'history tab should register');
    historyTab.emit('click');

    // Start async cache clear and fire 10 consecutive 500ms path polls mid-flight.
    const clearBtn = h.document.getElementById('cr-tools-clear-cache');
    clearBtn.emit('click');
    assert.equal(clearBtn.disabled, true);
    for (let i = 0; i < 10; i++) h.runPathPoll();
    assert.equal(clearBtn.disabled, true, '500ms polling must not reset busyClear or generation');

    finishClear();
    await flush();
    h.advance(200);
    assert.match(h.document.getElementById('cr-tools-feedback').textContent, /cache cleared/i);

    // Further 500ms polls must not erase displayed feedback.
    for (let i = 0; i < 5; i++) h.runPathPoll();
    h.advance(200);
    assert.match(h.document.getElementById('cr-tools-feedback').textContent, /cache cleared/i);
});

test('five-script stack preserves history tab selection and search text during fallback upgrade and cleans up completely on episode switch', async () => {
    let resolveSource;
    const h = createFiveScriptSandbox({
        settings: { transMode: 'fallback', secondLang: 'zh-CN', streaming: false },
        fetch: url => {
            if (url.includes('zh-cn')) {
                return Promise.resolve({ ok: true, text: async () => 'WEBVTT\n\n00:00.000 --> 00:05.000\n官方第一句' });
            }
            return new Promise(resolve => {
                resolveSource = () => resolve({
                    ok: true,
                    text: async () => 'WEBVTT\n\n00:00.000 --> 00:05.000\nOfficial 1\n\n00:10.000 --> 00:15.000\nMissing dialogue'
                });
            });
        }
    });

    const initPromise = h.context.initDualSubs({
        url: 'https://www.crunchyroll.com/playback/v3/G77777/play',
        data: {
            subtitles: {
                'zh-CN': { url: 'https://v.vrv.co/zh-cn.vtt', format: 'vtt' },
                'en-US': { url: 'https://v.vrv.co/en-us.vtt', format: 'vtt' }
            }
        }
    }, h.context.CRSettings.normalize({ transMode: 'fallback', secondLang: 'zh-CN', streaming: false }));
    await flush();

    // Open menu, switch to Translation & history tab, and enter a search query before fallback upgrade completes.
    h.document.getElementById('cr-subtitle-tools-button').emit('click');
    const historyTab = h.document.getElementById('cr-subtitle-menu-tab-history');
    historyTab.emit('click');
    const searchInput = h.document.getElementById('cr-tools-search');
    searchInput.value = 'Missing';
    searchInput.emit('input');
    h.advance(200);

    // Complete source track fetch, triggering same-episode upgrade (official -> official + missing).
    resolveSource();
    await initPromise;
    await flush();
    h.advance(200);

    assert.equal(historyTab.getAttribute('aria-selected'), 'true', 'history tab must remain selected after fallback upgrade');
    assert.equal(h.document.getElementById('cr-tools-search').value, 'Missing', 'search query must survive fallback upgrade');

    // Episode switch cleans up both CRSubtitleUI and CRSubtitleTools with zero orphaned menu/button.
    h.context.resetSubtitlePipeline();
    assert.equal(h.document.getElementById('cr-subtitle-menu'), null);
    assert.equal(h.document.getElementById('cr-subtitle-tools-button'), null);
    assert.equal(h.document.getElementById('cr-translation-tools'), null);
    assert.equal(h.document.getElementById('cr-inplayer-controls-wrapper'), null);
});
