import { test } from 'node:test';
import assert from 'node:assert/strict';
import { utf8ToBase64, base64ToUtf8, bytesToBase64, base64ToBytes } from '../src/logic/base64.js';

const JA = '品詞問題（be well + 過去分詞）— 「正解はB」です。🎯 改行\nあり';

test('round-trips Japanese / emoji UTF-8 text', () => {
  assert.equal(base64ToUtf8(utf8ToBase64(JA)), JA);
});

test('matches Node Buffer (reference UTF-8 Base64)', () => {
  assert.equal(utf8ToBase64(JA), Buffer.from(JA, 'utf8').toString('base64'));
  assert.equal(base64ToUtf8(Buffer.from(JA, 'utf8').toString('base64')), JA);
});

test('raw btoa() would break on Japanese (the trap we avoid)', () => {
  assert.throws(() => btoa(JA));
});

test('decodes GitHub-style Base64 with newlines every 60 chars', () => {
  const long = JA.repeat(20);
  const wrapped = Buffer.from(long, 'utf8').toString('base64').replace(/(.{60})/g, '$1\n') + '\n';
  assert.ok(wrapped.includes('\n'));
  assert.equal(base64ToUtf8(wrapped), long);
});

test('handles CRLF / spaces and missing padding', () => {
  const b = Buffer.from('あいう', 'utf8').toString('base64'); // 12 chars, no padding
  assert.equal(base64ToUtf8(` ${b.slice(0, 5)}\r\n${b.slice(5)} `), 'あいう');
  const unpadded = Buffer.from('あ!', 'utf8').toString('base64').replace(/=+$/, '');
  assert.equal(base64ToUtf8(unpadded), 'あ!');
});

test('strips UTF-8 BOM and handles empty input', () => {
  const withBom = Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from('{"a":"日本"}')]).toString('base64');
  assert.equal(base64ToUtf8(withBom), '{"a":"日本"}');
  assert.equal(base64ToUtf8(''), '');
  assert.equal(utf8ToBase64(''), '');
});

test('large payload (> chunk size) round-trips', () => {
  const big = 'テスト問題ABC'.repeat(20000);
  assert.equal(base64ToUtf8(utf8ToBase64(big)), big);
});

test('bytes helpers are inverse', () => {
  const bytes = new Uint8Array([0, 255, 128, 1, 2, 3]);
  assert.deepEqual([...base64ToBytes(bytesToBase64(bytes))], [...bytes]);
});
