import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

const source = fs.readFileSync(new URL('../inject.js', import.meta.url), 'utf8');
const flush = () => new Promise(setImmediate);
const response = (data, ok = true) => ({ ok, clone: () => ({ json: async () => data }) });

function harness(initialHref = 'https://www.crunchyroll.com/watch/A') {
    const emitted = [];
    const crossTrackResponses = [];
    const pending = [];
    const windowListeners = new Map();
    const parsedInitial = new URL(initialHref);

    class MockXHR {
        constructor() {
            this.listeners = [];
            this.responseType = '';
            this.responseText = '';
            this.status = 0;
            this.withCredentials = false;
            this.sentHeaders = [];
        }
        addEventListener(type, cb, opts) {
            this.listeners.push({ type, cb, once: Boolean(opts && opts.once) });
        }
        setRequestHeader(k, v) { this.sentHeaders.push([k, v]); }
        open(method, url) { this.method = method; this.url = url; }
        send(body) { this.body = body; }
        triggerLoad(responseText, responseType = '', status = 200) {
            this.responseText = responseText;
            this.responseType = responseType;
            this.status = status;
            if (responseType === 'json') this.response = JSON.parse(responseText);
            const matching = this.listeners.filter(entry => entry.type === 'load');
            this.listeners = this.listeners.filter(entry => !(entry.type === 'load' && entry.once));
            matching.forEach(entry => entry.cb.call(this));
        }
    }

    const location = {
        pathname: parsedInitial.pathname,
        href: parsedInitial.href
    };
    const window = {
        location,
        XMLHttpRequest: MockXHR,
        fetch: (...args) => new Promise((resolve, reject) => pending.push({ resolve, reject, args })),
        addEventListener: (type, cb) => {
            if (!windowListeners.has(type)) windowListeners.set(type, []);
            windowListeners.get(type).push(cb);
        },
        dispatchEvent: event => {
            if (event.type === 'CR_SUBTITLE_DATA') emitted.push(JSON.parse(event.detail));
            else if (event.type === 'CR_CROSS_TRACK_RESPONSE') crossTrackResponses.push(JSON.parse(event.detail));
            const handlers = windowListeners.get(event.type) || [];
            handlers.forEach(fn => fn(event));
        }
    };
    class MockCustomEvent {
        constructor(type, options) {
            this.type = type;
            this.detail = options && options.detail;
        }
    }
    vm.runInNewContext(source, {
        window,
        Headers,
        URL,
        AbortController,
        setTimeout,
        clearTimeout,
        console: { log() {}, debug() {} },
        CustomEvent: MockCustomEvent
    });
    return {
        window,
        pending,
        emitted,
        crossTrackResponses,
        MockXHR,
        requestCrossTrack(detail) {
            window.dispatchEvent(new MockCustomEvent('CR_CROSS_TRACK_REQUEST', { detail: JSON.stringify(detail) }));
        }
    };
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
    h.pending[0].resolve({ ok: true, clone: () => ({ json: () => new Promise(resolve => { finishOldBody = resolve; }) }) });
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
    xhr.triggerLoad(JSON.stringify({ subtitles: { 'zh-CN': { url: 'https://sub.vtt' } } }), '', 200);
    assert.equal(h.emitted.length, 1);
    assert.equal(h.emitted[0].mediaId, 'G6NQ5DWZ6');
    assert.equal(h.emitted[0].episodeId, 'A');
    assert.deepEqual(h.emitted[0].options, {});
    assert.equal(h.emitted[0].data.subtitles['zh-CN'].url, 'https://sub.vtt');
});

test('CR_SUBTITLE_DATA never leaks Authorization headers and handles CR_CROSS_TRACK_REQUEST privately', async () => {
    const h = harness('https://www.crunchyroll.com/watch/EP123/episode-one');
    const playReq = h.window.fetch('https://cr-play-service.crunchyroll.com/playback/v4/GUID_ORIG/web/chrome/play', {
        headers: { Authorization: 'Bearer super-secret-jwt' },
        credentials: 'include'
    });
    h.pending[0].resolve(response({ token: 'orig-token', subtitles: { 'en-US': { url: 'https://cdn.crunchyroll.com/en.ass' } } }));
    await playReq;
    await flush();

    assert.equal(h.emitted.length, 1);
    assert.deepEqual(h.emitted[0].options, {});
    assert.equal(JSON.stringify(h.emitted[0]).includes('super-secret-jwt'), false);
    assert.equal(h.emitted[0].episodeId, 'EP123');

    h.requestCrossTrack({
        requestId: 'req-1',
        requestGeneration: h.emitted[0].requestGeneration,
        targetGuid: 'GUID_JA_01'
    });
    await flush();

    assert.equal(h.pending.length, 2);
    const [crossUrl, crossOpts] = h.pending[1].args;
    assert.equal(crossUrl, 'https://cr-play-service.crunchyroll.com/playback/v4/GUID_JA_01/web/chrome/play?cr_cross_track=1');
    assert.equal(crossOpts.headers.authorization, 'Bearer super-secret-jwt');
    assert.equal(crossOpts.credentials, 'include');

    h.pending[1].resolve({
        ok: true,
        json: async () => ({
            assetId: 'ASSET_1',
            token: 'temp-slot-token',
            subtitles: { 'zh-CN': { url: 'https://cdn.crunchyroll.com/zh.ass' } }
        })
    });
    await flush();

    assert.equal(h.crossTrackResponses.length, 1);
    assert.equal(h.crossTrackResponses[0].requestId, 'req-1');
    assert.equal(h.crossTrackResponses[0].ok, true);
    assert.equal(h.crossTrackResponses[0].data.token, undefined);
    assert.equal(h.crossTrackResponses[0].data.subtitles['zh-CN'].url, 'https://cdn.crunchyroll.com/zh.ass');

    // Verify independent DELETE token release used the playback origin and private auth headers.
    assert.equal(h.pending.length, 3);
    const [deleteUrl, deleteOpts] = h.pending[2].args;
    assert.equal(deleteUrl, 'https://cr-play-service.crunchyroll.com/playback/v1/token/ASSET_1/temp-slot-token');
    assert.equal(deleteOpts.method, 'DELETE');
    assert.equal(deleteOpts.headers.authorization, 'Bearer super-secret-jwt');
    assert.equal(deleteOpts.credentials, 'include');
    h.pending[2].resolve({ ok: true });
});

test('CR_CROSS_TRACK_REQUEST accepts crunchyrollsvc.com playback microservice domains', async () => {
    const h = harness('https://www.crunchyroll.com/watch/EP456/katamari-episode');
    const playReq = h.window.fetch('https://cr-play-service.prd.crunchyrollsvc.com/playback/v3/GUID_MAIN/web/chrome/play', {
        headers: { Authorization: 'Bearer svc-jwt' },
        credentials: 'include'
    });
    h.pending[0].resolve(response({ token: 'svc-orig-token', subtitles: { 'en-US': { url: 'https://v.vrv.co/en.ass' } } }));
    await playReq;
    await flush();

    assert.equal(h.emitted.length, 1);
    h.requestCrossTrack({
        requestId: 'svc-req-1',
        requestGeneration: h.emitted[0].requestGeneration,
        targetGuid: 'GUID_JA_SVC'
    });
    await flush();

    assert.equal(h.pending.length, 2);
    const [crossUrl, crossOpts] = h.pending[1].args;
    assert.equal(crossUrl, 'https://cr-play-service.prd.crunchyrollsvc.com/playback/v3/GUID_JA_SVC/web/chrome/play?cr_cross_track=1');
    assert.equal(crossOpts.headers.authorization, 'Bearer svc-jwt');
    assert.equal(crossOpts.credentials, 'include');

    h.pending[1].resolve({
        ok: true,
        json: async () => ({
            assetId: 'SVC_ASSET',
            token: 'svc-temp-token',
            subtitles: { 'zh-CN': { url: 'https://v.vrv.co/zh.ass' } }
        })
    });
    await flush();

    assert.equal(h.crossTrackResponses.length, 1);
    assert.equal(h.crossTrackResponses[0].ok, true);
    assert.equal(h.crossTrackResponses[0].data.token, undefined);
    assert.equal(h.crossTrackResponses[0].data.subtitles['zh-CN'].url, 'https://v.vrv.co/zh.ass');

    assert.equal(h.pending.length, 3);
    const [deleteUrl, deleteOpts] = h.pending[2].args;
    assert.equal(deleteUrl, 'https://cr-play-service.prd.crunchyrollsvc.com/playback/v1/token/SVC_ASSET/svc-temp-token');
    assert.equal(deleteOpts.method, 'DELETE');
    h.pending[2].resolve({ ok: true });
});

test('CR_CROSS_TRACK_REQUEST rejects invalid targetGuid and untrusted base URLs', async () => {
    const h = harness('https://www.crunchyroll.com/watch/EP123');
    const playReq = h.window.fetch('https://evil.example/playback/v3/ORIG/play');
    h.pending[0].resolve(response({ subtitles: {} }));
    await playReq;
    await flush();

    h.requestCrossTrack({ requestId: 'bad-guid', requestGeneration: 1, targetGuid: '../etc/passwd' });
    h.requestCrossTrack({ requestId: 'bad-host', requestGeneration: 1, targetGuid: 'VALID_GUID_1' });
    await flush();

    assert.equal(h.pending.length, 1, 'Rejected cross-track requests must not call fetch');
    assert.deepEqual(h.crossTrackResponses, [
        { requestId: 'bad-guid', ok: false, data: null },
        { requestId: 'bad-host', ok: false, data: null }
    ]);
});

test('replaceState slug canonicalization for the same episode does not drop in-flight subtitle manifest', async () => {
    const h = harness('https://www.crunchyroll.com/watch/G6NQ5DWZ6');
    const req = h.window.fetch('/playback/v3/G6NQ5DWZ6/web/chrome/play');
    // Simulate Crunchyroll router canonicalizing pathname before the manifest returns.
    h.window.location.pathname = '/watch/G6NQ5DWZ6/episode-1-title';
    h.window.location.href = 'https://www.crunchyroll.com/watch/G6NQ5DWZ6/episode-1-title';
    h.pending[0].resolve(response({ subtitles: { 'en-US': { url: 'https://cdn.crunchyroll.com/en.vtt' } } }));
    await req;
    await flush();

    assert.equal(h.emitted.length, 1);
    assert.equal(h.emitted[0].episodeId, 'G6NQ5DWZ6');

    // Navigating to a different episode still discards the previous episode's in-flight manifest.
    const nextReq = h.window.fetch('/playback/v3/G6NQ5DWZ6/web/chrome/play');
    h.window.location.pathname = '/watch/DIFFERENT_EP/episode-2';
    h.pending[1].resolve(response({ subtitles: { 'en-US': { url: 'https://cdn.crunchyroll.com/stale.vtt' } } }));
    await nextReq;
    await flush();
    assert.equal(h.emitted.length, 1);
});

test('failed or non-subtitle newer requests do not poison an in-flight valid playback manifest', async () => {
    const h = harness('https://www.crunchyroll.com/watch/EP1');
    const primary = h.window.fetch('/playback/v3/PRIMARY/web/chrome/play');
    const failedHttp = h.window.fetch('/playback/v3/PREFETCH1/web/chrome/play');
    const failedNetwork = h.window.fetch('/playback/v3/PREFETCH2/web/chrome/play');
    const nonSubtitle = h.window.fetch('/playback/v2/manifest/META');

    h.pending[1].resolve(response({ error: 'rate limited' }, false));
    await failedHttp;
    h.pending[2].reject(new Error('Network aborted'));
    await assert.rejects(failedNetwork, /Network aborted/);
    h.pending[3].resolve(response({ streams: {} }, true));
    await nonSubtitle;

    h.pending[0].resolve(response({ subtitles: { 'ja-JP': { url: 'https://cdn.crunchyroll.com/ja.ass' } } }, true));
    await primary;
    await flush();

    assert.equal(h.emitted.length, 1);
    assert.equal(h.emitted[0].mediaId, 'PRIMARY');
});

test('XHR ignores non-2xx responses, listens once per send, merges duplicate headers, and preserves withCredentials', async () => {
    const h = harness('https://www.crunchyroll.com/watch/EP9');
    const xhr = new h.window.XMLHttpRequest();
    xhr.withCredentials = true;
    xhr.open('GET', 'https://www.crunchyroll.com/playback/v3/G9999/play');
    xhr.setRequestHeader('X-Test', 'one');
    xhr.setRequestHeader('x-test', 'two');
    xhr.setRequestHeader('Authorization', 'Bearer xhr-token');
    xhr.send();

    // HTTP 403 must be ignored and listener must fire only once.
    xhr.triggerLoad(JSON.stringify({ subtitles: { en: { url: 'https://bad.vtt' } } }), '', 403);
    assert.equal(h.emitted.length, 0);
    xhr.triggerLoad(JSON.stringify({ subtitles: { en: { url: 'https://should-not-fire.vtt' } } }), '', 200);
    assert.equal(h.emitted.length, 0);

    // A fresh send on the same XHR succeeds and preserves withCredentials + merged headers.
    xhr.open('GET', 'https://www.crunchyroll.com/playback/v3/G9999/play');
    xhr.setRequestHeader('X-Test', 'alpha');
    xhr.setRequestHeader('x-test', 'beta');
    xhr.setRequestHeader('Authorization', 'Bearer xhr-token-2');
    xhr.send();
    xhr.triggerLoad(JSON.stringify({ subtitles: { en: { url: 'https://good.vtt' } } }), '', 200);
    assert.equal(h.emitted.length, 1);

    h.requestCrossTrack({ requestId: 'xhr-cross', requestGeneration: h.emitted[0].requestGeneration, targetGuid: 'G8888' });
    await flush();
    assert.equal(h.pending.length, 1);
    const [, opts] = h.pending[0].args;
    assert.equal(opts.credentials, 'include');
    assert.equal(opts.headers['X-Test'], 'alpha, beta');
    assert.equal(opts.headers.Authorization, 'Bearer xhr-token-2');
    h.pending[0].resolve({ ok: true, json: async () => ({ subtitles: {} }) });
});
