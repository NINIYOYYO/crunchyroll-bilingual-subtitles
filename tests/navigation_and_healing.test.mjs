/**
 * 导航回归。异步管线与 DOM 自愈回归见 content.test.mjs。
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';

console.log('>>> 开始执行双语字幕扩展核心逻辑自测套件...\n');

// 1. 静态读取并加载 content.js 中的关键函数
const contentJsPath = new URL('../content.js', import.meta.url);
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
        id: 'test-extension',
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
        onChanged: { addListener: () => {} },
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
    CRSubtitleUI: { setup() {}, apply() {}, remove() {} },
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
vm.runInContext(fs.readFileSync(new URL('../settings.js', import.meta.url), 'utf-8'), sandbox);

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

console.log('\n>>> 全部 4 项导航测试通过；业务管线回归见 content.test.mjs。');
