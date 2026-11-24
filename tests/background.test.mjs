import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
import test from 'node:test';
import { webcrypto } from 'node:crypto';

const source = fs.readFileSync(new URL('../background.js', import.meta.url), 'utf8');

async function flushPromises() {
    for (let i = 0; i < 40; i++) await Promise.resolve();
}

function deferred() {
    let resolve;
    let reject;
    const promise = new Promise((res, rej) => { resolve = res; reject = rej; });
    return { promise, resolve, reject };
}

function fakeClock() {
    let now = 0;
    let nextId = 1;
    const timers = new Map();
    return {
        now: () => now,
        setTimeout(callback, delay = 0) {
            const id = nextId++;
            timers.set(id, { at: now + delay, callback });
            return id;
        },
        clearTimeout(id) { timers.delete(id); },
        async advance(milliseconds) {
            const end = now + milliseconds;
            await flushPromises();
            while (true) {
                const pending = [...timers.entries()]
                    .filter(([, timer]) => timer.at <= end)
                    .sort((a, b) => a[1].at - b[1].at)[0];
                if (!pending) break;
                const [id, timer] = pending;
                now = timer.at;
                timers.delete(id);
                timer.callback();
                await flushPromises();
            }
            now = end;
            await flushPromises();
        }
    };
}

function loadBackground(fetch, sessionStorage, localStorage) {
    const clock = fakeClock();
    let connectListener;
    let runtimeMessageListener;
    class MockDate extends Date {
        static now() { return clock.now(); }
    }
    const context = vm.createContext({
        fetch,
        AbortController,
        TextDecoder,
        TextEncoder,
        URL,
        crypto: webcrypto,
        Date: MockDate,
        setTimeout: clock.setTimeout,
        clearTimeout: clock.clearTimeout,
        console: { log() {}, warn() {}, error() {} },
        chrome: {
            storage: sessionStorage || localStorage ? { session: sessionStorage, local: localStorage } : undefined,
            runtime: {
                onMessage: { addListener(listener) { runtimeMessageListener = listener; } },
                onConnect: { addListener(listener) { connectListener = listener; } }
            },
            i18n: { getMessage() { return '[Translation missing]'; } }
        }
    });
    vm.runInContext(source, context, { filename: 'background.js' });
    return {
        context,
        clock,
        sendMessage(message) { return new Promise(resolve => runtimeMessageListener(message, {}, resolve)); },
        connectPort(name = 'translate_stream') {
            let messageListener;
            let disconnectListener;
            const messages = [];
            const statuses = [], events = [];
            const port = {
                name,
                onMessage: { addListener(listener) { messageListener = listener; } },
                onDisconnect: { addListener(listener) { disconnectListener = listener; } },
                postMessage(message) {
                    events.push(message);
                    if (message.type === 'status') statuses.push(message);
                    else messages.push(message);
                }
            };
            connectListener(port);
            return {
                messages,
                statuses,
                events,
                send(lines, settings, options = {}) { return messageListener({ action: name, lines, settings, ...options }); },
                ping() { return messageListener({ action: 'ping' }); },
                disconnect() { disconnectListener(); }
            };
        }
    };
}

const googleSettings = { transEngine: 'google', secondLang: 'zh-CN', concurrency: 1 };
const llmSettings = {
    transEngine: 'custom_llm', apiUrl: 'https://translation.test/chat/completions',
    aiModel: 'test-model', secondLang: 'zh-CN', concurrency: 1
};
const googleResult = (text) => [[[text]]];
const completion = (content) => ({ choices: [{ message: { content } }] });
const jsonResponse = (data) => ({ ok: true, json: async () => data });
const sseDelta = (content) => `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;
const plain = (value) => JSON.parse(JSON.stringify(value));

test('Google sends subtitle text rather than object serialization', async () => {
    let requestedText;
    const { context } = loadBackground(async (url, options) => {
        requestedText = new URL(url).searchParams.get('q');
        assert.ok(options.signal instanceof AbortSignal);
        return jsonResponse(googleResult('你好\n\n|||\n\n早上好'));
    });
    const result = await context.handleBatchTranslation([
        { id: 10, text: 'Hello there' }, { id: 11, text: 'Good morning' }
    ], googleSettings);
    assert.equal(requestedText, 'Hello there\n\n|||\n\nGood morning');
    assert.deepEqual(plain(result), ['你好', '早上好']);
});

test('partial translations retain only the requested absolute cue IDs', () => {
    const { context } = loadBackground(() => { throw new Error('Unexpected HTTP request'); });
    const lines = [{ id: 10, text: 'Hello' }, { id: 15, text: 'Morning' }];
    assert.deepEqual(plain(context.extractPartialTranslations(
        '[ID:0] wrong\n[ID:10] 你好\n[ID:15] 早安', lines
    )), { 10: '你好', 15: '早安' });
    assert.deepEqual(plain(context.extractPartialTranslations(
        '{"0":"wrong","10":"你好","15":"早安"}', lines
    )), { 10: '你好', 15: '早安' });
    assert.deepEqual(plain(context.extractPartialTranslations('[ID:7] 单句', [{ id: 7, text: 'Single' }])), { 7: '单句' });
    assert.deepEqual(plain(context.extractPartialTranslations('[ID:0] 兼容', ['Legacy string'])), { 0: '兼容' });
});

test('concurrency slots remain occupied until JSON bodies finish', async () => {
    const bodies = [];
    const { context } = loadBackground(async () => {
        const body = deferred();
        bodies.push(body);
        return { ok: true, json: () => body.promise };
    });
    const requests = [0, 1, 2].map(id => context.handleBatchTranslation([{ id, text: 'Hello' }], googleSettings));
    await flushPromises();
    assert.equal(bodies.length, 1);
    bodies[0].resolve(googleResult('一'));
    await flushPromises();
    assert.equal(bodies.length, 2);
    bodies[1].resolve(googleResult('二'));
    await flushPromises();
    assert.equal(bodies.length, 3);
    bodies[2].resolve(googleResult('三'));
    assert.deepEqual(plain(await Promise.all(requests)), [['一'], ['二'], ['三']]);
});

test('Google requests obey the global rolling RPM limit', async () => {
    const starts = [];
    let clock;
    const loaded = loadBackground(async () => {
        starts.push(clock.now());
        return jsonResponse(googleResult('译文'));
    });
    clock = loaded.clock;
    const settings = { ...googleSettings, concurrency: 3, rpmLimitEnabled: true, rpmValue: 1 };
    const requests = [0, 1].map(id => loaded.context.handleBatchTranslation([{ id, text: 'Hello' }], settings));
    await flushPromises();
    assert.deepEqual(starts, [0]);
    await clock.advance(59999);
    assert.deepEqual(starts, [0]);
    await clock.advance(1);
    assert.deepEqual(starts, [0, 60000]);
    await Promise.all(requests);
});

test('LLM retries acquire a new RPM permit for every HTTP attempt', async () => {
    const starts = [];
    let clock;
    const loaded = loadBackground(async () => {
        starts.push(clock.now());
        if (starts.length === 1) return { ok: false, status: 429, text: async () => 'Rate limited' };
        return jsonResponse(completion('[ID:12] 译文'));
    });
    clock = loaded.clock;
    const request = loaded.context.handleBatchTranslation([{ id: 12, text: 'Hello' }], {
        ...llmSettings, rpmLimitEnabled: true, rpmValue: 1
    });
    await clock.advance(59999);
    assert.deepEqual(starts, [0]);
    await clock.advance(1);
    assert.deepEqual(starts, [0, 60000]);
    assert.deepEqual(plain(await request), ['译文']);
});

test('missing-cue repair shares RPM without retaining the parent concurrency slot', async () => {
    const calls = [];
    let clock;
    const loaded = loadBackground(async (_, options) => {
        calls.push({ at: clock.now(), payload: JSON.parse(options.body) });
        return jsonResponse(completion(calls.length === 1 ? '[ID:10] 一\n[ID:11] 二' : '[ID:12] 三'));
    });
    clock = loaded.clock;
    const request = loaded.context.handleBatchTranslation([
        { id: 10, text: 'One' }, { id: 11, text: 'Two' }, { id: 12, text: 'Three' }
    ], { ...llmSettings, rpmLimitEnabled: true, rpmValue: 1 });
    await clock.advance(59999);
    assert.equal(calls.length, 1);
    await clock.advance(1);
    assert.deepEqual(calls.map(call => call.at), [0, 60000]);
    assert.equal(calls[1].payload.messages[1].content, '[ID:12] Three');
    assert.deepEqual(plain(await request), ['一', '二', '三']);
});

test('SSE emits absolute IDs and holds the shared slot until the stream ends', async () => {
    let streamController;
    const stream = new ReadableStream({ start(controller) { streamController = controller; } });
    const encoder = new TextEncoder();
    const calls = [];
    const { context } = loadBackground(async (url) => {
        calls.push(url);
        return url.includes('translation.test') ? new Response(stream) : jsonResponse(googleResult('谷歌'));
    });
    const messages = [];
    const streamRequest = context.handleStreamTranslation([
        { id: 10, text: 'Hello' }, { id: 15, text: 'Morning' }
    ], llmSettings, { postMessage(message) { messages.push(message); } });
    const googleRequest = context.handleBatchTranslation([{ id: 3, text: 'Other request' }], googleSettings);
    await flushPromises();
    assert.equal(calls.length, 1);
    streamController.enqueue(encoder.encode(sseDelta('[ID:10] 你好\n')));
    await flushPromises();
    assert.equal(calls.length, 1);
    assert.deepEqual(plain(messages[0]), { type: 'partial', translations: { 10: '你好' } });
    streamController.enqueue(encoder.encode(sseDelta('[ID:15] 早安') + 'data: [DONE]\n\n'));
    streamController.close();
    await streamRequest;
    assert.deepEqual(plain(messages.at(-1)), { type: 'done', success: true, translations: ['你好', '早安'] });
    assert.deepEqual(plain(await googleRequest), ['谷歌']);
    assert.equal(calls.length, 2);
});

test('stream retries use the same RPM budget as batch requests', async () => {
    const starts = [];
    let clock;
    const loaded = loadBackground(async () => {
        starts.push(clock.now());
        if (starts.length === 1) return { ok: false, status: 503, text: async () => 'Unavailable' };
        return new Response(sseDelta('[ID:7] 七') + 'data: [DONE]\n\n');
    });
    clock = loaded.clock;
    const messages = [];
    const request = loaded.context.handleStreamTranslation([{ id: 7, text: 'Seven' }], {
        ...llmSettings, rpmLimitEnabled: true, rpmValue: 1
    }, { postMessage(message) { messages.push(message); } });
    await clock.advance(59999);
    assert.deepEqual(starts, [0]);
    await clock.advance(1);
    await request;
    assert.deepEqual(starts, [0, 60000]);
    assert.equal(messages.at(-1).success, true);
});

test('reasoning drafts never appear in partials or overwrite translation content', async () => {
    let controller;
    const stream = new ReadableStream({ start(value) { controller = value; } });
    const { context } = loadBackground(async () => new Response(stream));
    const messages = [], encoder = new TextEncoder();
    const reasoning = value => `data: ${JSON.stringify({ choices: [{ delta: { reasoning: value } }] })}\n\n`;
    const request = context.handleStreamTranslation([{ id: 120, text: 'Hello' }], llmSettings,
        { postMessage(message) { messages.push(message); } });
    await flushPromises();
    controller.enqueue(encoder.encode(reasoning('[ID:120] 草稿，不应该显示')));
    await flushPromises();
    assert.equal(messages.length, 0);
    controller.enqueue(encoder.encode(sseDelta('[ID:120] 正式译文')));
    await flushPromises();
    assert.deepEqual(plain(messages[0]), { type: 'partial', translations: { 120: '正式译文' } });
    controller.enqueue(encoder.encode(reasoning('\n[ID:120] 另一个错误草稿')));
    await flushPromises();
    assert.equal(messages.length, 1);
    controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close();
    await request;
    assert.deepEqual(plain(messages.at(-1)), { type: 'done', success: true, translations: ['正式译文'] });
});

test('a reasoning-only response is rejected rather than displayed as a translation', async () => {
    const { context, clock } = loadBackground(async () => new Response(
        `data: ${JSON.stringify({ choices: [{ delta: { reasoning_content: '[ID:120] Unfinished draft' } }] })}\n\ndata: [DONE]\n\n`));
    const messages = [];
    const request = context.handleStreamTranslation([{ id: 120, text: 'Hello' }], llmSettings,
        { postMessage(message) { messages.push(message); } });
    await clock.advance(10000);
    await request;
    assert.equal(messages.length, 1);
    assert.equal(messages[0].type, 'done');
    assert.equal(messages[0].success, false);
    assert.ok(messages[0].error.includes('No translation content'));
});

test('non-streaming fallback ignores reasoning in chat completion envelopes', async () => {
    const { context } = loadBackground(async () => new Response(JSON.stringify({ choices: [{ message: {
        content: '[ID:120] 正式译文', reasoning: '[ID:120] 草稿'
    } }] })));
    const messages = [];
    await context.handleStreamTranslation([{ id: 120, text: 'Hello' }], llmSettings,
        { postMessage(message) { messages.push(message); } });
    assert.deepEqual(plain(messages), [{ type: 'done', success: true, translations: ['正式译文'] }]);
});

test('port disconnect cancels queued and active requests without retries or stale messages', async () => {
    const signals = [];
    const loaded = loadBackground(async (url, options) => {
        signals.push(options.signal);
        if (!url.includes('translation.test')) return jsonResponse(googleResult('继续'));
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => {
            reject(new Error('Fetch aborted'));
        }, { once: true }));
    });
    const activePort = loaded.connectPort();
    const queuedPort = loaded.connectPort();
    const activeRequest = activePort.send([{ id: 1, text: 'Active' }], llmSettings);
    const queuedRequest = queuedPort.send([{ id: 2, text: 'Queued' }], llmSettings);
    await flushPromises();
    assert.equal(signals.length, 1);
    queuedPort.disconnect();
    await queuedRequest;
    activePort.disconnect();
    await activeRequest;
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(activePort.messages, []);
    assert.deepEqual(queuedPort.messages, []);
    assert.deepEqual(plain(await loaded.context.handleBatchTranslation(['Next'], googleSettings)), ['继续']);
    assert.equal(signals.length, 2);
    await loaded.clock.advance(60000);
    assert.equal(signals.length, 2, 'Disconnected streams must not retry');
});

test('a stalled response body times out after 180 seconds and releases its concurrency slot', async () => {
    const signals = [];
    const loaded = loadBackground(async (_, options) => {
        signals.push(options.signal);
        if (signals.length === 1) {
            return { ok: true, json: () => new Promise((_, reject) => options.signal.addEventListener('abort', () => {
                reject(new Error('Body aborted'));
            }, { once: true })) };
        }
        return jsonResponse(googleResult('恢复'));
    });
    const stalled = loaded.context.handleBatchTranslation(['Stalled'], googleSettings);
    const waiting = loaded.context.handleBatchTranslation(['Waiting'], googleSettings);
    await loaded.clock.advance(179999);
    assert.equal(signals.length, 1);
    await loaded.clock.advance(1);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(plain(await waiting), ['恢复']);
    await loaded.clock.advance(1500);
    assert.deepEqual(plain(await stalled), ['恢复']);
    assert.equal(signals.length, 3);
});

test('JSON results use absolute IDs without stealing another cue for a missing ID', () => {
    const { context } = loadBackground(() => { throw new Error('Unexpected request'); });
    const lines = [{ id: 2, text: 'Two' }, { id: 3, text: 'Three' }, { id: 4, text: 'Four' }];
    const parsed = context.parseModelTranslations('{"2":"二","3":"三"}', lines);
    assert.deepEqual(plain(parsed.translatedArray), ['二', '三', null]);
    assert.deepEqual(plain(parsed.missingIndices), [2]);
    assert.throws(() => context.parseModelTranslations('{"0":"二","1":"三","2":"四"}', lines), /alignment failed/);
    assert.deepEqual(plain(context.parseModelTranslations('{"0":"兼容"}', ['Legacy']).translatedArray), ['兼容']);
});

test('an unsuccessful repair returns null and missing IDs instead of source text', async () => {
    let calls = 0;
    const loaded = loadBackground(async () => jsonResponse(completion(++calls === 1 ? '[ID:10] 一\n[ID:11] 二' : '[ID:99] unrelated')));
    const port = loaded.connectPort('translate_batch');
    await port.send([{ id: 10, text: 'One' }, { id: 11, text: 'Two' }, { id: 12, text: 'Three' }], llmSettings);
    assert.equal(calls, 2);
    assert.deepEqual(plain(port.messages), [{ type: 'done', success: true, translations: ['一', '二', null], missingIds: [12] }]);
});

test('SSE provider errors retry instead of committing the already emitted half sentence', async () => {
    let calls = 0;
    const loaded = loadBackground(async () => new Response(++calls === 1
        ? sseDelta('[ID:10] complete\n[ID:11] incom') + 'data: {"error":{"code":503,"message":"Provider disconnected"},"choices":[{"finish_reason":"error"}]}\n\ndata: [DONE]\n\n'
        : sseDelta('[ID:10] 完整一\n[ID:11] 完整二') + 'data: [DONE]\n\n'));
    const port = loaded.connectPort();
    const request = port.send([{ id: 10, text: 'One' }, { id: 11, text: 'Two' }], llmSettings);
    await loaded.clock.advance(10000);
    await request;
    assert.equal(calls, 2);
    assert.deepEqual(plain(port.messages.filter(message => message.type === 'done')), [
        { type: 'done', success: true, translations: ['完整一', '完整二'] }
    ]);
});

test('SSE token limits and premature EOF are retried even when every cue has an ID', async () => {
    for (const ending of ['data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\ndata: [DONE]\n\n', '']) {
        let calls = 0;
        const loaded = loadBackground(async () => new Response(++calls === 1
            ? sseDelta('[ID:7] unfinished') + ending
            : sseDelta('[ID:7] 完整译文') + 'data: [DONE]\n\n'));
        const port = loaded.connectPort();
        const request = port.send([{ id: 7, text: 'Source' }], llmSettings);
        await loaded.clock.advance(10000);
        await request;
        assert.equal(calls, 2);
        assert.deepEqual(plain(port.messages.at(-1)), { type: 'done', success: true, translations: ['完整译文'] });
    }
});

test('a normal finish_reason is sufficient when a provider omits the DONE sentinel', async () => {
    const loaded = loadBackground(async () => new Response(sseDelta('[ID:7] 完整') + 'data: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\n'));
    const port = loaded.connectPort();
    await port.send([{ id: 7, text: 'Source' }], llmSettings);
    assert.deepEqual(plain(port.messages.at(-1)), { type: 'done', success: true, translations: ['完整'] });
});

test('exhausted streaming failures return retry metadata and never a successful translation', async () => {
    let calls = 0;
    const loaded = loadBackground(async () => { calls++; return new Response(sseDelta('[ID:7] half')); });
    const port = loaded.connectPort();
    const request = port.send([{ id: 7, text: 'Source' }], llmSettings);
    await loaded.clock.advance(10000);
    await request;
    assert.equal(calls, 2);
    const done = port.messages.filter(message => message.type === 'done');
    assert.equal(done.length, 1);
    assert.equal(done[0].success, false);
    assert.equal(done[0].retryable, true);
    assert.equal(done[0].critical, false);
    assert.equal(done[0].translations, undefined);
});

test('critical HTTP and SSE errors stop immediately and identify non-retryable failures', async () => {
    for (const mode of ['translate_batch', 'translate_stream']) {
        let calls = 0;
        const loaded = loadBackground(async () => {
            calls++;
            return mode === 'translate_batch'
                ? { ok: false, status: 401, text: async () => 'Invalid key' }
                : new Response('data: {"error":{"code":401,"message":"Invalid key"}}\n\n');
        });
        const port = loaded.connectPort(mode);
        await port.send([{ id: 7, text: 'Source' }], llmSettings);
        assert.equal(calls, 1);
        assert.equal(port.messages.at(-1).success, false);
        assert.equal(port.messages.at(-1).critical, true);
        assert.equal(port.messages.at(-1).retryable, false);
    }
});

test('batch completion truncation is rejected before parsing or repair', async () => {
    let calls = 0;
    const loaded = loadBackground(async () => jsonResponse(++calls === 1
        ? { choices: [{ message: { content: '[ID:7] unfinished' }, finish_reason: 'length' }] }
        : completion('[ID:7] 完整')));
    const request = loaded.context.handleBatchTranslation([{ id: 7, text: 'Source' }], llmSettings);
    await loaded.clock.advance(10000);
    assert.deepEqual(plain(await request), ['完整']);
    assert.equal(calls, 2);
});

test('incremental parsing preserves split anchors, multiline cues and JSON compatibility', () => {
    const { context } = loadBackground(() => { throw new Error('Unexpected request'); });
    const lines = [{ id: 10, text: 'One' }, { id: 11, text: 'Two' }];
    const parser = context.createStreamingTranslationParser(lines);
    const combined = {};
    for (const character of '```text\n[ID:10] 第一行 ||| 第二行\n续行\n[ID:11] 最后一句\n```') {
        parser.push(character);
        Object.assign(combined, parser.takeChanges());
    }
    assert.deepEqual(combined, { 10: '第一行\n第二行\n续行', 11: '最后一句' });
    assert.deepEqual(plain(parser.takeChanges()), {});
    const jsonParser = context.createStreamingTranslationParser(lines);
    jsonParser.push('{"10":"甲","11":"乙"}');
    assert.deepEqual(plain(jsonParser.takeChanges()), { 10: '甲', 11: '乙' });
});

test('stream updates are throttled and contain only IDs changed since the previous flush', async () => {
    let controller;
    const encoder = new TextEncoder();
    const loaded = loadBackground(async () => new Response(new ReadableStream({ start(value) { controller = value; } })));
    const port = loaded.connectPort();
    const request = port.send([{ id: 10, text: 'One' }, { id: 11, text: 'Two' }], llmSettings);
    await flushPromises();
    controller.enqueue(encoder.encode(sseDelta('[ID:10] 一')));
    await flushPromises();
    for (let i = 0; i < 10; i++) controller.enqueue(encoder.encode(sseDelta('二')));
    await flushPromises();
    assert.equal(port.messages.length, 1);
    await loaded.clock.advance(99);
    assert.equal(port.messages.length, 1);
    await loaded.clock.advance(1);
    assert.deepEqual(plain(port.messages.at(-1)), { type: 'partial', translations: { 10: '一' + '二'.repeat(10) } });
    controller.enqueue(encoder.encode(sseDelta('\n[ID:11] 三')));
    await loaded.clock.advance(100);
    assert.deepEqual(plain(port.messages.at(-1)), { type: 'partial', translations: { 11: '三' } });
    controller.enqueue(encoder.encode('data: [DONE]\n\n')); controller.close();
    await request;
    assert.equal(port.messages.filter(message => message.type === 'partial').length, 3);
});

test('a rate-limited queue head does not block an eligible request after a settings change', async () => {
    const loaded = loadBackground(() => { throw new Error('Unexpected fetch'); });
    const starts = [];
    const limited = { concurrency: 3, rpmLimitEnabled: true, rpmValue: 1 };
    await loaded.context.withTranslationRequest(limited, async () => starts.push(['first', loaded.clock.now()]));
    const waiting = loaded.context.withTranslationRequest(limited, async () => starts.push(['limited', loaded.clock.now()]));
    const eligible = loaded.context.withTranslationRequest({ concurrency: 3 }, async () => starts.push(['eligible', loaded.clock.now()]));
    await eligible;
    assert.deepEqual(starts, [['first', 0], ['eligible', 0]]);
    await loaded.clock.advance(60000);
    await waiting;
    assert.deepEqual(starts.at(-1), ['limited', 60000]);
});

test('batch port disconnection aborts active and queued HTTP requests', async () => {
    const signals = [];
    const loaded = loadBackground(async (_, options) => {
        signals.push(options.signal);
        return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('Fetch aborted')), { once: true }));
    });
    const active = loaded.connectPort('translate_batch'), queued = loaded.connectPort('translate_batch');
    const first = active.send(['First'], googleSettings), second = queued.send(['Second'], googleSettings);
    await flushPromises();
    await active.ping(); await queued.ping();
    assert.equal(signals.length, 1);
    queued.disconnect(); active.disconnect();
    await Promise.all([first, second]);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(active.messages, []); assert.deepEqual(queued.messages, []);
    await loaded.clock.advance(60000);
    assert.equal(signals.length, 1);
});

test('port pings do not duplicate requests and disconnection interrupts retry backoff immediately', async () => {
    for (const mode of ['translate_batch', 'translate_stream']) {
        let calls = 0, settled = false;
        const loaded = loadBackground(async () => { calls++; return { ok: false, status: 503, text: async () => 'Unavailable' }; });
        const port = loaded.connectPort(mode);
        await port.ping();
        const request = port.send([{ id: 7, text: 'Source' }], llmSettings).then(() => { settled = true; });
        await flushPromises();
        await port.ping();
        await port.send([{ id: 7, text: 'Duplicate' }], llmSettings);
        assert.equal(calls, 1);
        port.disconnect();
        await flushPromises();
        assert.equal(settled, true, 'Cancellation must not wait for the backoff timer');
        await request;
        await loaded.clock.advance(60000);
        assert.equal(calls, 1);
        assert.deepEqual(port.messages, []);
    }
});

test('response headers time out before Chrome can terminate a worker waiting for fetch', async () => {
    const signals = [];
    const loaded = loadBackground(async (_, options) => {
        signals.push(options.signal);
        if (signals.length === 1) {
            return new Promise((_, reject) => options.signal.addEventListener('abort', () => reject(new Error('Fetch aborted')), { once: true }));
        }
        return jsonResponse(googleResult('恢复'));
    });
    const stalled = loaded.context.handleBatchTranslation(['Stalled headers'], googleSettings);
    const waiting = loaded.context.handleBatchTranslation(['Waiting'], googleSettings);
    await loaded.clock.advance(24999);
    assert.equal(signals.length, 1);
    await loaded.clock.advance(1);
    assert.equal(signals[0].aborted, true);
    assert.deepEqual(plain(await waiting), ['恢复']);
    await loaded.clock.advance(1500);
    assert.deepEqual(plain(await stalled), ['恢复']);
    assert.equal(signals.length, 3);
});

test('rolling RPM history survives service worker restart via session storage', async () => {
    const saved = {};
    const storage = {
        async get(key) { return { [key]: saved[key] }; },
        async set(values) { Object.assign(saved, plain(values)); }
    };
    const settings = { ...googleSettings, rpmLimitEnabled: true, rpmValue: 1 };
    const firstWorker = loadBackground(async () => jsonResponse(googleResult('第一次')), storage);
    await firstWorker.context.handleBatchTranslation(['First'], settings);
    await flushPromises();
    assert.deepEqual(saved.crTranslationRequestStarts, { google: [0] });

    const starts = [];
    const nextWorker = loadBackground(async () => {
        starts.push(nextWorker.clock.now());
        return jsonResponse(googleResult('第二次'));
    }, storage);
    await nextWorker.clock.advance(30000);
    const request = nextWorker.context.handleBatchTranslation(['After worker wake'], settings);
    await nextWorker.clock.advance(29999);
    assert.deepEqual(starts, [], 'Restart must not reset the remaining RPM window');
    await nextWorker.clock.advance(1);
    assert.deepEqual(plain(await request), ['第二次']);
    assert.deepEqual(starts, [60000]);
    await flushPromises();
    assert.deepEqual(saved.crTranslationRequestStarts, { google: [60000] });
});

function memoryCacheStorage(initial = {}) {
    const saved = plain(initial);
    const writes = [];
    return {
        saved, writes,
        async get(key) { return { [key]: saved[key] == null ? saved[key] : plain(saved[key]) }; },
        async set(values) { writes.push(plain(values)); Object.assign(saved, plain(values)); }
    };
}

async function waitForIO(predicate) {
    for (let i = 0; i < 50 && !predicate(); i++) await new Promise(resolve => setImmediate(resolve));
    assert.equal(predicate(), true, 'Expected background I/O did not settle');
}

function requestedIds(options) {
    const payload = JSON.parse(options.body);
    return [...payload.messages[1].content.matchAll(/^\[ID:(\d+)\]/gm)].map(match => Number(match[1]));
}

async function cachedBatch(loaded, lines, settings = llmSettings, options = {}) {
    const port = loaded.connectPort('translate_batch');
    await port.send(lines, settings, { cacheContext: 'episode-track-A', ...options });
    await flushPromises();
    return port;
}

test('persistent cache survives a background restart and stores only opaque keys plus final text', async () => {
    const storage = memoryCacheStorage();
    let calls = 0;
    const fetch = async () => { calls++; return jsonResponse(completion('[ID:7] 译文')); };
    const settings = { ...llmSettings, apiKey: 'private-api-key' };
    const lines = [{ id: 7, text: 'Private source line' }];
    const first = loadBackground(fetch, undefined, storage);
    assert.equal((await cachedBatch(first, lines, settings)).messages.at(-1).success, true);
    assert.equal(storage.saved.crTranslationCacheV1.entries.length, 1);
    const serialized = JSON.stringify(storage.saved);
    for (const secret of ['private-api-key', 'translation.test', 'episode-track-A', 'Private source line', 'test-model']) {
        assert.equal(serialized.includes(secret), false);
    }
    assert.match(storage.saved.crTranslationCacheV1.entries[0][0], /^[a-f0-9]{64}$/);
    const restarted = loadBackground(fetch, undefined, storage);
    const hit = await cachedBatch(restarted, lines, { ...settings, apiKey: 'rotated-key' });
    assert.equal(calls, 1);
    assert.deepEqual(plain(hit.messages.at(-1).translations), ['译文']);
    assert.deepEqual(plain(hit.statuses), [{ type: 'status', phase: 'cache', cacheHits: 1 }]);
});

test('cache identities isolate source, episode, language and translation settings, but not scheduling or API keys', async () => {
    let calls = 0;
    const loaded = loadBackground(async (_, options) => {
        calls++;
        return jsonResponse(completion(requestedIds(options).map(id => `[ID:${id}] 译文`).join('\n')));
    }, undefined, memoryCacheStorage());
    const line = [{ id: 7, text: 'Source' }];
    await cachedBatch(loaded, line);
    await cachedBatch(loaded, line, { ...llmSettings, apiKey: 'new-key', concurrency: 9, batchSize: 50, streaming: false, rpmLimitEnabled: true, rpmValue: 1, autoRepairEnabled: false });
    assert.equal(calls, 1);
    for (const patch of [{ secondLang: 'ja-JP' }, { transMode: 'force_ai' }, { apiUrl: 'https://another.test/completions' }, { aiModel: 'other-model' }, { reasoningEnabled: false }]) {
        await cachedBatch(loaded, line, { ...llmSettings, ...patch });
    }
    await cachedBatch(loaded, line, llmSettings, { cacheContext: 'episode-track-B' });
    // Different cue ID with identical source text in the same episode shares cache (sign dedup).
    await cachedBatch(loaded, [{ id: 8, text: 'Source' }]);
    await cachedBatch(loaded, [{ id: 7, text: 'Changed source' }]);
    assert.equal(calls, 8);
});

test('partial cache hits send only missing cues and reconstruct the requested order across Port modes', async () => {
    const calls = [];
    const loaded = loadBackground(async (_, options) => {
        const ids = requestedIds(options); calls.push(ids);
        return jsonResponse(completion(ids.map(id => `[ID:${id}] 译${id}`).join('\n')));
    }, undefined, memoryCacheStorage());
    await cachedBatch(loaded, [{ id: 10, text: 'A' }]);
    const lines = [{ id: 12, text: 'C' }, { id: 10, text: 'A' }, { id: 11, text: 'B' }];
    const partialHit = await cachedBatch(loaded, lines);
    assert.deepEqual(calls, [[10], [12, 11]]);
    assert.deepEqual(plain(partialHit.messages.at(-1).translations), ['译12', '译10', '译11']);
    assert.deepEqual(plain(partialHit.messages[0]), { type: 'partial', translations: { 10: '译10' } });
    assert.equal(partialHit.statuses[0].cacheHits, 1);
    const stream = loaded.connectPort('translate_stream');
    await stream.send(lines, llmSettings, { cacheContext: 'episode-track-A' });
    assert.equal(calls.length, 2);
    assert.deepEqual(plain(stream.messages.at(-1).translations), ['译12', '译10', '译11']);
});

test('cached hits survive critical failures for missing cues in batch and stream modes', async () => {
    for (const mode of ['translate_batch', 'translate_stream']) {
        let calls = 0;
        const loaded = loadBackground(async () => ++calls === 1
            ? jsonResponse(completion('[ID:10] 已有译文'))
            : { ok: false, status: 401, text: async () => 'Invalid key' }, undefined, memoryCacheStorage());
        await cachedBatch(loaded, [{ id: 10, text: 'A' }]);
        const port = loaded.connectPort(mode);
        await port.send([{ id: 10, text: 'A' }, { id: 11, text: 'B' }], llmSettings, { cacheContext: 'episode-track-A' });
        const done = port.messages.at(-1);
        assert.equal(done.success, true);
        assert.deepEqual(plain(done.translations), ['已有译文', null]);
        assert.deepEqual(plain(done.missingIds), [11]);
        assert.equal(done.critical, true);
        assert.equal(done.retryable, false);
        assert.match(done.error, /401/);
    }
});

test('missing translations and failed streaming partials never enter the cache', async () => {
    const storage = memoryCacheStorage();
    const ids = [];
    const loaded = loadBackground(async (_, options) => {
        ids.push(requestedIds(options));
        return jsonResponse(completion(ids.length === 1 ? '[ID:10] 一\n[ID:11] 二' : '[ID:12] 三'));
    }, undefined, storage);
    const lines = [{ id: 10, text: 'A' }, { id: 11, text: 'B' }, { id: 12, text: 'C' }];
    const first = await cachedBatch(loaded, lines, { ...llmSettings, autoRepairEnabled: false });
    assert.deepEqual(plain(first.messages.at(-1).translations), ['一', '二', null]);
    assert.equal(storage.saved.crTranslationCacheV1.entries.length, 2);
    await cachedBatch(loaded, lines);
    assert.deepEqual(ids, [[10, 11, 12], [12]]);

    const failedStorage = memoryCacheStorage();
    const failed = loadBackground(async () => new Response(sseDelta('[ID:7] unfinished') + 'data: {"error":{"code":401,"message":"Invalid key"}}\n\n'), undefined, failedStorage);
    const port = failed.connectPort();
    await port.send([{ id: 7, text: 'Source' }], llmSettings, { cacheContext: 'episode-track-A' });
    assert.equal(port.messages.at(-1).success, false);
    assert.equal(failedStorage.saved.crTranslationCacheV1, undefined);
});

test('bypass cache replaces only selected cues and an older in-flight result cannot overwrite it', async () => {
    let calls = 0;
    const oldBody = deferred();
    const loaded = loadBackground(async (_, options) => {
        calls++;
        if (calls === 1) return { ok: true, json: () => oldBody.promise };
        return jsonResponse(completion(requestedIds(options).map(id => `[ID:${id}] 新${id}`).join('\n')));
    }, undefined, memoryCacheStorage());
    const settings = { ...llmSettings, concurrency: 2 };
    const oldRequest = cachedBatch(loaded, [{ id: 10, text: 'A' }, { id: 11, text: 'B' }], settings);
    await waitForIO(() => calls === 1);
    await cachedBatch(loaded, [{ id: 10, text: 'A' }], settings, { bypassCache: true });
    oldBody.resolve(completion('[ID:10] 旧10\n[ID:11] 旧11'));
    await oldRequest;
    const latest = await cachedBatch(loaded, [{ id: 10, text: 'A' }, { id: 11, text: 'B' }], settings);
    assert.equal(calls, 2);
    assert.deepEqual(plain(latest.messages.at(-1).translations), ['新10', '旧11']);
});

test('clear invalidates an in-flight request but allows later requests to cache fresh translations', async () => {
    const storage = memoryCacheStorage(), oldBody = deferred();
    let calls = 0;
    const loaded = loadBackground(async () => ++calls === 1
        ? { ok: true, json: () => oldBody.promise }
        : jsonResponse(completion('[ID:7] 清除后新译文')), undefined, storage);
    const oldRequest = cachedBatch(loaded, [{ id: 7, text: 'Source' }]);
    await waitForIO(() => calls === 1);
    assert.deepEqual(plain(await loaded.sendMessage({ action: 'clear_translation_cache' })), { success: true });
    oldBody.resolve(completion('[ID:7] 清除前旧译文'));
    await oldRequest;
    assert.deepEqual(storage.saved.crTranslationCacheV1.entries, []);
    await cachedBatch(loaded, [{ id: 7, text: 'Source' }]);
    const hit = await cachedBatch(loaded, [{ id: 7, text: 'Source' }]);
    assert.equal(calls, 2);
    assert.deepEqual(plain(hit.messages.at(-1).translations), ['清除后新译文']);
});

test('clear runs after an already-started storage write and queued snapshots are coalesced', async () => {
    const storage = memoryCacheStorage(), gate = deferred();
    let writes = 0;
    const originalSet = storage.set;
    storage.set = async values => { if (++writes === 1) await gate.promise; await originalSet(values); };
    const loaded = loadBackground(async (_, options) => jsonResponse(completion(requestedIds(options).map(id => `[ID:${id}] 译文`).join('\n'))), undefined, storage);
    await cachedBatch(loaded, [{ id: 1, text: 'A' }]);
    await cachedBatch(loaded, [{ id: 2, text: 'B' }]);
    await cachedBatch(loaded, [{ id: 3, text: 'C' }]);
    assert.equal(writes, 1, 'Translations must finish while the first storage write is pending');
    let cleared = false;
    const clear = loaded.sendMessage({ action: 'clear_translation_cache' }).then(result => { cleared = true; return result; });
    await flushPromises();
    assert.equal(cleared, false);
    gate.resolve();
    assert.equal((await clear).success, true);
    assert.deepEqual(storage.saved.crTranslationCacheV1.entries, []);
    assert.equal(writes, 2, 'Old dirty snapshots must not write after clear');
});

test('cache storage errors never prevent translation, and failed persistent clearing is reported', async () => {
    let calls = 0;
    const unavailable = { async get() { throw new Error('Unavailable'); }, async set() { throw new Error('Quota exceeded'); } };
    const loaded = loadBackground(async () => { calls++; return jsonResponse(completion('[ID:7] 仍可翻译')); }, undefined, unavailable);
    assert.equal((await cachedBatch(loaded, [{ id: 7, text: 'Source' }])).messages.at(-1).success, true);
    assert.equal((await cachedBatch(loaded, [{ id: 7, text: 'Source' }])).messages.at(-1).success, true);
    assert.equal(calls, 1);
    assert.equal((await loaded.sendMessage({ action: 'clear_translation_cache' })).success, false);
});

test('persistent cache evicts oldest entries to satisfy both count and conservative byte limits', async () => {
    for (const [count, textLength] of [[4005, 5], [1000, 1100]]) {
        const entries = Array.from({ length: count }, (_, i) => [i.toString(16).padStart(64, '0'), '译'.repeat(textLength)]);
        const storage = memoryCacheStorage({ crTranslationCacheV1: { version: 1, entries } });
        const loaded = loadBackground(async () => jsonResponse(completion('[ID:7] 新译文')), undefined, storage);
        await cachedBatch(loaded, [{ id: 7, text: 'Source' }]);
        const saved = storage.saved.crTranslationCacheV1;
        assert.ok(saved.entries.length <= 4000);
        assert.ok(JSON.stringify({ crTranslationCacheV1: saved }).length * 2 <= 2 * 1024 * 1024);
        assert.equal(saved.entries.some(([key]) => key === entries[0][0]), false);
        assert.equal(saved.entries.at(-1)[1], '新译文');
    }
});

test('Port telemetry distinguishes concurrency waiting, RPM waiting and retry backoff', async () => {
    const body = deferred();
    let calls = 0;
    const queued = loadBackground(async () => ++calls === 1 ? { ok: true, json: () => body.promise } : jsonResponse(completion('[ID:8] 八')));
    const first = queued.connectPort('translate_batch'), second = queued.connectPort('translate_batch');
    const a = first.send([{ id: 7, text: 'A' }], llmSettings), b = second.send([{ id: 8, text: 'B' }], llmSettings);
    await flushPromises();
    assert.deepEqual(first.statuses.map(item => item.phase), ['queued', 'translating']);
    assert.deepEqual(second.statuses.map(item => item.phase), ['queued']);
    body.resolve(completion('[ID:7] 七')); await Promise.all([a, b]);
    assert.deepEqual(second.statuses.map(item => item.phase), ['queued', 'translating']);

    let attempts = 0;
    const loaded = loadBackground(async () => ++attempts === 1
        ? { ok: false, status: 503, text: async () => 'Unavailable' }
        : jsonResponse(completion('[ID:7] 七')));
    const settings = { ...llmSettings, rpmLimitEnabled: true, rpmValue: 1 };
    const port = loaded.connectPort('translate_batch');
    const request = port.send([{ id: 7, text: 'A' }], settings);
    await loaded.clock.advance(2000);
    assert.ok(port.statuses.some(item => item.phase === 'retrying' && item.retryAfterMs === 2000));
    assert.ok(port.statuses.some(item => item.phase === 'rate_limited' && item.retryAfterMs === 58000));
    await loaded.clock.advance(58000); await request;
    assert.equal(attempts, 2);
    assert.equal(port.statuses.at(-1).phase, 'translating');
    assert.equal(settings.rpmValue, 1);
});

test('provider error details redact API keys, endpoint credentials and query secrets', async () => {
    const apiKey = 'private-api-secret';
    const apiUrl = 'https://user-name:pass-word@provider.test/chat?api_key=query-secret';
    const loaded = loadBackground(async () => new Response('data: ' + JSON.stringify({ error: { code: 401,
        message: `${apiKey} ${apiUrl} user-name pass-word query-secret Authorization: Bearer other-provider-token` } }) + '\n\n'));
    const port = loaded.connectPort();
    await port.send([{ id: 7, text: 'Source' }], { ...llmSettings, apiKey, apiUrl });
    const serialized = JSON.stringify(port.events);
    for (const secret of [apiKey, apiUrl, 'user-name', 'pass-word', 'query-secret', 'other-provider-token']) assert.equal(serialized.includes(secret), false);
    assert.equal(port.messages.at(-1).critical, true);
});

test('switching translation engines does not reuse a cached result from the previous engine', async () => {
    const calls = [];
    const loaded = loadBackground(async url => {
        calls.push(url);
        return url.includes('googleapis.com') ? jsonResponse(googleResult('谷歌结果')) : jsonResponse(completion('[ID:7] 模型结果'));
    }, undefined, memoryCacheStorage());
    const lines = [{ id: 7, text: 'Source' }];
    await cachedBatch(loaded, lines);
    const google = await cachedBatch(loaded, lines, { ...llmSettings, transEngine: 'google' });
    assert.equal(calls.length, 2);
    assert.deepEqual(plain(google.messages.at(-1).translations), ['谷歌结果']);
});

test('HTTP error truncation cannot expose a prefix of a long configured API key', async () => {
    const apiKey = 'secret-'.repeat(20);
    const loaded = loadBackground(async () => ({ ok: false, status: 401, text: async () => apiKey + ' rejected' }));
    const port = await cachedBatch(loaded, [{ id: 7, text: 'Source' }], { ...llmSettings, apiKey }, { cacheContext: undefined });
    assert.equal(JSON.stringify(port.events).includes('secret-'), false);
    assert.match(port.messages.at(-1).error, /redacted/);
});

test('retranslation fences also protect against an older request whose hashing finishes later', async () => {
    let calls = 0, hashes = 0;
    const gate = deferred();
    const loaded = loadBackground(async () => jsonResponse(completion(`[ID:7] ${++calls === 1 ? '新译文' : '旧请求结果'}`)), undefined, memoryCacheStorage());
    loaded.context.crypto = { subtle: { async digest(...args) {
        const hash = webcrypto.subtle.digest(...args);
        if (++hashes === 1) await gate.promise;
        return hash;
    } } };
    const oldRequest = cachedBatch(loaded, [{ id: 7, text: 'Source' }], llmSettings, { bypassCache: true });
    await waitForIO(() => hashes === 1);
    await cachedBatch(loaded, [{ id: 7, text: 'Source' }], llmSettings, { bypassCache: true });
    gate.resolve();
    await oldRequest;
    const hit = await cachedBatch(loaded, [{ id: 7, text: 'Source' }]);
    assert.equal(calls, 2);
    assert.deepEqual(plain(hit.messages.at(-1).translations), ['新译文']);
});

test('late cache initialization cannot restore entries after clear', async () => {
    const storage = memoryCacheStorage();
    const warm = loadBackground(async () => jsonResponse(completion('[ID:7] 旧缓存')), undefined, storage);
    await cachedBatch(warm, [{ id: 7, text: 'Source' }]);
    const oldSnapshot = plain(storage.saved);
    const gate = deferred();
    storage.get = () => gate.promise;
    let calls = 0;
    const restarted = loadBackground(async () => { calls++; return jsonResponse(completion('[ID:7] 新请求')); }, undefined, storage);
    const request = cachedBatch(restarted, [{ id: 7, text: 'Source' }]);
    await flushPromises();
    assert.equal((await restarted.sendMessage({ action: 'clear_translation_cache' })).success, true);
    gate.resolve(oldSnapshot);
    await request;
    assert.equal(calls, 1);
    assert.deepEqual(storage.saved.crTranslationCacheV1.entries, []);
});

test('a disconnect discovered while reporting translating prevents the HTTP attempt from starting', async () => {
    const loaded = loadBackground(() => { throw new Error('Unexpected fetch'); });
    const controller = new AbortController();
    let calls = 0;
    const request = loaded.context.withTranslationRequest(llmSettings, async () => { calls++; }, controller.signal,
        phase => { if (phase === 'translating') controller.abort(); });
    await assert.rejects(request, { name: 'AbortError' });
    assert.equal(calls, 0);
    assert.equal(await loaded.context.withTranslationRequest(llmSettings, async () => 'next'), 'next');
});


test('cold-start cache load timeout never overwrites persisted disk entries and merges on recovery', async () => {
    const existingKey = 'a'.repeat(64);
    const storage = memoryCacheStorage({ crTranslationCacheV1: { version: 1, entries: [[existingKey, '历史译文']] } });
    const originalGet = storage.get.bind(storage);
    let stallGet = true;
    storage.get = async key => {
        if (stallGet) return new Promise(() => {});
        return originalGet(key);
    };

    const loaded = loadBackground(async (_, options) => jsonResponse(
        completion(requestedIds(options).map(id => `[ID:${id}] 新译文${id}`).join('\n'))
    ), undefined, storage);
    let req1Done = false;
    const req1 = cachedBatch(loaded, [{ id: 7, text: 'Fresh cue' }], { ...llmSettings, apiKey: 'k' }).then(port => {
        req1Done = true;
        return port;
    });
    for (let i = 0; i < 10 && !req1Done; i++) {
        await loaded.clock.advance(1000);
        await new Promise(resolve => setImmediate(resolve));
    }
    assert.equal(req1Done, true);
    await req1;
    // Allow queued recovery write attempt to time out cleanly as well.
    for (let i = 0; i < 3; i++) {
        await loaded.clock.advance(1000);
        await new Promise(resolve => setImmediate(resolve));
    }

    // Disk cache must remain untouched while storage.get is timed out.
    assert.equal(storage.writes.length, 0);
    assert.deepEqual(storage.saved.crTranslationCacheV1.entries, [[existingKey, '历史译文']]);

    // Once storage recovers, subsequent write merges disk history underneath new entries.
    stallGet = false;
    await cachedBatch(loaded, [{ id: 8, text: 'Second cue' }], { ...llmSettings, apiKey: 'k' });
    await waitForIO(() => storage.writes.length >= 1);
    const entries = storage.saved.crTranslationCacheV1.entries;
    assert.equal(entries.some(([k, v]) => k === existingKey && v === '历史译文'), true);
    assert.equal(entries.some(([, v]) => v === '新译文7'), true);
    assert.equal(entries.some(([, v]) => v === '新译文8'), true);
});

test('identical source texts with different cue IDs deduplicate within a batch and share persistent cache', async () => {
    const calls = [];
    const loaded = loadBackground(async (_, options) => {
        const ids = requestedIds(options);
        calls.push(ids);
        return jsonResponse(completion(ids.map(id => `[ID:${id}] 招牌`).join('\n')));
    }, undefined, memoryCacheStorage());

    const first = await cachedBatch(loaded, [
        { id: 100, text: 'RAMEN SHOP' },
        { id: 101, text: 'RAMEN SHOP' },
        { id: 102, text: 'RAMEN SHOP' }
    ]);
    assert.deepEqual(calls, [[100]]);
    assert.deepEqual(plain(first.messages.at(-1).translations), ['招牌', '招牌', '招牌']);

    const second = await cachedBatch(loaded, [{ id: 250, text: 'RAMEN SHOP' }]);
    assert.equal(calls.length, 1);
    assert.deepEqual(plain(second.messages.at(-1).translations), ['招牌']);
});

test('Google target language normalization shares cache across es-419 and es-ES and preserves zh-CN/zh-TW', async () => {
    const urls = [];
    const loaded = loadBackground(async url => {
        urls.push(url);
        return jsonResponse(googleResult('Hola'));
    }, undefined, memoryCacheStorage());

    await cachedBatch(loaded, [{ id: 1, text: 'Hello' }], { ...googleSettings, secondLang: 'es-419' });
    await cachedBatch(loaded, [{ id: 2, text: 'Hello' }], { ...googleSettings, secondLang: 'es-ES' });
    assert.equal(urls.length, 1);
    assert.equal(new URL(urls[0]).searchParams.get('tl'), 'es');

    await cachedBatch(loaded, [{ id: 3, text: 'Hello' }], { ...googleSettings, secondLang: 'zh-CN' });
    await cachedBatch(loaded, [{ id: 4, text: 'Hello' }], { ...googleSettings, secondLang: 'zh-HK' });
    assert.equal(urls.length, 3);
    assert.equal(new URL(urls[1]).searchParams.get('tl'), 'zh-CN');
    assert.equal(new URL(urls[2]).searchParams.get('tl'), 'zh-TW');
});

test('OpenAI reasoning models omit temperature and proprietary reasoning field only targets OpenRouter', async () => {
    const payloads = [];
    const headersList = [];
    const loaded = loadBackground(async (_, options) => {
        payloads.push(JSON.parse(options.body));
        headersList.push(options.headers);
        return jsonResponse(completion('[ID:1] 译文'));
    });

    for (const aiModel of ['o1-preview', 'o3-mini', 'o4-mini', 'openai/gpt-5-mini']) {
        await loaded.context.handleBatchTranslation([{ id: 1, text: 'Hi' }], {
            ...llmSettings, apiUrl: 'https://api.openai.com/v1/chat/completions', aiModel, reasoningEnabled: false
        });
        const latest = payloads.at(-1);
        assert.equal('temperature' in latest, false, `${aiModel} must omit temperature`);
        assert.equal(latest.reasoning_effort, 'low');
        assert.equal('reasoning' in latest, false);
    }

    await loaded.context.handleBatchTranslation([{ id: 1, text: 'Hi' }], {
        ...llmSettings, apiUrl: 'https://api.deepseek.com/v1/chat/completions', aiModel: 'deepseek-chat', reasoningEnabled: false
    });
    assert.equal(payloads.at(-1).temperature, 0.1);
    assert.equal('reasoning' in payloads.at(-1), false);
    assert.equal(headersList.at(-1)['HTTP-Referer'], undefined);
    assert.equal(headersList.at(-1)['X-Title'], undefined);

    await loaded.context.handleBatchTranslation([{ id: 1, text: 'Hi' }], {
        ...llmSettings, apiUrl: 'https://openrouter.ai/api/v1/chat/completions', aiModel: 'meta-llama/llama-3', reasoningEnabled: false
    });
    assert.deepEqual(payloads.at(-1).reasoning, { enabled: false });
    assert.equal(headersList.at(-1)['HTTP-Referer'], 'https://www.crunchyroll.com');
    assert.equal(headersList.at(-1)['X-Title'], 'CR Dual Subs Plugin');
});

test('Google engine tolerates delimiter whitespace, bisects mismatches without literal delimiter leakage, splits long GET URLs, and guards empty responses', async () => {
    const queries = [];
    const loaded = loadBackground(async url => {
        const q = new URL(url).searchParams.get('q');
        queries.push(q);
        if (q.includes('MISMATCH_A') && q.includes('MISMATCH_B')) {
            // Simulate Google collapsing delimiter between lines.
            return jsonResponse(googleResult('甲\n\n乙'));
        }
        if (q === 'MISMATCH_A') return jsonResponse(googleResult('甲'));
        if (q === 'MISMATCH_B') return jsonResponse(googleResult('乙'));
        if (q.includes('SPACE_A')) return jsonResponse(googleResult('一\n ||| \n二'));
        if (q === 'EMPTY_RESP') return jsonResponse([null, null, 'en']);
        return jsonResponse(googleResult(q.split('\n\n|||\n\n').map((_, i) => `T${i}`).join('\n\n|||\n\n')));
    });

    const spaced = await loaded.context.handleBatchTranslation([
        { id: 1, text: 'SPACE_A' }, { id: 2, text: 'SPACE_B' }
    ], googleSettings);
    assert.deepEqual(plain(spaced), ['一', '二']);

    const bisected = await loaded.context.handleBatchTranslation([
        { id: 1, text: 'MISMATCH_A' }, { id: 2, text: 'MISMATCH_B' }
    ], googleSettings);
    assert.deepEqual(plain(bisected), ['甲', '乙']);

    // Oversized Japanese batch must be split so each encoded query stays bounded.
    const longLines = Array.from({ length: 20 }, (_, i) => ({ id: i, text: '日本語の字幕テスト文章です'.repeat(4) }));
    const beforeCount = queries.length;
    const longResult = await loaded.context.handleBatchTranslation(longLines, googleSettings);
    assert.equal(longResult.length, 20);
    assert.ok(queries.length - beforeCount > 1, 'Oversized batch must split into multiple Google GET requests');
    for (const q of queries.slice(beforeCount)) {
        assert.ok(encodeURIComponent(q).length <= 1800);
    }

    const emptyPromise = loaded.context.handleBatchTranslation([{ id: 1, text: 'EMPTY_RESP' }], googleSettings);
    const settledEmpty = emptyPromise.catch(err => err);
    await loaded.clock.advance(5000);
    const emptyErr = await settledEmpty;
    assert.match(emptyErr.message, /Google translation failed after 2 attempts/);
});

test('custom_llm rejects missing apiUrl and non-loopback HTTP as critical errors without falling back to Google', async () => {
    let fetchCalls = 0;
    const loaded = loadBackground(async () => {
        fetchCalls++;
        return jsonResponse(completion('[ID:1] 本地'));
    });

    for (const mode of ['translate_batch', 'translate_stream']) {
        const missingUrlPort = loaded.connectPort(mode);
        await missingUrlPort.send([{ id: 1, text: 'Hi' }], { ...llmSettings, apiUrl: '' });
        assert.equal(missingUrlPort.messages.at(-1).success, false);
        assert.equal(missingUrlPort.messages.at(-1).critical, true);

        const insecurePort = loaded.connectPort(mode);
        await insecurePort.send([{ id: 1, text: 'Hi' }], { ...llmSettings, apiUrl: 'http://remote.example/v1/chat/completions', apiKey: 'k' });
        assert.equal(insecurePort.messages.at(-1).success, false);
        assert.equal(insecurePort.messages.at(-1).critical, true);

        const ipv6LoopbackPort = loaded.connectPort(mode);
        await ipv6LoopbackPort.send([{ id: 1, text: 'Hi' }], { ...llmSettings, apiUrl: 'http://[::1]:11434/v1/chat/completions', apiKey: 'k' });
        assert.equal(ipv6LoopbackPort.messages.at(-1).success, false);
        assert.equal(ipv6LoopbackPort.messages.at(-1).critical, true);
    }
    assert.equal(fetchCalls, 0);

    // Localhost and 127.0.0.1 HTTP remain allowed for local Ollama/vLLM servers.
    const localIpResult = await loaded.context.handleBatchTranslation([{ id: 1, text: 'Hi' }], {
        ...llmSettings, apiUrl: 'http://127.0.0.1:11434/v1/chat/completions'
    });
    assert.deepEqual(plain(localIpResult), ['本地']);
    const localhostResult = await loaded.context.handleBatchTranslation([{ id: 1, text: 'Hi' }], {
        ...llmSettings, apiUrl: 'http://localhost:11434/v1/chat/completions'
    });
    assert.deepEqual(plain(localhostResult), ['本地']);
    assert.equal(fetchCalls, 2);
});

test('background loads apiKey from chrome.storage.local when omitted by content script', async () => {
    let sentAuth;
    const storage = memoryCacheStorage({ apiKey: 'stored-secret-key' });
    const loaded = loadBackground(async (_, options) => {
        sentAuth = options.headers.Authorization;
        return jsonResponse(completion('[ID:5] 已认证'));
    }, undefined, storage);

    const port = loaded.connectPort('translate_batch');
    await port.send([{ id: 5, text: 'Hello' }], { ...llmSettings });
    assert.equal(sentAuth, 'Bearer stored-secret-key');
    assert.deepEqual(plain(port.messages.at(-1).translations), ['已认证']);
});

test('Retry-After header delays retries capped at 30s and RPM buckets isolate engines', async () => {
    let llmCalls = 0;
    const loaded = loadBackground(async url => {
        if (url.includes('googleapis.com')) return jsonResponse(googleResult('谷歌'));
        llmCalls++;
        if (llmCalls === 1) {
            return {
                ok: false,
                status: 429,
                headers: new Headers({ 'Retry-After': '120' }),
                text: async () => JSON.stringify({ error: { message: 'Provider overloaded right now' } })
            };
        }
        return jsonResponse(completion('[ID:1] 恢复'));
    });

    // Exhaust Google RPM=1 bucket, then verify custom_llm is NOT blocked by Google's bucket.
    await loaded.context.handleBatchTranslation(['G1'], { ...googleSettings, rpmLimitEnabled: true, rpmValue: 1 });
    const llmReq = loaded.context.handleBatchTranslation([{ id: 1, text: 'L1' }], { ...llmSettings, rpmLimitEnabled: true, rpmValue: 10 });
    await flushPromises();
    assert.equal(llmCalls, 1, 'custom_llm must not wait on Google RPM bucket');

    // Retry-After: 120s must be capped at 30s.
    await loaded.clock.advance(29999);
    assert.equal(llmCalls, 1);
    await loaded.clock.advance(1);
    assert.deepEqual(plain(await llmReq), ['恢复']);
    assert.equal(llmCalls, 2);
});

test('concurrent ports requesting the same uncached cue coalesce into one HTTP request and survive single-port disconnect', async () => {
    let calls = 0;
    const body = deferred();
    const loaded = loadBackground(async () => {
        calls++;
        return { ok: true, json: () => body.promise };
    }, undefined, memoryCacheStorage());

    const portA = loaded.connectPort('translate_batch');
    const portB = loaded.connectPort('translate_batch');
    const reqA = portA.send([{ id: 10, text: 'Shared line' }], llmSettings, { cacheContext: 'ep-1' });
    const reqB = portB.send([{ id: 99, text: 'Shared line' }], llmSettings, { cacheContext: 'ep-1' });
    await waitForIO(() => calls === 1);

    // Disconnecting portA must NOT abort the shared request still awaited by portB.
    portA.disconnect();
    await reqA;
    body.resolve(completion('[ID:10] 共享译文'));
    await reqB;

    assert.equal(calls, 1);
    assert.deepEqual(plain(portB.messages.at(-1).translations), ['共享译文']);
});

test('non-streaming LLM and repairMissingCues tolerate slow headers beyond 25 seconds', async () => {
    let calls = 0;
    const gates = [deferred(), deferred()];
    const loaded = loadBackground(async () => {
        const idx = calls++;
        await gates[idx].promise;
        return jsonResponse(completion(idx === 0 ? '[ID:1] 一\n[ID:2] 二' : '[ID:3] 三'));
    });

    const req = loaded.context.handleBatchTranslation([
        { id: 1, text: 'One' }, { id: 2, text: 'Two' }, { id: 3, text: 'Three' }
    ], llmSettings);
    await loaded.clock.advance(60000);
    assert.equal(calls, 1, 'Non-streaming LLM headers must not abort at 25s');
    gates[0].resolve();
    await loaded.clock.advance(60000);
    assert.equal(calls, 2, 'repairMissingCues headers must not abort at 25s');
    gates[1].resolve();
    assert.deepEqual(plain(await req), ['一', '二', '三']);
});

test('null messages, null settings, and stalled session storage do not crash or deadlock', async () => {
    const stalledSession = { get: () => new Promise(() => {}), set: async () => {} };
    const loaded = loadBackground(async () => jsonResponse(googleResult('正常')), stalledSession);

    // Null onMessage payload must not throw synchronously.
    assert.doesNotThrow(() => loaded.sendMessage(null));

    // Null settings on Port must cleanly return a failure done event without throwing inside catch.
    const badPort = loaded.connectPort('translate_batch');
    await badPort.send([{ id: 1, text: 'Hi' }], null);
    assert.equal(badPort.messages.at(-1).type, 'done');
    assert.equal(badPort.messages.at(-1).success, false);

    // Stalled session storage must time out and release queued requests instead of deadlocking.
    const req = loaded.context.handleBatchTranslation(['Hi'], { ...googleSettings, rpmLimitEnabled: true, rpmValue: 5 });
    await loaded.clock.advance(1000);
    assert.deepEqual(plain(await req), ['正常']);
});

test('inline think tags, trailing model notes, escaped streaming JSON, end_turn finish_reason, and requestLimits are handled safely', async () => {
    let streamController;
    const encoder = new TextEncoder();
    const loaded = loadBackground(async () => new Response(new ReadableStream({ start(c) { streamController = c; } })));

    // Streaming split <think> tags and trailing blank-line notes must never leak into output.
    const port = loaded.connectPort('translate_stream');
    const streamReq = port.send([{ id: 10, text: 'Hello' }, { id: 11, text: 'World' }], llmSettings);
    await flushPromises();
    for (const piece of ['<th', 'ink>[ID:10] 草稿思考\n</th', 'ink>\n```pal-align\n[ID:10] 你好\n[ID:11] 世界\n\nNote: translated with anime style.\n```']) {
        streamController.enqueue(encoder.encode(sseDelta(piece)));
    }
    streamController.enqueue(encoder.encode('data: {"choices":[{"delta":{},"finish_reason":"end_turn"}]}\n\n'));
    streamController.close();
    await loaded.clock.advance(200);
    await streamReq;

    const partialsText = JSON.stringify(port.messages.filter(m => m.type === 'partial'));
    assert.equal(partialsText.includes('草稿思考'), false);
    assert.equal(partialsText.includes('Note:'), false);
    assert.deepEqual(plain(port.messages.at(-1)), { type: 'done', success: true, translations: ['你好', '世界'] });

    // Escaped streaming JSON partials and regex metacharacter IDs.
    const jsonPartials = loaded.context.extractPartialTranslations(
        '{"10": "Line1\\n\\"Quoted\\" \\u4f60\\u597d", "a+b(1)": "Safe"}',
        [{ id: 10, text: 'A' }, { id: 'a+b(1)', text: 'B' }]
    );
    assert.equal(jsonPartials[10], 'Line1\n"Quoted" 你好');
    assert.equal(jsonPartials['a+b(1)'], 'Safe');

    // requestLimits aligns with CRSettings.normalize on empty/null/boolean/overflow inputs.
    assert.deepEqual(plain(loaded.context.requestLimits({ concurrency: '', rpmLimitEnabled: true, rpmValue: null })), {
        concurrency: 3, rpm: 20, bucket: 'llm:default'
    });
    assert.deepEqual(plain(loaded.context.requestLimits({ concurrency: false, rpmLimitEnabled: true, rpmValue: 99999 })), {
        concurrency: 3, rpm: 1000, bucket: 'llm:default'
    });
});
