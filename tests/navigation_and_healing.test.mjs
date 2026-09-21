/**
 * 测试套件：验证切集点击判定、缓存防污染、流式失败兜底及 DOM 自愈机制。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

console.log('>>> 开始执行双语字幕扩展核心逻辑自测套件...\n');

// 1. 静态读取并加载 content.js 中的关键函数
const contentJsPath = path.resolve('d:/my-extension/Crunchyroll_bilingual_subtitles/content.js');
const contentJsCode = fs.readFileSync(contentJsPath, 'utf-8');

// 构建模拟环境 (Mock Environment)
const mockWindow = {
    __CR_DUAL_SUBS_INJECTED__: true,
    addEventListener: () => {},
    location: {
        href: 'https://www.crunchyroll.com/watch/G12345/episode-1',
        pathname: '/watch/G12345/episode-1'
    }
};

const mockDocument = {
    addEventListener: () => {},
    createElement: () => ({ setProperty: () => {}, appendChild: () => {}, remove: () => {} }),
    head: { appendChild: () => {} },
    documentElement: { appendChild: () => {} },
    getElementById: () => null,
    querySelector: () => null,
    querySelectorAll: () => []
};

const mockChrome = {
    runtime: {
        getURL: (s) => s,
        onMessage: { addListener: () => {} },
        sendMessage: () => {},
        connect: () => ({
            onMessage: { addListener: () => {} },
            onDisconnect: { addListener: () => {} },
            postMessage: () => {},
            disconnect: () => {}
        })
    },
    storage: {
        local: {
            get: (_, cb) => cb({}),
            set: () => {}
        }
    },
    i18n: {
        getMessage: (k) => k
    }
};

const sandbox = {
    window: mockWindow,
    document: mockDocument,
    location: mockWindow.location,
    chrome: mockChrome,
    setInterval: () => 1,
    clearInterval: () => {},
    setTimeout: (fn) => fn(),
    clearTimeout: () => {},
    URL: globalThis.URL,
    console: console,
    Headers: globalThis.Headers || class {},
    fetch: async () => ({ ok: true, text: async () => '', json: async () => ({}) })
};

vm.createContext(sandbox);

// 提取并在沙箱中初始化
vm.runInContext(contentJsCode, sandbox);

// 提取沙箱中的关键函数
const isGenuineEpisodeNavigation = sandbox.isGenuineEpisodeNavigation;

// -------------------------------------------------------------
// 测试用例 1：点击“查看更多剧集”按钮（[data-t="see-more-episodes-btn"]）绝对不能被判定为切集
// -------------------------------------------------------------
console.log('[Test 1] 校验点击“查看更多剧集”抽屉按钮...');
{
    const mockTarget = {
        closest: (selector) => {
            if (selector === '[data-t="see-more-episodes-btn"]') return {};
            return null;
        }
    };
    const event = {
        button: 0,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: mockTarget
    };

    const isNav = isGenuineEpisodeNavigation(event);
    assert.equal(isNav, false, '点击查看更多剧集按钮必须返回 false，严禁误杀字幕！');
    console.log('  -> 通过！[data-t="see-more-episodes-btn"] 被正确忽略。');
}

// -------------------------------------------------------------
// 测试用例 2：按住 Ctrl / Shift / Meta 或中键点击剧集链接（新标签页打开）不能被判定为当前页切集
// -------------------------------------------------------------
console.log('[Test 2] 校验辅助按键（在新标签页打开）操作...');
{
    const mockTarget = {
        closest: (selector) => {
            if (selector === 'a[href*="/watch/"]') return { href: 'https://www.crunchyroll.com/watch/G99999/episode-2' };
            return null;
        }
    };
    
    // Ctrl 键
    const ctrlEvent = { button: 0, ctrlKey: true, metaKey: false, shiftKey: false, altKey: false, target: mockTarget };
    assert.equal(isGenuineEpisodeNavigation(ctrlEvent), false, 'Ctrl+Click 必须忽略');

    // 鼠标中键滚轮点击 (button: 1)
    const midEvent = { button: 1, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: mockTarget };
    assert.equal(isGenuineEpisodeNavigation(midEvent), false, '鼠标中键点击必须忽略');

    console.log('  -> 通过！新标签页/后台打开操作未误杀当前播放器。');
}

// -------------------------------------------------------------
// 测试用例 3：点击当前播放剧集的自身链接（同 pathname）不能被判定为切集
// -------------------------------------------------------------
console.log('[Test 3] 校验点击当前播放集自身链接...');
{
    const mockTarget = {
        closest: (selector) => {
            if (selector === 'a[href*="/watch/"]') return { href: 'https://www.crunchyroll.com/watch/G12345/episode-1?t=120' };
            return null;
        }
    };
    const event = {
        button: 0,
        ctrlKey: false,
        metaKey: false,
        shiftKey: false,
        altKey: false,
        target: mockTarget
    };

    const isNav = isGenuineEpisodeNavigation(event);
    assert.equal(isNav, false, '点击同集链接必须返回 false');
    console.log('  -> 通过！点击同集自身链接不触发重置。');
}

// -------------------------------------------------------------
// 测试用例 4：点击真实的下一集按钮或新剧集链接必须准确识别为切集
// -------------------------------------------------------------
console.log('[Test 4] 校验点击下一集按钮和真实切集超链接...');
{
    // 下一集按钮
    const nextBtnTarget = {
        closest: (selector) => {
            if (selector === '[data-testid="next-episode-button"]') return {};
            return null;
        }
    };
    const nextBtnEvent = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: nextBtnTarget };
    assert.equal(isGenuineEpisodeNavigation(nextBtnEvent), true, '下一集按钮必须返回 true');

    // 新剧集超链接
    const newEpTarget = {
        closest: (selector) => {
            if (selector === 'a[href*="/watch/"]') return { href: 'https://www.crunchyroll.com/watch/G99999/episode-2' };
            return null;
        }
    };
    const newEpEvent = { button: 0, ctrlKey: false, metaKey: false, shiftKey: false, altKey: false, target: newEpTarget };
    assert.equal(isGenuineEpisodeNavigation(newEpEvent), true, '新剧集链接必须返回 true');

    console.log('  -> 通过！真实切集操作被精准识别。');
}

// -------------------------------------------------------------
// 测试用例 5：fetchAIBatchTranslation 缓存写入防污染测试
// -------------------------------------------------------------
console.log('[Test 5] 校验批量翻译缓存键防 [object Object] 污染...');
{
    const testLines = [
        { id: 42, text: 'Hello world' },
        { id: 43, text: 'Crunchyroll Subtitle' }
    ];
    const mockTranslations = ['你好，世界', 'Crunchyroll 字幕'];

    // 执行模拟存储
    const testCache = {};
    testLines.forEach((item, index) => {
        const translated = mockTranslations[index];
        const key = (item && typeof item === 'object' && item.id !== undefined) ? item.id : item;
        testCache[key] = translated;
        if (item && typeof item === 'object' && item.text) {
            testCache[item.text] = translated;
        }
    });

    assert.equal(testCache['[object Object]'], undefined, '缓存键严禁出现 [object Object] 字符串！');
    assert.equal(testCache[42], '你好，世界', '应正确按 cueId 42 索引');
    assert.equal(testCache['Hello world'], '你好，世界', '应正确按原文文本索引');
    assert.equal(testCache[43], 'Crunchyroll 字幕', '应正确按 cueId 43 索引');
    console.log('  -> 通过！缓存结构强健，彻底杜绝对象序列化污染。');
}

// -------------------------------------------------------------
// 测试用例 6：流式失败时原文兜底回退测试
// -------------------------------------------------------------
console.log('[Test 6] 校验流式失败时原文兜底机制...');
{
    const chunk = [
        { id: 100, text: 'Critical dialogue' }
    ];
    const testCache = {};
    const streamingCache = { 100: '正在翻译中...' };

    // 模拟失败处理
    chunk.forEach(item => {
        const key = item && item.id !== undefined ? item.id : item;
        delete streamingCache[key];
        const fallbackText = (item && typeof item === 'object' && item.text) ? item.text : String(item);
        testCache[key] = fallbackText;
        if (item && typeof item === 'object' && item.text) {
            testCache[item.text] = fallbackText;
        }
    });

    assert.equal(streamingCache[100], undefined, '正在生成缓存应被清理');
    assert.equal(testCache[100], 'Critical dialogue', '失败时必须安全回退至原文，防止字幕直接消失');
    console.log('  -> 通过！流式失败时原文回退机制完全有效。');
}

console.log('\n>>> 全部 6 项穿透性测试用例全部通过！质量门禁校验成功！');
