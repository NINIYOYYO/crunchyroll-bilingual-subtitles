import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const rootDir = new URL('../', import.meta.url);
const localesDir = new URL('../_locales/', import.meta.url);
const EXPECTED_LOCALES = ['ar', 'de', 'en', 'es', 'fr', 'id', 'ja', 'ko', 'ms', 'pt_BR', 'ru', 'th', 'vi', 'zh_CN', 'zh_TW'];
const CONTRACT_KEYS = ['lang_none', 'error_insecure_api_url', 'error_host_permission_denied'];

/** Read and parse a locale messages.json file while ensuring no UTF-8 BOM. */
function readLocale(locale) {
    const raw = fs.readFileSync(new URL(`${locale}/messages.json`, localesDir), 'utf8');
    assert.notEqual(raw.charCodeAt(0), 0xFEFF, `${locale}: messages.json must not have a UTF-8 BOM`);
    return JSON.parse(raw);
}

/** Collect all i18n message keys referenced across extension source files. */
function collectReferencedKeys() {
    const used = new Set(CONTRACT_KEYS);
    const sourceFiles = [
        'manifest.json', 'background.js', 'content.js', 'player-controls.js',
        'subtitle-tools.js', 'subtitle-ui.js', 'popup.html', 'popup.js'
    ];

    for (const file of sourceFiles) {
        const text = fs.readFileSync(new URL(file, rootDir), 'utf8');
        for (const match of text.matchAll(/__MSG_([A-Za-z0-9_]+)__/g)) {
            if (!match[1].startsWith('@@')) used.add(match[1]);
        }
        for (const match of text.matchAll(/\b(?:safeGetMessage|getMessage|message)\(\s*['"]([a-z0-9_]+)['"]/g)) {
            used.add(match[1]);
        }
        // Support single-line and multiline ternary key expressions in the first argument.
        for (const match of text.matchAll(/\b(?:safeGetMessage|getMessage|message)\(\s*[^,)]*\?\s*['"]([a-z0-9_]+)['"]\s*:\s*['"]([a-z0-9_]+)['"]/g)) {
            used.add(match[1]);
            used.add(match[2]);
        }
        for (const match of text.matchAll(/\bdata-i18n(?:-[a-z-]+)?=["']([a-z0-9_]+)["']/g)) {
            used.add(match[1]);
        }
    }

    const popupJs = fs.readFileSync(new URL('popup.js', rootDir), 'utf8');
    const labelsBlock = popupJs.match(/const labels = \{([\s\S]*?)\};/);
    if (labelsBlock) {
        for (const match of labelsBlock[1].matchAll(/:\s*['"]([a-z0-9_]+)['"]/g)) {
            used.add(match[1]);
        }
    }

    const popupHtml = fs.readFileSync(new URL('popup.html', rootDir), 'utf8');
    const selectRules = [
        ['lang-select', 'lang_', value => value.replace('-', '_').toLowerCase()],
        ['mode-select', 'mode_', value => value],
        ['engine-select', 'engine_', value => value.replace('_llm', '')]
    ];
    for (const [selectId, prefix, transform] of selectRules) {
        const selectMatch = popupHtml.match(new RegExp(`<select id="${selectId}"[^>]*>([\\s\\S]*?)<\\/select>`));
        if (selectMatch) {
            for (const opt of selectMatch[1].matchAll(/<option value="([^"]+)"/g)) {
                used.add(prefix + transform(opt[1]));
            }
        }
    }

    const subtitleToolsJs = fs.readFileSync(new URL('subtitle-tools.js', rootDir), 'utf8');
    const phasesBlock = subtitleToolsJs.match(/const PHASES = \{([\s\S]*?)\};/);
    if (phasesBlock) {
        for (const match of phasesBlock[1].matchAll(/(\w+)\s*:/g)) {
            used.add(`tools_phase_${match[1]}`);
        }
    }

    return used;
}

test('all 15 locales share identical keys, placeholders, CWS naming limits, and zero Emoji', () => {
    const locales = fs.readdirSync(localesDir).sort();
    assert.deepEqual(locales, EXPECTED_LOCALES, 'locale directory set must match the 15 supported locales');

    const base = readLocale('en');
    const baseKeys = Object.keys(base).sort();

    for (const locale of locales) {
        const messages = readLocale(locale);
        const localeKeys = Object.keys(messages).sort();
        assert.deepEqual(localeKeys, baseKeys, `${locale}: key set must match en exactly`);

        for (const key of baseKeys) {
            const text = messages[key]?.message;
            assert.equal(typeof text, 'string', `${locale}.${key}: message must be a string`);
            assert.ok(text.trim().length > 0, `${locale}.${key}: message must not be empty`);
            assert.equal(/\p{Extended_Pictographic}/u.test(text), false, `${locale}.${key}: must not contain Emoji`);

            const baseTokens = (base[key].message.match(/\{[A-Za-z][A-Za-z0-9_]*\}/g) || []).sort();
            const localeTokens = (text.match(/\{[A-Za-z][A-Za-z0-9_]*\}/g) || []).sort();
            assert.deepEqual(localeTokens, baseTokens, `${locale}.${key}: placeholder tokens must match en`);
        }

        const extName = messages.extension_name.message;
        assert.equal(/^crunchyroll/i.test(extName), false, `${locale}: extension_name must not start with Crunchyroll`);
        assert.ok(extName.length <= 45, `${locale}: extension_name (${extName.length}) exceeds 45 chars`);
        assert.ok(messages.extension_description.message.length <= 132, `${locale}: extension_description exceeds 132 chars`);
        assert.equal(messages.translation_save_hint.message.includes('Refreshing'), false);
    }
});

test('non-English locales have no untranslated key leaks and zh_TW contains no simplified Chinese', () => {
    const base = readLocale('en');
    const mustDifferFromEn = [
        'font_color_label', 'bg_opacity_label', 'toast_download_failed',
        'toast_no_official_subs', 'toast_parse_failed', 'toast_api_error',
        'save_button', 'style_section_title', 'translation_section_title',
        'lang_zh_cn', 'lang_ja_jp', 'lang_en_us', 'lang_none',
        'error_insecure_api_url', 'error_host_permission_denied'
    ];

    for (const locale of EXPECTED_LOCALES) {
        if (locale === 'en') continue;
        const messages = readLocale(locale);
        for (const key of mustDifferFromEn) {
            assert.notEqual(messages[key].message, base[key].message, `${locale}.${key}: appears untranslated (matches en)`);
        }
        assert.equal(messages.toast_api_error.message.includes('Batch API error'), false, `${locale}: obsolete Batch API error string`);
        assert.equal(messages.toast_parse_failed.message.includes('Parse failed!'), false, `${locale}: obsolete Parse failed string`);
    }

    const zhTW = readLocale('zh_TW');
    const simplifiedPatterns = [/简体/, /繁体/, /设置/, /颜色/, /语言/, /关闭/, /字体/, /[体颜与样设译语关简载缓页错网连]/];
    for (const [key, entry] of Object.entries(zhTW)) {
        for (const pattern of simplifiedPatterns) {
            assert.equal(pattern.test(entry.message), false, `zh_TW.${key}: contains simplified Chinese (${entry.message})`);
        }
    }
});

test('all referenced i18n keys exist and zero dead keys remain', () => {
    const base = readLocale('en');
    const baseKeys = new Set(Object.keys(base));
    const referencedKeys = collectReferencedKeys();

    const missing = [...referencedKeys].filter(key => !baseKeys.has(key)).sort();
    assert.deepEqual(missing, [], `Referenced i18n keys missing from _locales/en/messages.json: ${missing.join(', ')}`);

    const dead = [...baseKeys].filter(key => !referencedKeys.has(key)).sort();
    assert.deepEqual(dead, [], `Dead/unreferenced i18n keys in _locales/en/messages.json: ${dead.join(', ')}`);
});
