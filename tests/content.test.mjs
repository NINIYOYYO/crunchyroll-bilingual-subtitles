import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import { webcrypto } from 'node:crypto';

const source = name => fs.readFileSync(new URL(`../${name}`, import.meta.url), 'utf8');
const flush = () => new Promise(resolve => setImmediate(resolve));

function harness(options = {}) {
    const ids = new Map(), intervals = new Map(), timeouts = new Map(), messages = [], ports = [], storageListeners = [];
    let timerId = 0, now = 0;
    function element(tag = 'div') {
        const events = new Map(), styles = new Map(), attrs = new Map();
        return {
            tagName: String(tag).toUpperCase(),
            textContent: '', innerHTML: '', isConnected: true,
            style: { setProperty: (k, v) => styles.set(k, v), getPropertyValue: k => styles.get(k) || '' },
            setAttribute(k, v) { attrs.set(k, String(v)); if (k === 'id') this.id = String(v); if (k === 'dir') this.dir = String(v); },
            getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
            appendChild(child) { child.parentElement = this; child.isConnected = true; if (child.id) ids.set(child.id, child); return child; },
            remove() { this.isConnected = false; ids.delete(this.id); },
            addEventListener(name, listener) { if (!events.has(name)) events.set(name, new Set()); events.get(name).add(listener); },
            removeEventListener(name, listener) { events.get(name)?.delete(listener); },
            dispatch(name, event = {}) { [...(events.get(name) || [])].forEach(listener => listener(event)); },
            dispatchEvent(event) { this.dispatch(event.type, event); return true; }
        };
    }
    const player = element('div');
    const body = element('body'), documentElement = element('html');
    documentElement.appendChild(body); body.appendChild(player);
    let video = { ...element('video'), currentTime: 1 };
    const document = {
        ...element('document'), createElement: element, body, head: player, documentElement,
        fullscreenElement: null,
        getElementById: id => ids.get(id) || null,
        querySelector: selector => selector === 'video' ? video : selector === '.bitmovinplayer-container' ? player : null,
        querySelectorAll: () => video ? [video] : []
    };
    const location = {
        pathname: '/watch/A/episode',
        href: 'https://www.crunchyroll.com/watch/A/episode',
        origin: 'https://www.crunchyroll.com'
    };
    const window = { ...element('window'), location };
    class MockCustomEvent {
        constructor(type, init = {}) {
            this.type = type;
            this.detail = init.detail;
        }
    }
    const chrome = {
        runtime: {
            id: 'test-extension',
            getURL: name => name,
            sendMessage: (message, callback) => messages.push({ message, callback }),
            connect({ name }) {
                const listeners = [], disconnectListeners = [];
                const port = { name, sent: [], disconnected: false, onMessage: { addListener: listener => listeners.push(listener) },
                    onDisconnect: { addListener: listener => disconnectListeners.push(listener) },
                    postMessage(message) {
                        this.sent.push(message);
                        if (message.action === 'ping') return;
                        this.message = message;
                        messages.push({ message, callback: response => this.emit({ type: 'done', ...response, translations: response.data }) });
                    },
                    disconnect() { if (this.disconnected) return; this.disconnected = true; disconnectListeners.forEach(listener => listener()); },
                    emit(message) { listeners.forEach(listener => listener(message)); } };
                ports.push(port); return port;
            }
        },
        storage: { local: { get: (defaults, cb) => cb({ ...defaults, ...options.settings }), set() {} },
            onChanged: { addListener: listener => storageListeners.push(listener) } },
        i18n: { getMessage: key => key }
    };
    const context = vm.createContext({ window, document, location, chrome, console, URL, Headers, AbortController, TextEncoder,
        CustomEvent: MockCustomEvent,
        crypto: options.crypto, ...(options.tools ? { CRSubtitleTools: options.tools } : {}),
        Date: class extends Date { static now() { return now; } },
        setInterval: (fn, ms) => { const id = ++timerId; intervals.set(id, { fn, ms }); return id; },
        clearInterval: id => intervals.delete(id),
        setTimeout: (fn, ms) => { const id = ++timerId; timeouts.set(id, { fn, ms, dueAt: now + Math.max(0, Number(ms) || 0) }); return id; },
        clearTimeout: id => timeouts.delete(id), fetch: options.fetch || (async () => { throw new Error('Unexpected fetch'); }),
        CRSubtitleUI: { setup(container) { const wrapper = element('div'); wrapper.id = 'cr-inplayer-controls-wrapper'; container.appendChild(wrapper); }, apply() {}, remove() {} }
    });
    vm.runInContext(source('settings.js'), context);
    vm.runInContext(source('content.js'), context);
    return { context, chrome, document, window, player, element, messages, ports, intervals, timeouts,
        advance(ms) {
            const target = now + Math.max(0, Number(ms) || 0);
            while (true) {
                let nextEntry = null;
                for (const [id, timer] of timeouts) {
                    if (timer.dueAt <= target && (!nextEntry || timer.dueAt < nextEntry[1].dueAt)) {
                        nextEntry = [id, timer];
                    }
                }
                if (!nextEntry) break;
                const [id, timer] = nextEntry;
                timeouts.delete(id);
                now = Math.max(now, timer.dueAt);
                timer.fn();
            }
            now = target;
        },
        get video() { return video; }, set video(value) { video = value; },
        get text() { return ids.get('my-cr-dual-sub-text')?.textContent; },
        cache: () => vm.runInContext('({...translationCache})', context),
        settings: patch => context.CRSettings.normalize({ streaming: false, concurrency: 1, batchSize: 1, ...patch }),
        change(patch) { storageListeners.forEach(listener => listener(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, { newValue: v }])), 'local')); }
    };
}

const cues = [
    { cueId: 0, start: 0, end: 5, text: 'Official one' },
    { cueId: 1, start: 10, end: 20, text: 'Official two' }
];

test('extension reload with missing storage retires the old script without throwing', () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ streaming: true }));
    h.chrome.storage = undefined;
    h.chrome.runtime.id = undefined;
    const event = { detail: JSON.stringify({ url: 'manifest', data: { subtitles: {} } }) };
    assert.doesNotThrow(() => h.window.dispatch('CR_SUBTITLE_DATA', event));
    assert.ok(h.ports[0].disconnected);
    assert.equal(h.intervals.size, 0);
    assert.equal(h.video._dualSubListener, undefined);
    assert.doesNotThrow(() => h.window.dispatch('CR_SUBTITLE_DATA', event));
});

test('a response arriving after runtime invalidation does not touch extension APIs or caches', async () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.chrome.runtime = undefined;
    h.chrome.storage = undefined;
    assert.doesNotThrow(() => h.messages[0].callback({ success: true, data: ['STALE'] }));
    await flush();
    assert.equal(h.cache()[0], undefined);
    assert.equal(h.intervals.size, 0);
});

test('official subtitles render immediately, with no translation request', () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, false, h.settings());
    assert.equal(h.text, 'Official one');
    assert.equal(h.messages.length, 0);
});

test('WebVTT entities render as text without creating HTML', () => {
    const h = harness();
    const parsed = h.context.parseVTT('WEBVTT\n\n00:00.000 --> 00:05.000\nTom &amp; Jerry &lt;hello&gt;');
    h.context.setupContainerAndListen(h.video, h.player, parsed, false, h.settings());
    assert.equal(h.text, 'Tom & Jerry <hello>');
    assert.equal(h.document.getElementById('my-cr-dual-sub-text').innerHTML, '');
});

test('late non-streaming translations cannot write into a new episode', async () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.context.resetSubtitlePipeline();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.messages[0].callback({ success: true, data: ['OLD'] });
    await flush();
    assert.equal(h.cache()[0], undefined);
    assert.equal(h.text, '…');
    h.messages[1].callback({ success: true, data: ['NEW'] });
    await flush();
    assert.equal(h.text, 'NEW');
    assert.equal(h.cache()['[object Object]'], undefined);
});

test('late subtitle downloads cannot mount after switching episodes', async () => {
    const pending = new Map(), rendered = [];
    const h = harness({ fetch: (url, options) => new Promise(resolve => pending.set(url, { resolve, signal: options.signal })) });
    h.context.renderSubtitlesOnVideo = parsed => rendered.push(parsed[0].text);
    const manifest = url => ({ data: { subtitles: { 'zh-CN': { url, format: 'vtt' } } } });
    const old = h.context.initDualSubs(manifest('old'), h.settings());
    h.context.resetSubtitlePipeline();
    assert.equal(pending.get('old').signal.aborted, true);
    const current = h.context.initDualSubs(manifest('new'), h.settings());
    const response = text => ({ ok: true, text: async () => `WEBVTT\n\n00:00.000 --> 00:05.000\n${text}` });
    pending.get('new').resolve(response('NEW')); await current;
    pending.get('old').resolve(response('OLD')); await old;
    assert.deepEqual(rendered, ['NEW']);
});

test('waiting player mounts are cancelled with their episode', () => {
    const h = harness(); h.video = null;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    const oldMount = [...h.intervals.values()].at(-1).fn;
    h.context.resetSubtitlePipeline();
    h.video = { ...h.element(), currentTime: 1 };
    oldMount();
    assert.equal(h.text, undefined);
});

test('healing binds timing to the replacement video element', () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, false, h.settings());
    const oldVideo = h.video;
    h.video = { ...h.element(), currentTime: 12 };
    [...h.intervals.values()].find(item => item.ms === 1000).fn();
    assert.equal(h.text, 'Official two');
    assert.equal(oldVideo._dualSubListener, undefined);
    h.video.currentTime = 1; h.video.dispatch('timeupdate');
    assert.equal(h.text, 'Official one');
});

test('seeking cancels irrelevant work and immediately translates the current cues', async () => {
    const h = harness();
    const manyCues = Array.from({ length: 8 }, (_, i) => ({ cueId: i, start: i * 10, end: i * 10 + 5, text: `Line ${i}` }));
    h.context.setupContainerAndListen(h.video, h.player, manyCues, true, h.settings());
    h.video.dispatch('timeupdate'); h.video.dispatch('timeupdate');
    h.video.currentTime = 51; h.video.dispatch('seeked');
    assert.equal(h.messages.length, 2);
    assert.equal(h.ports[0].disconnected, true);
    h.messages[0].callback({ success: true, data: ['Done'] }); await flush();
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages[1].message.lines[0].id, 5);
});

test('invalid legacy batch settings cannot create an infinite preloading loop', () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, { ...h.settings(), batchSize: -1, concurrency: -2 });
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.lines.length, 1);
});

test('stream failure replaces partial output with source text and reset disconnects ports', async () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ streaming: true }));
    h.ports[0].emit({ type: 'partial', translations: { 0: 'Partial' } });
    assert.equal(h.text, 'Partial▌');
    h.ports[0].emit({ type: 'done', success: false }); await flush();
    assert.equal(h.text, 'Official one');
    assert.equal(h.cache()[0], undefined);
    h.context.resetSubtitlePipeline();
    assert.ok(h.ports.every(port => port.disconnected));
});

test('equal source text in adjacent cues still uses each absolute cue ID', async () => {
    const h = harness();
    const repeated = [{ cueId: 0, start: 0, end: 5, text: 'Yes' }, { cueId: 1, start: 5, end: 10, text: 'Yes' }];
    h.context.setupContainerAndListen(h.video, h.player, repeated, true, h.settings({ batchSize: 2 }));
    h.messages[0].callback({ success: true, data: ['First meaning', 'Second meaning'] }); await flush();
    h.video.currentTime = 5; h.video.dispatch('timeupdate');
    assert.equal(h.text, 'Second meaning');
});

test('subtitle delay updates a paused video immediately; positive values delay subtitles', () => {
    const h = harness(); h.video.currentTime = 10.5;
    h.context.setupContainerAndListen(h.video, h.player, cues, false, h.settings());
    assert.equal(h.text, 'Official two');
    h.change({ subDelay: 1 });
    assert.equal(h.text, '');
    h.change({ subDelay: -1 });
    assert.equal(h.text, 'Official two');
});

test('provider markup remains plain text', async () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.messages[0].callback({ success: true, data: ['<img src=x onerror=alert(1)>'] }); await flush();
    assert.equal(h.text, '<img src=x onerror=alert(1)>');
    assert.equal(h.document.getElementById('my-cr-dual-sub-text').innerHTML, '');
});

test('interceptor omits Authorization headers from broadcast and drops responses from a previous route', async () => {
    const emitted = [], pending = [], listeners = new Map();
    const location = { pathname: '/watch/A/episode', href: 'https://www.crunchyroll.com/watch/A/episode' };
    const window = {
        location,
        fetch: (...args) => new Promise(resolve => pending.push({ args, resolve })),
        addEventListener: (type, fn) => { if (!listeners.has(type)) listeners.set(type, new Set()); listeners.get(type).add(fn); },
        removeEventListener: (type, fn) => listeners.get(type)?.delete(fn),
        dispatchEvent: event => {
            emitted.push(event);
            [...(listeners.get(event.type) || [])].forEach(fn => fn(event));
            return true;
        }
    };
    const context = vm.createContext({
        window, Headers, URL, console, AbortController, setTimeout, clearTimeout,
        CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } }
    });
    vm.runInContext(source('inject.js'), context);
    const response = { ok: true, clone: () => ({ json: async () => ({ subtitles: {} }) }) };
    const first = window.fetch('/playback/v3/A/play', { headers: [['Authorization', 'Bearer example']] });
    pending[0].resolve(response); await first; await flush();
    const firstPayload = JSON.parse(emitted[0].detail);
    assert.deepEqual(firstPayload.options, {}, 'CR_SUBTITLE_DATA must not broadcast Authorization headers');
    assert.equal(firstPayload.episodeId, 'A');
    assert.equal(emitted[0].detail.includes('Bearer example'), false);
    const second = window.fetch('/playback/v3/A/play');
    location.pathname = '/watch/B/episode'; pending[1].resolve(response); await second; await flush();
    assert.equal(emitted.length, 1);
});


const vtt = cues => 'WEBVTT\n\n' + cues.map(([start, end, text]) => {
    const timestamp = value => `${String(Math.floor(value / 60)).padStart(2, '0')}:${String(value % 60).padStart(2, '0')}.000`;
    return `${timestamp(start)} --> ${timestamp(end)}\n${text}`;
}).join('\n\n');
const trackManifest = (subtitles, extra = {}) => ({ url: '/playback/v3/A/play', data: { subtitles, ...extra } });
const emitManifest = (h, manifest) => h.window.dispatch('CR_SUBTITLE_DATA', { detail: JSON.stringify(manifest) });
const completeAll = async (h, from = 0) => {
    let i = from;
    while (i < h.messages.length) {
        const request = h.messages[i++];
        request.callback({ success: true, data: request.message.lines.map(line => `Translated ${line.text}`) });
        await flush();
    }
    return i;
};

test('batch and streaming ports ping while active and stop on completion or cancellation', async () => {
    for (const streaming of [false, true]) {
        const h = harness(); h.video.paused = true;
        h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ streaming }));
        assert.equal(h.ports[0].name, streaming ? 'translate_stream' : 'translate_batch');
        const heartbeat = [...h.intervals.values()].find(timer => timer.ms === 20000);
        heartbeat.fn();
        assert.equal(h.ports[0].sent.at(-1).action, 'ping');
        h.messages[0].callback({ success: true, data: ['Translated'] }); await flush();
        assert.equal([...h.intervals.values()].some(timer => timer.ms === 20000), false);
        h.video.currentTime = 12; h.video.dispatch('seeked');
        assert.equal(h.ports.length, 2);
        h.context.resetSubtitlePipeline();
        assert.ok(h.ports.every(port => port.disconnected));
        assert.equal([...h.intervals.values()].some(timer => timer.ms === 20000), false);
    }
});

test('disconnected requests stop after at most 2 total attempts without caching source text as success', async () => {
    const h = harness(); h.video.paused = true;
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.ports[0].disconnect(); await flush();
    assert.equal(h.text, 'Official one');
    assert.equal(h.cache()[0], undefined);
    // Verify multi-step fake clock advances accurately by dueAt.
    h.advance(500); await flush();
    assert.equal(h.ports.length, 1);
    h.advance(500); await flush();
    assert.equal(h.ports.length, 2);
    h.ports[1].disconnect(); h.advance(10000); await flush();
    assert.equal(h.ports.length, 2);
    assert.equal(h.cache()[0], undefined);
});

test('partial success retries only null entries and keeps translated cues', async () => {
    const h = harness(); h.video.paused = true;
    const simultaneous = [{ cueId: 0, start: 0, end: 5, text: 'One' }, { cueId: 1, start: 0, end: 5, text: 'Two' }];
    h.context.setupContainerAndListen(h.video, h.player, simultaneous, true, h.settings({ batchSize: 2 }));
    h.messages[0].callback({ success: true, data: [null, 'Second'] }); await flush();
    assert.equal(h.cache()[0], undefined); assert.equal(h.cache()[1], 'Second');
    h.advance(1000); await flush();
    assert.deepEqual(Array.from(h.messages[1].message.lines, line => line.id), [0]);
    h.messages[1].callback({ success: true, data: ['First'] }); await flush();
    assert.equal(h.text, 'First\nSecond');
});

test('permanent API errors stop queued work and cancel other active requests', async () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ concurrency: 2 }));
    h.ports[0].emit({ type: 'done', success: false, critical: true, retryable: false }); await flush();
    assert.equal(h.ports.length, 2); assert.ok(h.ports.every(port => port.disconnected));
    h.advance(60000); h.video.dispatch('timeupdate');
    assert.equal(h.ports.length, 2); assert.equal(Object.keys(h.cache()).length, 0);
});

test('paused playback translates current cues only, then preloads at most the configured window', async () => {
    const h = harness(); h.video.paused = true;
    const many = Array.from({ length: 100 }, (_, i) => ({ cueId: i, start: i * 3, end: i * 3 + 2, text: `Line ${i}` }));
    h.context.setupContainerAndListen(h.video, h.player, many, true, h.settings({ batchSize: 10, concurrency: 3, preloadSeconds: 60 }));
    let answered = await completeAll(h);
    assert.equal(answered, 1); assert.equal(Object.keys(h.cache()).length, 1);
    h.video.paused = false; h.video.dispatch('play');
    answered = await completeAll(h, answered);
    assert.equal(Object.keys(h.cache()).length, 21);
    assert.ok(h.messages.every(request => request.message.lines.every(line => line.id <= 20)));
    h.video.currentTime = 62; h.video.dispatch('timeupdate');
    await completeAll(h, answered);
    assert.equal(Object.keys(h.cache()).length, 41);
});

test('explicit whole-episode preloading works and scheduling changes preserve completed translations', async () => {
    let downloads = 0;
    const h = harness({ settings: { transMode: 'force_ai', streaming: false, preloadWholeEpisode: true },
        fetch: async () => { downloads++; return { ok: true, text: async () => vtt(Array.from({ length: 60 }, (_, i) => [i * 3, i * 3 + 2, `Line ${i}`])) }; } });
    emitManifest(h, trackManifest({ 'en-US': { url: 'en', format: 'vtt' } })); await flush();
    await completeAll(h);
    assert.equal(Object.keys(h.cache()).length, 60);
    const requests = h.messages.length;
    h.change({ concurrency: 2, batchSize: 5, rpmLimitEnabled: true, rpmValue: 3, streaming: true }); await flush();
    assert.equal(Object.keys(h.cache()).length, 60);
    assert.equal(h.messages.length, requests); assert.equal(downloads, 1);
});

test('ASS drawing fragments are removed while surrounding text and escapes survive', () => {
    const h = harness();
    const ass = '[Events]\nDialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,{\\p1}m 0 0 l 100 0 100 100{\\p0}\n'
        + 'Dialogue: 0,0:00:00.00,0:00:05.00,Default,,0,0,0,,Before{\\p1}m 0 0 l 5 5{\\p0}After\\hspace\\nsoft\\Nhard';
    const parsed = h.context.parseASS(ass);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].text, 'BeforeAfter\u00a0space\nsoft\nhard');
});

test('fallback shows official cues and translates source cues only in uncovered intervals', async () => {
    const h = harness({ fetch: async url => ({ ok: true, text: async () => url === 'zh'
        ? vtt([[0, 5, '官方字幕']]) : vtt([[0, 5, 'Already covered'], [10, 20, 'Missing dialogue']]) }) });
    await h.context.initDualSubs(trackManifest({ 'zh-CN': { url: 'zh', format: 'vtt' }, 'en-US': { url: 'en', format: 'vtt' } }), h.settings());
    assert.equal(h.text, '官方字幕');
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.lines[0].text, 'Missing dialogue');
    assert.equal(typeof h.messages[0].message.lines[0].id, 'number');
    h.messages[0].callback({ success: true, data: ['补译对白'] }); await flush();
    h.video.currentTime = 12; h.video.dispatch('timeupdate');
    assert.equal(h.text, '补译对白');
    assert.equal([...h.intervals.values()].filter(timer => timer.ms === 1000).length, 1);
});

test('official subtitles mount while a slow source is loading and survive source failure', async () => {
    let rejectSource;
    const h = harness({ fetch: async url => url === 'zh' ? { ok: true, text: async () => vtt([[0, 5, '官方字幕']]) }
        : new Promise((_, reject) => { rejectSource = reject; }) });
    const loading = h.context.initDualSubs(trackManifest({ 'zh-CN': { url: 'zh', format: 'vtt' }, 'en-US': { url: 'en', format: 'vtt' } }), h.settings());
    await flush(); assert.equal(h.text, '官方字幕');
    rejectSource(new Error('temporary source failure')); await loading;
    assert.equal(h.text, '官方字幕'); assert.equal(h.messages.length, 0);
    assert.equal([...h.intervals.values()].filter(timer => timer.ms === 1000).length, 1);
});

test('force AI can translate an available non-English subtitle source', async () => {
    const h = harness({ fetch: async () => ({ ok: true, text: async () => vtt([[0, 5, 'Bonjour']]) }) });
    await h.context.initDualSubs(trackManifest({ 'fr-FR': { url: 'fr', format: 'vtt' } }), h.settings({ transMode: 'force_ai' }));
    assert.equal(h.messages[0].message.lines[0].text, 'Bonjour');
    assert.equal(typeof h.messages[0].message.lines[0].id, 'number');
});

test('the same manifest can retry a failed subtitle download and refresh signed track URLs', async () => {
    const downloads = [];
    const h = harness({ settings: { transMode: 'native' }, fetch: async url => {
        downloads.push(url); if (downloads.length === 1) throw new Error('Temporary download failure');
        return { ok: true, text: async () => vtt([[0, 5, url]]) };
    } });
    const manifest = trackManifest({ 'zh-CN': { url: 'signed-old', format: 'vtt' } });
    emitManifest(h, manifest); await flush();
    emitManifest(h, manifest); await flush();
    assert.equal(h.text, 'signed-old'); assert.equal(downloads.length, 2);
    emitManifest(h, manifest); await flush(); assert.equal(downloads.length, 2);
    emitManifest(h, trackManifest({ 'zh-CN': { url: 'signed-new', format: 'vtt' } })); await flush();
    assert.equal(h.text, 'signed-new'); assert.equal(downloads.length, 3);
});

test('cross-track lookups share one metadata download and release its temporary playback token once', async () => {
    const calls = [];
    const h = harness({ fetch: async (url, options) => {
        calls.push({ url, method: options.method || 'GET' });
        return { ok: true, json: async () => ({ subtitles: {}, assetId: 'asset', token: 'temporary' }) };
    } });
    const loading = h.context.initDualSubs(trackManifest({}, { versions: [{ guid: 'ORIGINAL', audio_locale: 'ja-JP', original: true }] }), h.settings());
    h.advance(2500); await loading;
    assert.deepEqual(calls.map(call => call.method), ['GET', 'DELETE']);
    assert.match(calls[0].url, /ORIGINAL\/play\?cr_cross_track=1/);
    assert.match(calls[1].url, /token\/asset\/temporary$/);
});

test('fallback still searches another audio version when the only local track is the partial target track', async () => {
    const h = harness({ fetch: async (url, options) => {
        if (options.method === 'DELETE') return { ok: true };
        if (url === 'zh') return { ok: true, text: async () => vtt([[0, 5, '标牌']]) };
        if (url === 'en') return { ok: true, text: async () => vtt([[10, 20, 'Missing dialogue']]) };
        return { ok: true, json: async () => ({ captions: { 'en-US': { url: 'en', format: 'vtt' } }, assetId: 'asset', token: 'temporary' }) };
    } });
    const loading = h.context.initDualSubs(trackManifest({ 'zh-CN': { url: 'zh', format: 'vtt' } }, { versions: [{ guid: 'ORIGINAL', audio_locale: 'ja-JP', original: true }] }), h.settings());
    await flush(); assert.equal(h.text, '标牌');
    h.advance(2500); await loading;
    assert.equal(h.messages[0].message.lines[0].text, 'Missing dialogue');
});


/** Connect the real content and worker implementations through paired Chrome ports. */
function attachBackground(h, fetch, options = {}) {
    let onConnect, onMessage;
    const context = vm.createContext({ fetch, URL, AbortController, TextDecoder, TextEncoder, console, crypto: options.crypto,
        Date: h.context.Date, setTimeout: h.context.setTimeout, clearTimeout: h.context.clearTimeout,
        chrome: { storage: options.storage, runtime: { onMessage: { addListener(listener) { onMessage = listener; } }, onConnect: { addListener(listener) { onConnect = listener; } } },
            i18n: { getMessage: key => key } } });
    vm.runInContext(source('settings.js'), context);
    vm.runInContext(source('background.js'), context);
    h.chrome.runtime.sendMessage = (message, callback) => onMessage(message, {}, callback);
    h.chrome.runtime.connect = ({ name }) => {
        const frontMessages = [], backMessages = [], frontDisconnect = [], backDisconnect = [];
        let disconnected = false;
        const close = () => {
            if (disconnected) return;
            disconnected = true;
            frontDisconnect.forEach(listener => listener());
            backDisconnect.forEach(listener => listener());
        };
        const front = { name, sent: [], get disconnected() { return disconnected; },
            onMessage: { addListener: listener => frontMessages.push(listener) },
            onDisconnect: { addListener: listener => frontDisconnect.push(listener) },
            postMessage(message) { this.sent.push(message); if (!disconnected) backMessages.forEach(listener => listener(message)); }, disconnect: close };
        const back = { name,
            onMessage: { addListener: listener => backMessages.push(listener) },
            onDisconnect: { addListener: listener => backDisconnect.push(listener) },
            postMessage: message => { if (!disconnected) frontMessages.forEach(listener => listener(message)); }, disconnect: close };
        onConnect(back); h.ports.push(front); return front;
    };
    return context;
}

function completionResponse(ids, streaming) {
    const content = ids.map(id => `[ID:${id}] Translation ${id}`).join('\n');
    const choices = [{ message: { content }, finish_reason: 'stop' }];
    if (!streaming) return new Response(JSON.stringify({ choices }), { headers: { 'Content-Type': 'application/json' } });
    const delta = { choices: [{ delta: { content }, finish_reason: 'stop' }] };
    return new Response(`data: ${JSON.stringify(delta)}\n\ndata: [DONE]\n\n`, { headers: { 'Content-Type': 'text/event-stream' } });
}
const requestedIds = options => [...JSON.parse(options.body).messages.at(-1).content.matchAll(/\[ID:(\d+)\]/g)].map(match => Number(match[1]));

test('actual init, batch/stream ports and worker agree on numeric PAL IDs and successful results', async () => {
    for (const streaming of [false, true]) {
        const h = harness({ fetch: async () => ({ ok: true, text: async () => vtt([[0, 5, 'Hello']]) }) });
        h.video.paused = true;
        const requests = [];
        attachBackground(h, async (_, options) => { const ids = requestedIds(options); requests.push(ids); return completionResponse(ids, streaming); });
        await h.context.initDualSubs(trackManifest({ 'en-US': { url: 'en', format: 'vtt' } }), h.settings({ streaming, transMode: 'force_ai', reasoningEnabled: false }));
        await flush(); await flush();
        assert.deepEqual(requests, [[0]]);
        assert.equal(h.text, 'Translation 0'); assert.equal(h.cache()[0], 'Translation 0');
        assert.equal(h.ports[0].disconnected, true);
    }
});

test('real worker null entries are retried individually through both port protocols', async () => {
    for (const streaming of [false, true]) {
        const h = harness({ fetch: async () => ({ ok: true, text: async () => vtt([[0, 5, 'Hello'], [0, 5, 'World'], [0, 5, 'Again']]) }) });
        h.video.paused = true;
        const requests = [];
        attachBackground(h, async (_, options) => {
            const ids = requestedIds(options); requests.push(ids);
            return completionResponse(requests.length === 1 ? ids.slice(0, 2) : ids, streaming);
        });
        await h.context.initDualSubs(trackManifest({ 'en-US': { url: 'en', format: 'vtt' } }), h.settings({ streaming, transMode: 'force_ai', batchSize: 3, autoRepairEnabled: false, reasoningEnabled: false }));
        await flush(); await flush();
        assert.equal(h.cache()[0], 'Translation 0'); assert.equal(h.cache()[1], 'Translation 1'); assert.equal(h.cache()[2], undefined);
        h.advance(1000); await flush(); await flush();
        assert.deepEqual(requests, [[0, 1, 2], [2]]);
        assert.equal(h.text, 'Translation 0\nTranslation 1\nTranslation 2');
    }
});

test('resetting a real content session aborts the worker HTTP request for both port protocols', async () => {
    for (const streaming of [false, true]) {
        const h = harness({ fetch: async () => ({ ok: true, text: async () => vtt([[0, 5, 'Hello']]) }) });
        let signal;
        attachBackground(h, (_, options) => { signal = options.signal; return new Promise(() => {}); });
        await h.context.initDualSubs(trackManifest({ 'en-US': { url: 'en', format: 'vtt' } }), h.settings({ streaming, transMode: 'force_ai' }));
        await flush(); assert.ok(signal); assert.equal(signal.aborted, false);
        h.context.resetSubtitlePipeline(); await flush();
        assert.equal(signal.aborted, true); assert.equal(h.ports[0].disconnected, true);
        assert.equal(Object.keys(h.cache()).length, 0);
    }
});

test('a backward seek reserves a slot for the current cue even when old work remains inside the window', () => {
    const h = harness(); h.video.currentTime = 31;
    const many = Array.from({ length: 30 }, (_, i) => ({ cueId: i, start: i * 3, end: i * 3 + 2, text: `Line ${i}` }));
    h.context.setupContainerAndListen(h.video, h.player, many, true, h.settings({ concurrency: 3, batchSize: 1 }));
    assert.deepEqual(h.messages.map(request => request.message.lines[0].id), [10, 11, 12]);
    h.video.currentTime = 1; h.video.dispatch('seeked');
    assert.equal(h.messages.length, 4);
    assert.equal(h.messages[3].message.lines[0].id, 0);
    assert.equal(h.ports[2].disconnected, true);
    assert.equal(h.ports[0].disconnected, false);
});

test('color-only storage updates do not rerun timing or translation scheduling', () => {
    const h = harness();
    h.context.setupContainerAndListen(h.video, h.player, cues, false, h.context.CRSettings.normalize());
    let timeReads = 0;
    Object.defineProperty(h.video, 'currentTime', { get() { timeReads++; return 1; } });
    h.change({ subColor: '#abcdef', subBgOpacity: 30 });
    assert.equal(timeReads, 0);
    h.change({ subDelay: 1 });
    assert.ok(timeReads > 0);
});


function toolsProbe() {
    let callbacks, refreshes = 0, removes = 0;
    return {
        api: { setup(_, value) { callbacks = value; }, refresh() { refreshes++; }, remove() { removes++; } },
        get callbacks() { return callbacks; }, get refreshes() { return refreshes; }, get removes() { return removes; }
    };
}
async function until(predicate) {
    for (let i = 0; i < 100; i++) { if (predicate()) return; await flush(); }
    assert.ok(predicate(), 'asynchronous result did not settle');
}

test('tools history is lazy, distinguishes official cues and updates only completed translations', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api }); h.video.paused = true;
    const mixed = [
        { cueId: 0, start: 0, end: 5, text: 'Official', needsTranslation: false },
        { cueId: 1, start: 0, end: 5, text: 'Source', needsTranslation: true }
    ];
    h.context.setupContainerAndListen(h.video, h.player, mixed, true, h.settings({ streaming: true }));
    const original = probe.callbacks.getHistory();
    assert.equal(original[0].isAI, false); assert.equal(original[0].translation, '');
    assert.equal(original[1].source, 'Source'); assert.equal(original[1].translation, '');
    assert.equal(probe.callbacks.getHistory(), original);
    h.ports[0].emit({ type: 'partial', translations: { 1: 'Partial' } });
    assert.equal(probe.callbacks.getHistory(), original);
    h.messages[0].callback({ success: true, data: ['Completed'] }); await flush();
    const complete = probe.callbacks.getHistory();
    assert.notEqual(complete, original); assert.equal(complete[1].translation, 'Completed');
    const refreshes = probe.refreshes;
    for (let i = 0; i < 100; i++) h.video.dispatch('timeupdate');
    assert.equal(probe.refreshes, refreshes);
    assert.equal(probe.callbacks.getHistory(), complete);
    const oldCallbacks = probe.callbacks;
    h.context.resetSubtitlePipeline();
    assert.equal(oldCallbacks.getHistory().length, 0); assert.equal(oldCallbacks.getStatus().canRetry, false);
    assert.ok(probe.removes > 0);
});

test('retranslating current cues bypasses saved results and preserves other completed subtitles', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api });
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ batchSize: 2 }));
    h.messages[0].callback({ success: true, data: ['First', 'Second'] }); await flush();
    assert.equal(probe.callbacks.getStatus().completed, 2);
    assert.equal((await probe.callbacks.onRetryCurrent()).success, true);
    assert.equal(h.messages.length, 2);
    assert.deepEqual(Array.from(h.messages[1].message.lines, line => line.id), [0]);
    assert.equal(h.messages[1].message.bypassCache, true);
    assert.equal(h.cache()[0], undefined); assert.equal(h.cache()[1], 'Second');
    assert.equal(probe.callbacks.getStatus().canRetry, false);
    assert.equal((await probe.callbacks.onRetryCurrent()).success, false);
    h.messages[1].callback({ success: true, data: ['Fresh first'] }); await flush();
    assert.equal(h.cache()[0], 'Fresh first'); assert.equal(h.cache()[1], 'Second');
    assert.equal(probe.callbacks.getStatus().completed, 2);
});

test('manual retry cancels conflicting work and separates bypassed current cues from future work', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api });
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ batchSize: 2 }));
    assert.equal((await probe.callbacks.onRetryCurrent()).success, true);
    assert.equal(h.ports[0].disconnected, true);
    assert.deepEqual(Array.from(h.messages[1].message.lines, line => line.id), [0]);
    h.messages[0].callback({ success: true, data: ['Stale', 'Stale future'] }); await flush();
    assert.equal(h.cache()[0], undefined); assert.equal(h.cache()[1], undefined);
    h.messages[1].callback({ success: true, data: ['Fresh'] }); await flush();
    assert.deepEqual(Array.from(h.messages[2].message.lines, line => line.id), [1]);
    assert.equal(h.messages[2].message.bypassCache, false);
});

test('manual retry can recover a stopped request and never exposes provider credentials in status', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api }); h.video.paused = true;
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ apiKey: 'top-secret', apiUrl: 'https://user:pass@example.test/?token=hidden' }));
    h.ports[0].emit({ type: 'done', success: false, critical: true, retryable: false,
        error: 'Request top-secret failed https://user:pass@example.test/?token=hidden Authorization: Bearer another-token' });
    const status = probe.callbacks.getStatus();
    assert.equal(status.phase, 'error'); assert.equal(status.canRetry, true);
    assert.doesNotMatch(status.error, /top-secret|user:pass|hidden|another-token/);
    await probe.callbacks.onRetryCurrent();
    assert.equal(h.messages.length, 2); assert.equal(h.messages[1].message.bypassCache, true);
    h.messages[1].callback({ success: true, data: ['Recovered'] }); await flush();
    assert.equal(h.cache()[0], 'Recovered'); assert.equal(probe.callbacks.getStatus().error, undefined);
    h.video.currentTime = 7; h.video.dispatch('timeupdate');
    assert.equal((await probe.callbacks.onRetryCurrent()).success, false);
    assert.equal(h.messages.length, 2);
});

test('tools seeking applies subtitle delay without changing paused state', () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api }); h.video.paused = true;
    h.context.setupContainerAndListen(h.video, h.player, cues, false, h.settings({ subDelay: 2 }));
    probe.callbacks.onSeek(10);
    assert.equal(h.video.currentTime, 12); assert.equal(h.video.paused, true); assert.equal(h.text, 'Official two');
});

test('status reports background wait/translation/cache phases with consistent cue counts', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api });
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ batchSize: 2 }));
    assert.equal(probe.callbacks.getStatus().queued, 2); assert.equal(probe.callbacks.getStatus().active, 0);
    h.ports[0].emit({ type: 'status', phase: 'rate_limited', retryAfterMs: 5000 });
    let status = probe.callbacks.getStatus();
    assert.equal(status.phase, 'rate_limited'); assert.equal(status.retryAfterMs, 5000);
    h.ports[0].emit({ type: 'status', phase: 'cache', cacheHits: 1 });
    h.ports[0].emit({ type: 'status', phase: 'cache', cacheHits: 1 });
    status = probe.callbacks.getStatus();
    assert.equal(status.cacheHits, 1); assert.equal(status.active, 2); assert.equal(status.queued, 0);
    h.ports[0].emit({ type: 'status', phase: 'translating' });
    assert.equal(probe.callbacks.getStatus().phase, 'translating');
    h.messages[0].callback({ success: true, data: ['One', 'Two'] }); await flush();
    status = probe.callbacks.getStatus();
    assert.equal(status.completed, 2); assert.equal(status.total, 2); assert.equal(status.phase, 'complete');
});

test('clearing saved cache preserves local results and cache storage changes never enter settings', async () => {
    const probe = toolsProbe(), h = harness({ tools: probe.api }); h.video.paused = true;
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings());
    h.messages[0].callback({ success: true, data: ['Keep local'] }); await flush();
    let clears = 0;
    h.chrome.runtime.sendMessage = (message, callback) => { assert.equal(message.action, 'clear_translation_cache'); clears++; callback({ success: true }); };
    assert.equal((await probe.callbacks.onClearCache()).success, true);
    assert.equal(clears, 1); assert.equal(h.cache()[0], 'Keep local'); assert.equal(h.messages.length, 1);
    const refreshes = probe.refreshes;
    h.change({ crTranslationCacheV1: { version: 1, entries: [['opaque', 'Saved translation']] } });
    assert.equal(probe.refreshes, refreshes);
    assert.equal(vm.runInContext('Object.hasOwn(currentSettings, "crTranslationCacheV1")', h.context), false);
    h.video.currentTime = 12; h.video.dispatch('seeked');
    assert.equal(Object.hasOwn(h.messages[1].message.settings, 'crTranslationCacheV1'), false);
});

test('cache context hashes the whole track and episode while ignoring signed download URLs', async () => {
    const h = harness({ crypto: webcrypto });
    const tracks = cues.map(cue => ({ ...cue, needsTranslation: true }));
    const first = await h.context.createTranslationCacheContext({ url: '/playback/v3/A/play?token=old', pagePathname: '/watch/A/old-slug' }, tracks);
    const refreshed = await h.context.createTranslationCacheContext({ url: '/playback/v3/A/play?token=new', pagePathname: '/watch/A/new-slug' }, tracks);
    assert.match(first, /^track-v1:[a-f0-9]{64}$/); assert.equal(refreshed, first);
    const changed = tracks.map((cue, i) => i ? { ...cue, start: cue.start + 1 } : cue);
    assert.notEqual(await h.context.createTranslationCacheContext({ pagePathname: '/watch/A/episode' }, changed), first);
    assert.notEqual(await h.context.createTranslationCacheContext({ pagePathname: '/watch/B/episode' }, tracks), first);
});

test('real batch/stream worker cache survives reload, retry bypasses it, and clear preserves playback', async () => {
    for (const streaming of [false, true]) {
    const probe = toolsProbe(), saved = {}, requests = [];
    const h = harness({ tools: probe.api, crypto: webcrypto,
        fetch: async () => ({ ok: true, text: async () => vtt([[0, 5, 'Hello original']]) }) });
    h.video.paused = true;
    const storage = { local: {
        async get(key) { return { [key]: saved[key] }; },
        async set(values) { Object.assign(saved, values); h.change(values); }
    } };
    attachBackground(h, async (_, options) => {
        requests.push(options);
        const content = requestedIds(options).map(id => `[ID:${id}] Version ${requests.length}`).join('\n');
        if (streaming) {
            return new Response(`data: ${JSON.stringify({ choices: [{ delta: { content }, finish_reason: 'stop' }] })}\n\ndata: [DONE]\n\n`,
                { headers: { 'Content-Type': 'text/event-stream' } });
        }
        return new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] }));
    }, { storage, crypto: webcrypto });
    const initialize = async signedUrl => {
        await h.context.initDualSubs(trackManifest({ 'en-US': { url: signedUrl, format: 'vtt' } }), h.settings({ streaming, transMode: 'force_ai', reasoningEnabled: false }));
        await until(() => h.cache()[0]); await flush();
    };
    await initialize('signed-old');
    const firstContext = h.ports[0].sent[0].cacheContext;
    assert.match(firstContext, /^track-v1:[a-f0-9]{64}$/);
    assert.equal(h.ports[0].sent[0].lines[0].start, 0); assert.equal(h.ports[0].sent[0].lines[0].end, 5);
    assert.equal(requests.length, 1); assert.equal(h.cache()[0], 'Version 1');
    h.context.resetSubtitlePipeline(); await initialize('signed-new');
    assert.equal(requests.length, 1); assert.equal(h.cache()[0], 'Version 1');
    assert.equal(probe.callbacks.getStatus().cacheHits, 1);
    assert.equal(h.ports.at(-1).sent[0].cacheContext, firstContext);
    assert.equal((await probe.callbacks.onRetryCurrent()).success, true);
    await until(() => h.cache()[0] === 'Version 2'); await flush();
    assert.equal(requests.length, 2); assert.equal(h.ports.at(-1).sent[0].bypassCache, true);
    assert.equal((await probe.callbacks.onClearCache()).success, true);
    assert.equal(saved.crTranslationCacheV1.entries.length, 0);
    assert.equal(h.cache()[0], 'Version 2'); assert.equal(requests.length, 2);
    h.context.resetSubtitlePipeline(); await initialize('signed-again');
    assert.equal(requests.length, 3); assert.equal(h.cache()[0], 'Version 3');
    assert.doesNotMatch(JSON.stringify(saved), /Hello original|signed-old|apiUrl|apiKey/);
    }
});


/** Minimal connected tree with real containment and rectangles for native-player resolution. */
function nativePlayerTree(h) {
    const rectangle = (width = 800, height = 450, left = 20, top = 30) => ({ left, top, width, height, right: left + width, bottom: top + height });
    const makeNode = (tagName = 'DIV', bounds = rectangle()) => {
        const node = h.element(), append = node.appendChild;
        Object.assign(node, { tagName, ownerDocument: h.document, children: [], bounds, rectReads: 0,
            contains(candidate) { for (let item = candidate; item; item = item.parentElement) if (item === this) return true; return false; },
            getBoundingClientRect() { this.rectReads++; return this.bounds; },
            querySelector(selector) {
                for (const child of this.children) {
                    if (child.testId && selector === `[data-testid="${child.testId}"]`) return child;
                    const found = child.querySelector?.(selector); if (found) return found;
                }
                return null;
            },
            appendChild(child) {
                if (child.parentElement?.children) child.parentElement.children = child.parentElement.children.filter(item => item !== child);
                append.call(this, child); this.children.push(child);
            },
            detach() {
                const disconnect = item => { item.isConnected = false; item.children?.forEach(disconnect); };
                disconnect(this);
            }
        });
        return node;
    };
    h.document.querySelector = selector => selector === 'video' ? h.video : null;
    const getElementById = h.document.getElementById;
    h.document.getElementById = id => {
        const node = getElementById(id); return node?.isConnected === false ? null : node;
    };
    const makePlayer = (options = {}) => {
        const root = makeNode('DIV', options.rootBounds || rectangle());
        const media = makeNode(), video = makeNode('VIDEO', options.videoBounds || rectangle());
        video.currentTime = options.time ?? 1;
        root.appendChild(media); media.appendChild(video); h.document.body.appendChild(root);
        const addStack = () => {
            const controls = makeNode(), stack = makeNode(); stack.testId = 'bottom-right-controls-stack';
            controls.appendChild(stack); root.appendChild(controls); return stack;
        };
        const stack = options.withStack === false ? null : addStack();
        return { root, media, video, stack, addStack };
    };
    return { makeNode, makePlayer, rectangle };
}

test('native video and bottom-right control stack resolve a player without legacy container selectors', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer(); h.video = player.video;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    assert.equal(h.text, 'Official one');
    assert.equal(h.document.getElementById('my-cr-dual-sub-container').parentElement, player.root);
    assert.equal(h.document.getElementById('cr-inplayer-controls-wrapper').parentElement, player.root);
    h.context.showToast('Native player');
    assert.equal(h.document.getElementById('cr-dual-sub-toast').parentElement, player.root);
    const reads = player.video.rectReads + player.root.rectReads;
    [...h.intervals.values()].find(timer => timer.ms === 1000).fn();
    assert.equal(player.video.rectReads + player.root.rectReads, reads, 'a verified live root is reused without new layout measurements');
    assert.equal(h.intervals.size, 2, 'only existing route and renderer heartbeats remain');
});

test('a left control stack does not select a narrower root before the right controls arrive', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer({ withStack: false }); h.video = player.video;
    const leftStack = tree.makeNode(); leftStack.testId = 'bottom-left-controls-stack'; player.media.appendChild(leftStack);
    assert.equal(h.context.findPlayerContainer(player.video), null);
    const rightStack = player.addStack();
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
    assert.equal(player.root.querySelector('[data-testid="bottom-right-controls-stack"]'), rightStack);
    assert.equal(player.media.querySelector('[data-testid="bottom-right-controls-stack"]'), null);
});

test('native player replacement reparents subtitles/tools and binds the replacement video', () => {
    const seenPlayers = [], probe = toolsProbe();
    const setup = probe.api.setup;
    probe.api.setup = (player, callbacks) => { seenPlayers.push(player); setup(player, callbacks); };
    const h = harness({ tools: probe.api }), tree = nativePlayerTree(h), first = tree.makePlayer(); h.video = first.video;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    first.root.detach();
    const second = tree.makePlayer({ time: 12 }); h.video = second.video;
    [...h.intervals.values()].find(timer => timer.ms === 1000).fn();
    assert.equal(h.text, 'Official two');
    assert.equal(first.video._dualSubListener, undefined);
    assert.equal(h.document.getElementById('my-cr-dual-sub-container').parentElement, second.root);
    assert.equal(seenPlayers.at(-1), second.root);
    second.video.currentTime = 1; second.video.dispatch('timeupdate');
    assert.equal(h.text, 'Official one'); assert.equal(h.intervals.size, 2);
});

test('native discovery retries zero layout and a delayed control stack without caching failure', () => {
    const h = harness(), tree = nativePlayerTree(h);
    const player = tree.makePlayer({ withStack: false, videoBounds: tree.rectangle(0, 0) }); h.video = player.video;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    const mount = [...h.intervals.values()].at(-1).fn;
    assert.equal(h.text, undefined);
    player.video.bounds = tree.rectangle(); mount();
    assert.equal(h.text, undefined);
    player.addStack(); mount();
    assert.equal(h.text, 'Official one'); assert.equal(h.intervals.size, 2);
});

test('known player roots are usable before the native controls arrive', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer({ withStack: false }); h.video = player.video;
    h.document.querySelector = selector => selector === 'video' ? h.video : selector === '.bitmovinplayer-container' ? player.root : null;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    assert.equal(h.text, 'Official one');
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
});

test('the common native player root takes priority over a legacy video wrapper beside the toolbar', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer(); h.video = player.video;
    player.video.closest = () => player.media;
    h.document.querySelector = selector => selector === 'video' ? h.video : selector === '.bitmovinplayer-container' ? player.media : null;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    assert.equal(h.document.getElementById('my-cr-dual-sub-container').parentElement, player.root);
    assert.equal(h.document.getElementById('cr-inplayer-controls-wrapper').parentElement, player.root);
    assert.equal(h.context.findPlayerContainer(player.video).querySelector('[data-testid="bottom-right-controls-stack"]'), player.stack);
    const reads = player.video.rectReads + player.media.rectReads + player.root.rectReads;
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
    assert.equal(player.video.rectReads + player.media.rectReads + player.root.rectReads, reads);
});

test('a late sibling toolbar upgrades the temporary legacy root during the existing heartbeat', () => {
    const seenPlayers = [], probe = toolsProbe(), setup = probe.api.setup;
    probe.api.setup = (player, callbacks) => { seenPlayers.push(player); setup(player, callbacks); };
    const h = harness({ tools: probe.api }), tree = nativePlayerTree(h), player = tree.makePlayer({ withStack: false }); h.video = player.video;
    player.video.closest = () => player.media;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    assert.equal(h.document.getElementById('my-cr-dual-sub-container').parentElement, player.media);
    assert.equal(h.context.findPlayerContainer(player.video), player.media);
    assert.equal(player.video.rectReads + player.media.rectReads + player.root.rectReads, 0, 'no layout measurements while native controls are absent');
    const stack = player.addStack();
    [...h.intervals.values()].find(timer => timer.ms === 1000).fn();
    assert.equal(h.document.getElementById('my-cr-dual-sub-container').parentElement, player.root);
    assert.equal(h.document.getElementById('cr-inplayer-controls-wrapper').parentElement, player.root);
    assert.equal(seenPlayers.at(-1), player.root);
    assert.equal(player.root.querySelector('[data-testid="bottom-right-controls-stack"]'), stack);
    assert.equal(h.text, 'Official one'); assert.equal(h.intervals.size, 2);
});

test('player resolution rejects unrelated legacy roots, document roots and oversized site wrappers', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer(); h.video = player.video;
    const unrelated = tree.makeNode();
    h.document.querySelector = selector => selector === 'video' ? h.video : selector === '.bitmovinplayer-container' ? unrelated : null;
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
    player.root.detach();
    const oversized = tree.makePlayer({ rootBounds: tree.rectangle(1200, 1100) }); h.video = oversized.video;
    h.document.querySelector = selector => selector === 'video' ? h.video : selector === '.bitmovinplayer-container' ? h.document.body : null;
    assert.equal(h.context.findPlayerContainer(oversized.video), null);
    h.context.showToast('Must not attach to the page');
    assert.equal(h.document.getElementById('cr-dual-sub-toast'), null);
});

test('a relocated native stack invalidates the remembered root even when the video is unchanged', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer(); h.video = player.video;
    player.video.closest = () => player.media;
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
    const outer = tree.makeNode('DIV', tree.rectangle(804, 454, 18, 28));
    h.document.body.appendChild(outer); outer.appendChild(player.root); outer.appendChild(player.stack);
    assert.equal(h.context.findPlayerContainer(player.video), outer);
});

test('removed controls fall back temporarily and replacement sibling controls are discovered', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer(); h.video = player.video;
    player.video.closest = () => player.media;
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
    player.stack.detach();
    player.stack.parentElement.children = [];
    assert.equal(h.context.findPlayerContainer(player.video), player.media);
    player.addStack();
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
});

test('player resolution allows normal letterboxing, pillarboxing, and controls bar margins', () => {
    const h = harness(), tree = nativePlayerTree(h);
    // 模拟居中播放的 16:9 视频在 1000x550 容器中（左右各 100px 黑边，高差 100px）
    const player = tree.makePlayer({
        rootBounds: tree.rectangle(1000, 550, 0, 0),
        videoBounds: tree.rectangle(800, 450, 100, 50)
    });
    h.video = player.video;
    assert.equal(h.context.findPlayerContainer(player.video), player.root);
});

test('player controls are proactively mounted when a player is discovered before subtitles arrive', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer();
    h.video = player.video;
    h.document.querySelector = selector => selector === 'video' ? h.video : null;
    const pathTimer = [...h.intervals.values()].find(timer => timer.ms === 500);
    pathTimer.fn();
    assert.equal(h.document.getElementById('cr-inplayer-controls-wrapper').parentElement, player.root);
});

test('sliding preload window batches future cues instead of firing one request per cue', async () => {
    const h = harness();
    h.video.currentTime = 0;
    h.video.paused = false;
    const many = Array.from({ length: 100 }, (_, i) => ({ cueId: i, start: i * 3, end: i * 3 + 2, text: `Line ${i}` }));
    h.context.setupContainerAndListen(h.video, h.player, many, true, h.settings({ batchSize: 30, concurrency: 5, preloadSeconds: 60 }));
    assert.equal(h.messages.length, 1);
    assert.equal(h.messages[0].message.lines.length, 21);
    await completeAll(h);

    for (let t = 3; t <= 42; t += 3) {
        h.video.currentTime = t;
        h.video.dispatch('timeupdate');
    }
    assert.equal(h.messages.length, 1, 'non-urgent future cues should accumulate instead of firing 1-by-1');

    h.video.currentTime = 43;
    h.video.dispatch('timeupdate');
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages[1].message.lines[0].id, 21);
    assert.equal(h.messages[1].message.lines.length, 14);
});

test('held future cues flush immediately once a full batchSize accumulates', async () => {
    const h = harness();
    h.video.currentTime = 0;
    h.video.paused = false;
    const dense = Array.from({ length: 120 }, (_, i) => ({ cueId: i, start: i, end: i + 0.8, text: `Dense ${i}` }));
    h.context.setupContainerAndListen(h.video, h.player, dense, true, h.settings({ batchSize: 30, concurrency: 5, preloadSeconds: 60 }));
    assert.equal(h.messages.length, 2);
    assert.equal(h.messages[0].message.lines.length, 30);
    assert.equal(h.messages[1].message.lines.length, 30);
    await completeAll(h);

    for (let t = 1; t <= 28; t++) {
        h.video.currentTime = t;
        h.video.dispatch('timeupdate');
    }
    assert.equal(h.messages.length, 2, 'partial tail stays held while < batchSize and > urgentLead');

    h.video.currentTime = 29;
    h.video.dispatch('timeupdate');
    assert.equal(h.messages.length, 3);
    assert.equal(h.messages[2].message.lines.length, 30);
    assert.equal(h.messages[2].message.lines[0].id, 60);
});

test('parseASS handles dynamic Format columns, \\r and bare \\p resets, escaped braces, and merges multi-layer/frame-tracked signs', () => {
    const h = harness();
    const customFormatAss = [
        '[Events]',
        'Format: Start, End, Style, Text',
        'Dialogue: 0:00:01.00,0:00:03.00,Sign,{\\p1}m 0 0 l 10 10{\\r}Reset visible',
        'Dialogue: 0:00:04.00,0:00:06.00,Sign,{\\p1}m 0 0 l 10 10{\\p}Bare p visible \\{literal\\}',
        'Dialogue: 0:00:07.00,0:00:07.00,Default,Zero duration marker'
    ].join('\n');
    const parsedCustom = h.context.parseASS(customFormatAss);
    assert.equal(parsedCustom.length, 2);
    assert.equal(parsedCustom[0].text, 'Reset visible');
    assert.equal(parsedCustom[1].text, 'Bare p visible {literal}');

    // Multi-layer glow + 24fps Mocha frame-tracked sign interleaved with spoken dialogue.
    const frames = [];
    for (let i = 0; i < 60; i++) {
        const s = (10 + i * 0.04).toFixed(2);
        const e = (10 + (i + 1) * 0.04).toFixed(2);
        frames.push(`Dialogue: 0,0:00:${s},0:00:${e},Sign,,0,0,0,,{\\pos(${100 + i},50)}School Gate`);
        frames.push(`Dialogue: 1,0:00:${s},0:00:${e},Sign,,0,0,0,,{\\pos(${100 + i},50)\\bord2}School Gate`);
    }
    frames.push('Dialogue: 0,0:00:10.50,0:00:12.00,Default,,0,0,0,,Good morning!');
    const parsedTracked = h.context.parseASS('[Events]\n' + frames.join('\n'));
    assert.equal(parsedTracked.length, 2);
    assert.equal(parsedTracked[0].text, 'School Gate');
    assert.ok(parsedTracked[0].start === 10 && parsedTracked[0].end >= 12.39);
    assert.equal(parsedTracked[1].text, 'Good morning!');
});

test('renderActive deduplicates identical simultaneous lines and reuses completed episode translations by text', async () => {
    const h = harness();
    h.video.currentTime = 1;
    h.video.paused = false;
    const repeatedLater = [
        { cueId: 0, start: 0, end: 5, text: 'School Gate' },
        { cueId: 1, start: 0, end: 5, text: 'School Gate' },
        { cueId: 2, start: 100, end: 105, text: '  School Gate  ' }
    ];
    h.context.setupContainerAndListen(h.video, h.player, repeatedLater, true, h.settings({ batchSize: 1, concurrency: 1 }));
    h.messages[0].callback({ success: true, data: ['校门'] }); await flush();
    // Cue 1 is satisfied immediately from in-episode text map without firing a second request,
    // and simultaneous identical translations deduplicate on screen.
    assert.equal(h.messages.length, 1);
    assert.equal(h.text, '校门');
    h.video.currentTime = 101;
    h.video.dispatch('seeked');
    assert.equal(h.messages.length, 1, 'later identical sign reuses episode translation without new LLM call');
    assert.equal(h.text, '校门');
});

test('parseVTT skips NOTE/STYLE/REGION, handles tabs, SRT commas, entities, ruby rt stripping, and prevents NaN index poisoning', async () => {
    const h = harness();
    const raw = [
        '\uFEFFWEBVTT',
        '',
        'NOTE: header --> foo:bar',
        'Commented cue line',
        '',
        'STYLE',
        '::cue { color: red; }',
        '',
        'REGION',
        'id:top',
        '',
        '00:01.000 --> 00:05.000\talign:start',
        '<ruby>漢字<rt>かんじ</rt></ruby> &apos;quoted&apos; &quot;hi&quot; &#39;ok&#39; &#x27;hex&#x27; &#9834;',
        '',
        '00:06,250 --> 00:08,750',
        'SRT decimal line',
        '',
        '00:09.000 --> 00:09.000',
        'Zero duration ignored'
    ].join('\n');
    const parsed = h.context.parseVTT(raw);
    assert.equal(parsed.length, 2);
    assert.equal(parsed[0].start, 1);
    assert.equal(parsed[0].end, 5);
    assert.equal(parsed[0].text, "漢字 'quoted' \"hi\" 'ok' 'hex' ♪");
    assert.equal(parsed[1].start, 6.25);
    assert.equal(parsed[1].end, 8.75);
    assert.equal(parsed[1].text, 'SRT decimal line');

    const index = h.context.createSubtitleIndex([{ cueId: 9, start: NaN, end: NaN, text: 'bad' }, ...parsed]);
    assert.equal(index.active(2).length, 1);
    assert.equal(index.active(2)[0].text, parsed[0].text);
});

test('readTrack routes webvtt and srt formats to parseVTT and blocks untrusted subtitle and manifest URLs', async () => {
    const fetched = [];
    const h = harness({
        settings: { transMode: 'force_ai' },
        fetch: async url => {
            fetched.push(url);
            return { ok: true, text: async () => '1\n00:00:01,000 --> 00:00:04,000\nSRT line' };
        }
    });
    // Untrusted manifest URL must be ignored by CR_SUBTITLE_DATA.
    emitManifest(h, {
        url: 'https://evil.example/playback/v3/A/play',
        data: { subtitles: { 'en-US': { url: 'https://v.vrv.co/evs3/en.vtt', format: 'vtt' } } }
    });
    await flush();
    assert.equal(fetched.length, 0);

    // Dangerous or private subtitle URLs must be blocked.
    for (const badUrl of [
        'http://v.vrv.co/sub.vtt',
        'javascript:alert(1)',
        'data:text/vtt,WEBVTT',
        'file:///etc/passwd',
        'https://127.0.0.1/sub.vtt',
        'https://localhost/sub.vtt',
        'https://intranet/sub.vtt',
        'https://user:pass@v.vrv.co/sub.vtt'
    ]) {
        await h.context.initDualSubs(
            { url: 'https://www.crunchyroll.com/playback/v3/A/play', data: { subtitles: { 'en-US': { url: badUrl, format: 'vtt' } } } },
            h.settings({ transMode: 'force_ai' })
        );
    }
    assert.equal(fetched.length, 0);

    // Public HTTPS subtitle CDN URLs (including rotating Crunchyroll/Sony/regional CDNs) succeed.
    for (const cdnUrl of [
        'https://v.vrv.co/evs3/sub.srt',
        'https://static.crunchyrollcdn.com/assets/sub.srt',
        'https://dl.playstation.net/cr/sub.srt'
    ]) {
        await h.context.initDualSubs(
            { url: 'https://www.crunchyroll.com/playback/v3/A/play', data: { subtitles: { 'en-US': { url: cdnUrl, format: 'srt' } } } },
            h.settings({ transMode: 'force_ai' })
        );
    }
    assert.equal(fetched.length, 3);
    assert.equal(h.messages[0].message.lines[0].text, 'SRT line');
});

test('fallback overlap threshold preserves dialogue on brief boundary touches and language matching separates zh-CN from zh-TW', async () => {
    const h = harness({
        fetch: async url => ({
            ok: true,
            text: async () => url.includes('zh-cn')
                ? 'WEBVTT\n\n00:00.000 --> 00:03.520\n官方第一句\n\n00:10.000 --> 00:11.200\n招牌'
                : 'WEBVTT\n\n00:00.000 --> 00:03.500\nOfficial 1\n\n00:03.480 --> 00:07.000\nMissing dialogue after 40ms touch\n\n00:11.000 --> 00:14.000\nDialogue during short sign'
        })
    });
    assert.equal(h.context.findTrackInManifest({ subtitles: { 'zh-TW': { url: 'https://v.vrv.co/tw.ass' } } }, ''), null);
    assert.equal(h.context.findTrackInManifest({ subtitles: { 'zh-TW': { url: 'https://v.vrv.co/tw.ass' } } }, 'zh-CN'), null);
    assert.equal(h.context.findTrackInManifest({ subtitles: { 'zh-CN': { url: 'https://v.vrv.co/cn.ass' } } }, 'zh-HK'), null);

    await h.context.initDualSubs({
        url: 'https://www.crunchyroll.com/playback/v3/A/play',
        data: {
            subtitles: {
                'zh-CN': { url: 'https://v.vrv.co/zh-cn.vtt', format: 'webvtt' },
                'en-US': { url: 'https://v.vrv.co/en-us.vtt', format: 'vtt' }
            }
        }
    }, h.settings({ batchSize: 10 }));
    assert.deepEqual(
        Array.from(h.messages[0].message.lines, l => l.text),
        ['Missing dialogue after 40ms touch', 'Dialogue during short sign']
    );
});

test('urgent retry cue is prioritized ahead of held future preload cues without starvation', async () => {
    const h = harness();
    h.video.currentTime = 0;
    h.video.paused = false;
    const timelineCues = [
        { cueId: 0, start: 12, end: 16, text: 'Urgent cue at 12s' },
        { cueId: 1, start: 55, end: 57, text: 'Future 1' },
        { cueId: 2, start: 65, end: 67, text: 'Future 2' },
        { cueId: 10, start: 200, end: 205, text: 'Far cue' }
    ];
    h.context.setupContainerAndListen(h.video, h.player, timelineCues, true, h.settings({ batchSize: 10, concurrency: 2, preloadSeconds: 60 }));
    assert.deepEqual(Array.from(h.messages[0].message.lines, l => l.id), [0, 1]);
    h.video.currentTime = 5; h.video.dispatch('timeupdate');
    h.video.currentTime = 10; h.video.dispatch('timeupdate');
    h.messages[0].callback({ success: true, data: [null, 'Done 1'], missingIds: [0] }); await flush();
    h.advance(1000); await flush();
    assert.equal(h.messages.length, 2, 'urgent retry cue at 12s must fire immediately even with future cue 65s held');
    assert.equal(h.messages[1].message.lines[0].id, 0);
});

test('port strips apiKey, streaming retries clear partial cache, missingIds produce diagnostics, and crSettingsSavedAt recovers fatalError', async () => {
    const probe = toolsProbe();
    const h = harness({ tools: probe.api });
    h.video.paused = true;
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ streaming: true, apiKey: 'sk-secret-key' }));
    assert.equal(Object.hasOwn(h.ports[0].sent[0].settings, 'apiKey'), false);

    // Streaming retry clears stale partial output.
    h.ports[0].emit({ type: 'partial', translations: { 0: 'Stale draft' } });
    assert.equal(h.text, 'Stale draft▌');
    h.ports[0].emit({ type: 'status', phase: 'retrying', retryAfterMs: 1500 });
    assert.equal(h.text, '…');

    // Fatal error stops scheduling until crSettingsSavedAt arrives.
    h.ports[0].emit({ type: 'done', success: false, critical: true, retryable: false, error: 'HTTP 402 insufficient balance' });
    await flush();
    assert.equal(probe.callbacks.getStatus().phase, 'error');
    const toast = h.document.getElementById('cr-dual-sub-toast');
    assert.ok(toast && toast.textContent.includes('HTTP 402 insufficient balance'));

    h.change({ crSettingsSavedAt: 123456789 });
    await flush();
    assert.equal(h.ports.length, 2, 'saving popup settings clears fatalError and resumes translation');
    assert.equal(probe.callbacks.getStatus().error, undefined);

    // MissingIds populates diagnostic when backend sends success:true with null entry and no error string.
    h.ports[1].emit({ type: 'done', success: true, translations: [null], missingIds: [0] });
    await flush();
    assert.match(probe.callbacks.getStatus().error, /Missing translations for cue IDs: 0/);
});

test('session.refresh cancels in-flight jobs when concurrency or autoRepairEnabled changes and previews subDelay immediately', () => {
    const h = harness();
    h.video.currentTime = 1;
    h.context.setupContainerAndListen(h.video, h.player, cues, true, h.settings({ concurrency: 2, autoRepairEnabled: true }));
    assert.equal(h.ports.length, 2);
    h.change({ concurrency: 1 });
    assert.equal(h.ports[0].disconnected, true);
    assert.equal(h.ports[1].disconnected, true);

    const h2 = harness();
    h2.video.currentTime = 10.5;
    h2.context.setupContainerAndListen(h2.video, h2.player, cues, false, h2.settings());
    assert.equal(h2.text, 'Official two');
    assert.equal(h2.document.getElementById('my-cr-dual-sub-text').getAttribute('dir'), 'auto');
    h2.window.dispatch('CR_SUBTITLE_DELAY_PREVIEW', { detail: { subDelay: 1 } });
    assert.equal(h2.text, '');
    h2.window.dispatch('CR_SUBTITLE_DELAY_PREVIEW', { detail: { subDelay: 0 } });
    assert.equal(h2.text, 'Official two');
});

test('cross-track bridge uses CR_CROSS_TRACK_REQUEST/RESPONSE and direct fallback deletes temporary token even after session cancel', async () => {
    const h = harness({
        fetch: async url => ({ ok: true, text: async () => vtt([[0, 5, `Loaded ${url}`]]) })
    });
    const bridgeRequests = [];
    h.window.addEventListener('CR_CROSS_TRACK_REQUEST', event => {
        const req = JSON.parse(event.detail);
        bridgeRequests.push(req);
        h.window.dispatch('CR_CROSS_TRACK_RESPONSE', {
            detail: JSON.stringify({
                requestId: req.requestId,
                ok: true,
                data: { subtitles: { 'zh-CN': { url: 'https://v.vrv.co/bridge-zh.vtt', format: 'vtt' } } }
            })
        });
    });
    const loading = h.context.initDualSubs({
        url: 'https://www.crunchyroll.com/playback/v3/DUB/play',
        requestGeneration: 7,
        data: { subtitles: {}, versions: [{ guid: 'ORIG', audio_locale: 'ja-JP', original: true }] }
    }, h.settings({ transMode: 'native' }));
    h.advance(2500);
    await loading;
    assert.equal(bridgeRequests.length, 1);
    assert.equal(bridgeRequests[0].requestGeneration, 7);
    assert.equal(bridgeRequests[0].targetGuid, 'ORIG');
    assert.equal(h.text, 'Loaded https://v.vrv.co/bridge-zh.vtt');

    // Direct fallback path: aborting session mid-flight still releases the temporary token on the API origin.
    let resolveDirect;
    const calls = [];
    const h2 = harness({
        fetch: (url, options = {}) => {
            calls.push({ url, method: options.method || 'GET' });
            if (options.method === 'DELETE') return Promise.resolve({ ok: true });
            return new Promise(resolve => { resolveDirect = resolve; });
        }
    });
    const p = h2.context.initDualSubs({
        url: 'https://beta.crunchyroll.com/playback/v3/DUB/play',
        data: { subtitles: {}, token: 'orig-tok', versions: [{ guid: 'ORIG', audio_locale: 'ja-JP', original: true }] }
    }, h2.settings({ transMode: 'native' }));
    h2.advance(2500);
    await flush();
    h2.context.resetSubtitlePipeline();
    resolveDirect({ ok: true, json: async () => ({ subtitles: {}, assetId: 'A1', token: 'temp-tok' }) });
    await p; await flush();
    assert.deepEqual(calls.map(c => c.method), ['GET', 'DELETE']);
    assert.equal(calls[1].url, 'https://beta.crunchyroll.com/playback/v1/token/A1/temp-tok');
});

test('fullscreenchange reparents subtitle overlay into inner fullscreen element and restores it on exit', () => {
    const h = harness(), tree = nativePlayerTree(h), player = tree.makePlayer();
    h.video = player.video;
    h.context.renderSubtitlesOnVideo(cues, false, h.settings());
    const subContainer = h.document.getElementById('my-cr-dual-sub-container');
    assert.equal(subContainer.parentElement, player.root);

    h.document.fullscreenElement = player.media;
    h.document.dispatch('fullscreenchange');
    assert.equal(subContainer.parentElement, player.media);

    h.document.fullscreenElement = null;
    h.document.dispatch('fullscreenchange');
    assert.equal(subContainer.parentElement, player.root);
});

test('isTrustedCrunchyrollUrl and CR_SUBTITLE_DATA accept crunchyrollsvc.com playback service hosts', async () => {
    const fetched = [];
    const h = harness({
        settings: { transMode: 'native', secondLang: 'zh-CN' },
        fetch: async url => {
            fetched.push(url);
            return { ok: true, text: async () => 'WEBVTT\n\n00:00.000 --> 00:05.000\n来自官方播放服务' };
        }
    });
    const playUrl = 'https://cr-play-service.prd.crunchyrollsvc.com/playback/v3/A/play';
    assert.equal(h.context.isTrustedCrunchyrollUrl(playUrl), true);
    assert.equal(h.context.isTrustedCrunchyrollUrl('https://crunchyrollsvc.com.evil.example/playback/v3/A/play'), false);
    emitManifest(h, {
        url: playUrl,
        pagePathname: '/watch/A/episode',
        episodeId: 'A',
        data: { subtitles: { 'zh-CN': { url: 'https://v.vrv.co/evs3/zh.vtt', format: 'vtt' } } }
    });
    await flush();
    assert.deepEqual(fetched, ['https://v.vrv.co/evs3/zh.vtt']);
    assert.equal(h.text, '来自官方播放服务');
});
