/**
 * Navigation, capture-phase click protection, SPA slug normalization, multi-video healing,
 * and pipeline cleanup regression tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function createNavHarness(options = {}) {
    const ids = new Map();
    const intervals = new Map();
    const timeouts = new Map();
    let timerId = 0;
    let now = 0;
    let uiRemoves = 0;
    let toolsRemoves = 0;
    let toolsSetupCount = 0;
    let lastToolsCallbacks = null;
    const createdTags = [];

    function makeNode(tag = 'div', props = {}) {
        const events = new Map();
        const styles = new Map();
        const attrs = new Map();
        const node = {
            tagName: String(tag).toUpperCase(),
            children: [],
            parentElement: null,
            isConnected: true,
            textContent: '',
            innerHTML: '',
            style: {
                setProperty: (k, v) => styles.set(k, v),
                getPropertyValue: k => styles.get(k) || ''
            },
            setAttribute(k, v) {
                attrs.set(k, String(v));
                if (k === 'id') this.id = String(v);
                if (k === 'dir') this.dir = String(v);
            },
            getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
            hasAttribute(k) { return attrs.has(k); },
            appendChild(child) {
                child.parentElement = this;
                child.isConnected = true;
                this.children.push(child);
                if (child.id) ids.set(child.id, child);
                return child;
            },
            contains(target) {
                for (let cur = target; cur; cur = cur.parentElement) {
                    if (cur === this) return true;
                }
                return false;
            },
            remove() {
                this.isConnected = false;
                if (this.parentElement?.children) {
                    this.parentElement.children = this.parentElement.children.filter(c => c !== this);
                }
                ids.delete(this.id);
            },
            addEventListener(name, fn) {
                if (!events.has(name)) events.set(name, new Set());
                events.get(name).add(fn);
            },
            removeEventListener(name, fn) {
                events.get(name)?.delete(fn);
            },
            dispatch(name, event = {}) {
                [...(events.get(name) || [])].forEach(fn => fn(event));
            },
            dispatchEvent(event) {
                this.dispatch(event.type, event);
                return true;
            },
            ...props
        };
        return node;
    }

    const player = makeNode('div', { id: 'player-container' });
    const body = makeNode('body');
    const documentElement = makeNode('html');
    documentElement.appendChild(body);
    body.appendChild(player);

    let videos = [makeNode('video', { currentTime: 1, paused: false, readyState: 4, videoWidth: 1280, videoHeight: 720, currentSrc: 'blob:episode' })];
    player.appendChild(videos[0]);

    const location = {
        origin: 'https://www.crunchyroll.com',
        href: options.href || 'https://www.crunchyroll.com/watch/G12345/episode-1',
        pathname: options.pathname || '/watch/G12345/episode-1'
    };

    const document = {
        ...makeNode('document'),
        body,
        head: makeNode('head'),
        documentElement,
        createElement(tag) {
            createdTags.push(String(tag).toLowerCase());
            return makeNode(tag);
        },
        getElementById: id => {
            if (id === 'player-container') return player;
            const node = ids.get(id);
            return node && node.isConnected !== false ? node : null;
        },
        querySelector: sel => {
            if (sel === 'video') return videos[0] || null;
            if (sel === '#player-container' || sel === '.bitmovinplayer-container') return player;
            return null;
        },
        querySelectorAll: sel => (sel === 'video' ? [...videos] : [])
    };

    const window = { ...makeNode('window'), location };

    const chrome = {
        runtime: {
            id: 'test-ext',
            lastError: null,
            getURL: s => s,
            sendMessage: options.sendMessage || ((_msg, cb) => cb({ success: true })),
            connect: () => ({
                onMessage: { addListener() {} },
                onDisconnect: { addListener() {} },
                postMessage() {},
                disconnect() {}
            })
        },
        storage: {
            local: {
                get: (defaults, cb) => cb({ ...defaults, ...options.settings }),
                set() {}
            },
            onChanged: { addListener() {} }
        },
        i18n: { getMessage: k => k }
    };

    const sandbox = vm.createContext({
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
        Date: class extends Date { static now() { return now; } },
        setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id; },
        clearInterval: id => intervals.delete(id),
        setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, dueAt: now + Math.max(0, Number(ms) || 0) }); return id; },
        clearTimeout: id => timeouts.delete(id),
        getComputedStyle: node => node._computedStyle || { display: 'block', visibility: 'visible', opacity: '1' },
        fetch: options.fetch || (async () => ({ ok: true, text: async () => 'WEBVTT\n\n00:00.000 --> 00:05.000\nOfficial subtitle' })),
        CRSubtitleUI: {
            setup(container) {
                const wrapper = makeNode('div', { id: 'cr-inplayer-controls-wrapper' });
                container.appendChild(wrapper);
            },
            apply() {},
            remove() { uiRemoves++; }
        },
        CRSubtitleTools: {
            setup(_container, callbacks) { toolsSetupCount++; lastToolsCallbacks = callbacks; },
            refresh() {},
            remove() { toolsRemoves++; }
        }
    });

    vm.runInContext(source('settings.js'), sandbox);
    vm.runInContext(source('content.js'), sandbox);

    return {
        sandbox,
        window,
        document,
        location,
        player,
        chrome,
        intervals,
        timeouts,
        createdTags,
        makeNode,
        get videos() { return videos; },
        set videos(next) { videos = next; },
        get uiRemoves() { return uiRemoves; },
        get toolsRemoves() { return toolsRemoves; },
        get toolsSetupCount() { return toolsSetupCount; },
        get lastToolsCallbacks() { return lastToolsCallbacks; },
        get text() { return ids.get('my-cr-dual-sub-text')?.textContent; },
        runPathPoll() {
            const poll = [...intervals.values()].find(item => item.ms === 500);
            if (poll) poll.fn();
        },
        runHeartbeat() {
            const hb = [...intervals.values()].find(item => item.ms === 1000);
            if (hb) hb.fn();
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

test('content.js does not inject duplicate script tags in isolated world', () => {
    const h = createNavHarness();
    assert.equal(h.createdTags.includes('script'), false);
});

test('capture-phase click handler ignores non-navigation interactions, nested card buttons, disabled controls, and same-episode locale links', async () => {
    const h = createNavHarness({
        href: 'https://www.crunchyroll.com/es/watch/G12345/episode-1',
        pathname: '/es/watch/G12345/episode-1'
    });
    h.window.dispatch('CR_SUBTITLE_DATA', {
        detail: JSON.stringify({
            url: 'https://www.crunchyroll.com/playback/v3/G12345/play',
            pagePathname: '/es/watch/G12345/episode-1',
            episodeId: 'G12345',
            data: { subtitles: { 'zh-CN': { url: 'https://v.vrv.co/ep1.vtt', format: 'vtt' } } }
        })
    });
    await flush();
    assert.equal(h.text, 'Official subtitle');

    // 1. See-more-episodes drawer button.
    h.document.dispatch('click', {
        button: 0,
        target: { closest: sel => (sel === '[data-t="see-more-episodes-btn"]' ? {} : null) }
    });
    assert.equal(h.text, 'Official subtitle');

    // 2. Nested Watchlist button inside a different-episode card anchor.
    const anchor = {
        href: 'https://www.crunchyroll.com/es/watch/G99999/episode-2',
        contains: node => node === nestedBtn
    };
    const nestedBtn = { tagName: 'BUTTON' };
    h.document.dispatch('click', {
        button: 0,
        target: {
            closest: sel => {
                if (sel === 'a[href*="/watch/"]') return anchor;
                if (sel.includes('button')) return nestedBtn;
                return null;
            }
        }
    });
    assert.equal(h.text, 'Official subtitle', 'clicking Watchlist button inside episode card must not wipe subtitles');

    // 3. Disabled prev/next wrapper or aria-disabled button.
    h.document.dispatch('click', {
        button: 0,
        target: {
            closest: sel => {
                if (sel === '[aria-disabled="true"], .disabled, [disabled]') return { disabled: true };
                if (sel === '.erc-prev-next-episode') return {};
                return null;
            }
        }
    });
    assert.equal(h.text, 'Official subtitle');

    // 4. Same episode without locale prefix or slug.
    h.document.dispatch('click', {
        button: 0,
        target: {
            closest: sel => (sel === 'a[href*="/watch/"]' ? { href: 'https://www.crunchyroll.com/watch/G12345' } : null)
        }
    });
    assert.equal(h.text, 'Official subtitle', 'same episode ID with different locale/slug must not reset pipeline');

    // 5. Modifier click and middle click.
    h.document.dispatch('click', {
        button: 0,
        ctrlKey: true,
        target: { closest: sel => (sel === 'a[href*="/watch/"]' ? { href: 'https://www.crunchyroll.com/watch/G99999/episode-2' } : null) }
    });
    h.document.dispatch('click', {
        button: 1,
        target: { closest: sel => (sel === 'a[href*="/watch/"]' ? { href: 'https://www.crunchyroll.com/watch/G99999/episode-2' } : null) }
    });
    assert.equal(h.text, 'Official subtitle');

    // 6. Genuine click on a different episode anchor resets pipeline and removes both UI and tools.
    const uiRemovesBefore = h.uiRemoves;
    const toolsRemovesBefore = h.toolsRemoves;
    h.document.dispatch('click', {
        button: 0,
        target: { closest: sel => (sel === 'a[href*="/watch/"]' ? { href: 'https://www.crunchyroll.com/es/watch/G99999/episode-2' } : null) }
    });
    assert.equal(h.text, '');
    assert.ok(h.uiRemoves > uiRemovesBefore);
    assert.ok(h.toolsRemoves > toolsRemovesBefore);
});

test('SPA replaceState slug normalization preserves active episode while genuine episode switch cleans up', async () => {
    const h = createNavHarness({
        href: 'https://www.crunchyroll.com/watch/G12345',
        pathname: '/watch/G12345'
    });
    // Route updates to include slug before manifest finishes arriving.
    h.location.pathname = '/watch/G12345/full-episode-slug';
    h.location.href = 'https://www.crunchyroll.com/watch/G12345/full-episode-slug';
    h.window.dispatch('CR_SUBTITLE_DATA', {
        detail: JSON.stringify({
            url: 'https://www.crunchyroll.com/playback/v3/G12345/play',
            pagePathname: '/watch/G12345',
            episodeId: 'G12345',
            data: { subtitles: { 'zh-CN': { url: 'https://v.vrv.co/ep1.vtt', format: 'vtt' } } }
        })
    });
    await flush();
    assert.equal(h.text, 'Official subtitle');

    // Another replaceState slug tweak on the same episode ID must not wipe subtitles.
    h.location.pathname = '/es/watch/G12345/translated-slug';
    h.runPathPoll();
    assert.equal(h.text, 'Official subtitle');

    // Switching to a genuinely different episode ID resets everything.
    const toolsRemovesBefore = h.toolsRemoves;
    h.location.pathname = '/es/watch/G88888/next-episode';
    h.runPathPoll();
    assert.equal(h.text, '');
    assert.ok(h.toolsRemoves > toolsRemovesBefore);
});

test('multi-video healing ignores idle or hidden ad video elements ahead of the active content video', () => {
    const h = createNavHarness();
    const adVideo = h.makeNode('video', {
        currentTime: 0,
        paused: true,
        readyState: 0,
        videoWidth: 0,
        videoHeight: 0,
        _computedStyle: { display: 'none', visibility: 'hidden', opacity: '0' },
        getBoundingClientRect: () => ({ width: 0, height: 0, top: 0, bottom: 0, left: 0, right: 0 })
    });
    const contentVideo = h.makeNode('video', {
        currentTime: 12,
        paused: false,
        readyState: 4,
        videoWidth: 1920,
        videoHeight: 1080,
        currentSrc: 'blob:main-episode',
        getBoundingClientRect: () => ({ width: 800, height: 450, top: 0, bottom: 450, left: 0, right: 800 })
    });
    h.player.appendChild(adVideo);
    h.player.appendChild(contentVideo);
    // Place idle ad video BEFORE active episode video in DOM order.
    h.videos = [adVideo, contentVideo];

    const cues = [
        { cueId: 0, start: 0, end: 5, text: 'Intro' },
        { cueId: 1, start: 10, end: 15, text: 'Main episode line' }
    ];
    h.sandbox.renderSubtitlesOnVideo(cues, false, h.sandbox.CRSettings.normalize());
    assert.equal(h.text, 'Main episode line', 'must bind to active content video rather than idle ad video');

    // Heartbeat must keep active content video bound.
    h.runHeartbeat();
    assert.equal(h.text, 'Main episode line');
});

test('default onClearCache reports runtime.lastError failures honestly and ensurePlayerControls reuses stable callbacks', async () => {
    const h = createNavHarness({
        sendMessage: (_msg, cb) => {
            h.chrome.runtime.lastError = { message: 'Service worker unreachable' };
            cb(undefined);
            h.chrome.runtime.lastError = null;
        }
    });
    h.runPathPoll();
    const firstCallbacks = h.lastToolsCallbacks;
    h.runPathPoll();
    h.runPathPoll();
    assert.equal(h.lastToolsCallbacks, firstCallbacks, 'ensurePlayerControls must reuse stable callback reference');
    const clearResult = await firstCallbacks.onClearCache();
    assert.equal(clearResult.success, false);
    assert.match(clearResult.error, /Service worker unreachable/);
});
