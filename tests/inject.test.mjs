import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../inject.js', import.meta.url), 'utf8');
const flush = () => new Promise(setImmediate);
const response = data => ({ ok: true, clone: () => ({ json: async () => data }) });
function harness() {
    const emitted = [], pending = [];
    class MockXHR {
        constructor() {
            this.listeners = {};
            this.responseType = '';
            this.responseText = '';
        }
        addEventListener(type, cb) { this.listeners[type] = cb; }
        setRequestHeader(k, v) {}
        open(method, url) { this.method = method; this.url = url; }
        send(body) {}
        triggerLoad(responseText, responseType = '') {
            this.responseText = responseText;
            this.responseType = responseType;
            if (responseType === 'json') this.response = JSON.parse(responseText);
            this.listeners['load']?.call(this);
        }
    }
    const window = { location: { pathname: '/watch/A' },
        XMLHttpRequest: MockXHR,
        fetch: (...args) => new Promise(resolve => pending.push({ resolve, args })),
        dispatchEvent: event => emitted.push(JSON.parse(event.detail)) };
    vm.runInNewContext(source, { window, Headers, console: { log() {}, debug() {} },
        CustomEvent: class { constructor(type, options) { this.type = type; this.detail = options.detail; } } });
    return { window, pending, emitted, MockXHR };
}

test('latest audio request wins even when the watch path does not change', async () => {
    const h = harness();
    const old = h.window.fetch('/playback/v3/OLD/web/chrome/play');
    const latest = h.window.fetch('/playback/v3/NEW/web/chrome/play');
    h.pending[1].resolve(response({ subtitles: { track: 'new' } })); await latest; await flush();
    h.pending[0].resolve(response({ subtitles: { track: 'old' } })); await old; await flush();
    assert.equal(h.emitted.length, 1);
    assert.equal(h.emitted[0].data.subtitles.track, 'new');
    assert.equal(h.emitted[0].requestGeneration, 2);
});

test('slow JSON from an older request is ignored after a new audio request', async () => {
    const h = harness(); let finishOldBody;
    const old = h.window.fetch('/playback/v3/OLD/play');
    h.pending[0].resolve({ clone: () => ({ json: () => new Promise(resolve => { finishOldBody = resolve; }) }) });
    await old;
    const latest = h.window.fetch('/playback/v3/NEW/play');
    h.pending[1].resolve(response({ captions: {} })); await latest; await flush();
    finishOldBody({ subtitles: {} }); await flush();
    assert.equal(h.emitted.length, 1);
    assert.match(h.emitted[0].url, /NEW/);
});

test('cross-track and unrelated requests do not supersede the active playback request', async () => {
    const h = harness();
    const main = h.window.fetch('/playback/v3/MAIN/play');
    const internal = h.window.fetch('/playback/v3/OTHER/play?cr_cross_track=1');
    const unrelated = h.window.fetch('/playback/v3/MAIN/keepalive');
    h.pending[1].resolve(response({ subtitles: {} })); await internal;
    h.pending[2].resolve(response({ subtitles: {} })); await unrelated;
    h.pending[0].resolve(response({ subtitles: {} })); await main; await flush();
    assert.equal(h.emitted.length, 1);
    assert.match(h.emitted[0].url, /MAIN\/play$/);
});

test('a fresh request to the same URL can refresh signed subtitle URLs', async () => {
    const h = harness();
    for (const url of ['first.vtt', 'renewed.vtt']) {
        const request = h.window.fetch('/playback/v2/manifest/VIDEO/web');
        h.pending.at(-1).resolve(response({ subtitles: { en: { url } } })); await request; await flush();
    }
    assert.equal(h.emitted.length, 2);
    assert.equal(h.emitted[1].data.subtitles.en.url, 'renewed.vtt');
});

test('XMLHttpRequest playback requests are intercepted and dispatch subtitle data', async () => {
    const h = harness();
    const xhr = new h.window.XMLHttpRequest();
    xhr.open('POST', '/playback/v3/G6NQ5DWZ6/play');
    xhr.setRequestHeader('Authorization', 'Bearer dummy');
    xhr.send();
    xhr.triggerLoad(JSON.stringify({ subtitles: { 'zh-CN': { url: 'https://sub.vtt' } } }));
    assert.equal(h.emitted.length, 1);
    assert.equal(h.emitted[0].mediaId, 'G6NQ5DWZ6');
    assert.equal(h.emitted[0].data.subtitles['zh-CN'].url, 'https://sub.vtt');
});
