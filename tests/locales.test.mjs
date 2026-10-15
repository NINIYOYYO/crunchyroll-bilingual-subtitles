import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const directory = new URL('../_locales/', import.meta.url);
const read = locale => JSON.parse(fs.readFileSync(new URL(`${locale}/messages.json`, directory), 'utf8'));
const base = read('en');
test('all supported locales include the current UI messages and validation placeholders', () => {
    for (const locale of fs.readdirSync(directory)) {
        const messages = read(locale);
        for (const [key, value] of Object.entries(base)) {
            assert.ok(messages[key]?.message.trim(), `${locale}: missing ${key}`);
            for (const token of value.message.match(/\{[A-Za-z][A-Za-z0-9_]*\}/g) || []) {
                assert.ok(messages[key].message.includes(token), `${locale}.${key} lost ${token}`);
            }
        }
        assert.ok(messages.extension_description.message.length <= 132, `${locale}: extension description too long`);
        assert.equal(messages.translation_save_hint.message.includes('Refreshing'), false);
    }
});
