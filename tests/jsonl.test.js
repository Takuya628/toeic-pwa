import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonl, parsePart5Bank } from '../src/logic/jsonl.js';

const q = (id, extra = {}) =>
  JSON.stringify({
    source_id: id,
    question: `Q ${id} -------.`,
    choices: { A: 'a', B: 'b', C: 'c', D: 'd' },
    correct_choice: 'B',
    translation: '日本語訳',
    ...extra,
  });

test('skips blank and whitespace-only lines, handles CRLF and BOM', () => {
  const text = '﻿' + [q('x:1'), '', '   ', q('x:2')].join('\r\n') + '\r\n\r\n';
  const r = parsePart5Bank(text);
  assert.equal(r.items.length, 2);
  assert.deepEqual(r.errors, []);
  assert.equal(r.items[0].translation, '日本語訳');
});

test('collects malformed lines without aborting', () => {
  const text = [q('x:1'), '{not json', '[1,2]', '"str"', JSON.stringify({ question: 'no id' }), q('x:2')].join('\n');
  const r = parsePart5Bank(text);
  assert.deepEqual(r.items.map((i) => i.source_id), ['x:1', 'x:2']);
  assert.deepEqual(r.errors.map((e) => e.line), [2, 3, 4, 5]);
});

test('schema validation rejects bad questions', () => {
  const text = [
    q('bad:choice', { correct_choice: 'E' }),
    q('bad:choices', { choices: { A: 'a', B: 'b', C: 'c' } }),
    q('bad:question', { question: '' }),
    q('ok'),
  ].join('\n');
  const r = parsePart5Bank(text);
  assert.deepEqual(r.items.map((i) => i.source_id), ['ok']);
  assert.equal(r.errors.length, 3);
  assert.match(r.errors[0].message, /bad:choice/);
});

test('duplicate source_id: later line wins, first position kept', () => {
  const text = [q('x:1', { translation: 'old' }), q('x:2'), q('x:1', { translation: 'new' })].join('\n');
  const r = parsePart5Bank(text);
  assert.deepEqual(r.items.map((i) => i.source_id), ['x:1', 'x:2']);
  assert.equal(r.items[0].translation, 'new');
  assert.deepEqual(r.duplicates, ['x:1']);
});

test('generic parse with custom key and empty input', () => {
  assert.deepEqual(parseJsonl('').items, []);
  assert.deepEqual(parseJsonl(null).items, []);
  const r = parseJsonl('{"id":"a","v":1}\n{"id":"a","v":2}', { key: 'id' });
  assert.equal(r.items[0].v, 2);
});
