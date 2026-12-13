import test from 'node:test';
import assert from 'node:assert/strict';
import { injectTraditionalChineseIntoCsd } from '../src/csd.mjs';

function toUtf16Bom(text) {
  return Buffer.from('\ufeff' + text, 'utf16le');
}

test('injectTraditionalChineseIntoCsd replaces Japanese block and preserves CRLF', () => {
  const input = [
    'description',
    '\t1 test_stat_id',
    '\t1',
    '\t\t# "English line"',
    '\tlang "Japanese"',
    '\t1',
    '\t\t# "日本語のテキスト"',
    '\tlang "Traditional Chinese"',
    '\t1',
    '\t\t# "繁體中文測試"',
    '',
  ].join('\r\n');

  const { data, statistics } = injectTraditionalChineseIntoCsd(toUtf16Bom(input), 'test.csd', 'Japanese');
  const out = data.toString('utf16le', 2);

  assert.equal(statistics.descriptions, 1);
  assert.equal(statistics.withTraditional, 1);
  assert.equal(statistics.changed, 1);
  assert.equal(statistics.inserted, 0);
  assert.equal(statistics.fallback, 0);
  assert.ok(out.includes('\tlang "Japanese"\r\n\t1\r\n\t\t# "繁體中文測試"\r\n'));
  assert.ok(!out.includes('日本語のテキスト'));
});

test('injectTraditionalChineseIntoCsd inserts Japanese block when missing', () => {
  const input = [
    'description',
    '\t1 missing_ja_stat',
    '\t1',
    '\t\t# "English only + zh"',
    '\tlang "Traditional Chinese"',
    '\t1',
    '\t\t# "只有繁中"',
    '',
  ].join('\n');

  const { data, statistics } = injectTraditionalChineseIntoCsd(toUtf16Bom(input), 'insert.csd', 'Japanese');
  const out = data.toString('utf16le', 2);

  assert.equal(statistics.inserted, 1);
  assert.equal(statistics.changed, 1);
  assert.ok(out.includes('\tlang "Japanese"\n\t1\n\t\t# "只有繁中"'));

  // Re-running should be idempotent.
  const second = injectTraditionalChineseIntoCsd(data, 'insert.csd', 'Japanese');
  assert.equal(second.statistics.changed, 0);
  assert.deepEqual(second.data, data);
});

test('injectTraditionalChineseIntoCsd counts fallback when Traditional Chinese is absent', () => {
  const input = [
    'description',
    '\t1 no_zh_stat',
    '\t1',
    '\t\t# "English only"',
    '\tlang "Japanese"',
    '\t1',
    '\t\t# "日本語のみ"',
    '',
  ].join('\n');

  const raw = toUtf16Bom(input);
  const { data, statistics } = injectTraditionalChineseIntoCsd(raw, 'fallback.csd', 'Japanese');

  assert.equal(statistics.withTraditional, 0);
  assert.equal(statistics.fallback, 1);
  assert.equal(statistics.changed, 0);
  assert.deepEqual(data, raw);
});

test('injectTraditionalChineseIntoCsd rejects missing UTF-16LE BOM', () => {
  assert.throws(
    () => injectTraditionalChineseIntoCsd(Buffer.from('description\n', 'utf8'), 'bad.csd'),
    /UTF-16LE/i,
  );
});
