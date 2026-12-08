import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  createMarksheet, markAnswer, toggleUnsure, checkDeadline, enterOvertime, finishMarksheet,
  buildMarksheetResult, recordCheckpoint, noteHidden, remainingSec, partOf, PRESETS,
} from '../src/logic/marksheet.js';

const T0 = Date.UTC(2026, 11, 8, 10, 0, 0);
const min = (m) => T0 + m * 60_000;

const key = { test_id: 'demo-t1', answers: Object.fromEntries(Array.from({ length: 100 }, (_, i) => [String(101 + i), 'A'])) };

test('presets match the agreed ranges and limits', () => {
  assert.equal(PRESETS.reading_75m.time_limit_sec, 4500);
  assert.deepEqual(PRESETS.reading_75m.checkpoints.map((c) => [c.id, c.target_sec]), [
    ['part5_end', 600], ['part6_end', 1080], ['part7_single_end', 2580], ['part7_multi_end', 4500],
  ]);
  assert.deepEqual([PRESETS.listening_45m.from, PRESETS.listening_45m.to, PRESETS.listening_45m.time_limit_sec], [1, 100, 2700]);
  assert.deepEqual([PRESETS.part5_10m.from, PRESETS.part5_10m.to, PRESETS.part5_10m.time_limit_sec], [101, 130, 600]);
  assert.deepEqual([PRESETS.part7_55m.from, PRESETS.part7_55m.to, PRESETS.part7_55m.time_limit_sec], [147, 200, 3300]);
  assert.equal(partOf(1), 'Part 1');
  assert.equal(partOf(146), 'Part 6');
  assert.equal(partOf(147), 'Part 7');
});

test('deadline snapshot freezes in-time answers; extension answers are separated', () => {
  const s = createMarksheet({ presetId: 'reading_75m', sessionId: 's1', now: T0, testId: 'demo-t1' });
  assert.equal(remainingSec(s, min(10)), 3900);
  // in time: 101-180 answered, 101-170 correct (A), 171-180 wrong (B)
  for (let q = 101; q <= 180; q++) assert.equal(markAnswer(s, q, q <= 170 ? 'A' : 'B', min(0.5 * (q - 100))), 'marked');
  assert.equal(checkDeadline(s, min(74.9)), false);
  // deadline passes; first tap after the deadline triggers the snapshot instead of marking
  assert.equal(markAnswer(s, 181, 'A', min(75.2)), 'deadline');
  assert.equal(s.phase, 'deadline');
  assert.equal(s.snapshot.answered.length, 80);
  assert.equal(s.snapshot.blank.length, 20);
  assert.equal(s.answers[181], undefined);
  assert.equal(enterOvertime(s, min(75.3)), true);
  // in-time answers are locked during extension
  assert.equal(markAnswer(s, 171, 'A', min(76)), 'locked');
  for (let q = 181; q <= 195; q++) markAnswer(s, q, q <= 190 ? 'A' : 'C', min(76 + (q - 180)));
  finishMarksheet(s, min(95));
  const r = buildMarksheetResult(s, key);
  assert.equal(r.mode, 'marksheet');
  assert.equal(r.time_limit_sec, 4500);
  assert.deepEqual(r.summary, {
    total_questions: 100,
    answered_in_time: 80,
    blank_at_deadline: 20,
    answered_overtime: 15,
    correct_in_time: 70,
    correct_with_overtime: 80,
    unsure_count: 0,
  });
  const i181 = r.items.find((i) => i.q_num === 181);
  assert.equal(i181.in_time, false);
  assert.equal(i181.overtime_answer, true);
  assert.equal(r.items.find((i) => i.q_num === 101).in_time, true);
  assert.equal(r.items.find((i) => i.q_num === 200).user_choice, null);
});

test('deadline is detected from wall clock even if the app was asleep (no ticks)', () => {
  const s = createMarksheet({ presetId: 'part5_10m', sessionId: 's2', now: T0 });
  markAnswer(s, 101, 'A', min(1));
  finishMarksheet(s, min(30)); // reopened long after the deadline
  const r = buildMarksheetResult(s, null);
  assert.equal(s.snapshot.answered.length, 1);
  assert.equal(r.summary.answered_in_time, 1);
  assert.equal(r.summary.blank_at_deadline, 29);
  assert.equal(r.summary.correct_in_time, null); // no key
  assert.equal(r.summary.correct_with_overtime, null);
  assert.equal(r.items[0].is_correct, null);
});

test('finishing early: everything in time, no snapshot needed', () => {
  const s = createMarksheet({ presetId: 'part5_10m', sessionId: 's3', now: T0 });
  for (let q = 101; q <= 130; q++) markAnswer(s, q, 'A', min((q - 100) * 0.25));
  finishMarksheet(s, min(8));
  const r = buildMarksheetResult(s, key);
  assert.equal(s.snapshot, null);
  assert.equal(r.summary.correct_in_time, 30);
  assert.equal(r.summary.correct_with_overtime, 30);
  assert.equal(r.summary.answered_overtime, 0);
  assert.ok(Date.parse(r.finished_at) < Date.parse(r.deadline_at));
});

test('tap same choice clears; unsure flag, duration and interrupted', () => {
  const s = createMarksheet({ presetId: 'part5_10m', sessionId: 's4', now: T0 });
  markAnswer(s, 101, 'B', T0 + 20_000);
  assert.equal(s.answers[101].duration_sec, 20);
  assert.equal(markAnswer(s, 101, 'B', T0 + 21_000), 'cleared');
  noteHidden(s);
  markAnswer(s, 102, 'C', T0 + 50_000);
  assert.equal(s.answers[102].interrupted, true);
  assert.equal(s.answers[102].duration_sec, 30);
  assert.equal(s.answers[102].elapsed_sec, 50);
  assert.equal(toggleUnsure(s, 103), true);
  assert.equal(markAnswer(s, 99, 'A', T0 + 51_000), 'locked'); // out of range
  assert.throws(() => markAnswer(s, 104, 'E', T0 + 52_000));
  finishMarksheet(s, T0 + 60_000);
  const r = buildMarksheetResult(s, { answers: { 102: 'C' } }); // partial key
  assert.equal(r.summary.unsure_count, 1);
  assert.equal(r.summary.correct_in_time, 1);
  assert.equal(r.items.find((i) => i.q_num === 101).user_choice, null);
  assert.equal(r.items.find((i) => i.q_num === 103).correct_choice, null);
});

test('checkpoints record elapsed / remaining and overwrite on re-tap', () => {
  const s = createMarksheet({ presetId: 'reading_75m', sessionId: 's5', now: T0 });
  recordCheckpoint(s, 'part6_end', min(19));
  const cp = recordCheckpoint(s, 'part5_end', min(10.7));
  assert.equal(cp.elapsed_sec, 642);
  assert.equal(cp.remaining_sec, 3858);
  recordCheckpoint(s, 'part5_end', min(11));
  assert.deepEqual(s.checkpoints.map((c) => [c.id, c.elapsed_sec]), [['part5_end', 660], ['part6_end', 1140]]);
  assert.throws(() => recordCheckpoint(s, 'nope', min(12)));
});

test('custom range without time limit never snapshots', () => {
  const s = createMarksheet({ presetId: 'custom', sessionId: 's6', now: T0, from: 131, to: 146, timeLimitSec: 0 });
  markAnswer(s, 131, 'A', min(500));
  assert.equal(s.phase, 'running');
  finishMarksheet(s, min(600));
  const r = buildMarksheetResult(s, null);
  assert.equal(r.deadline_at, null);
  assert.equal(r.time_limit_sec, null);
  assert.equal(r.summary.total_questions, 16);
  assert.throws(() => createMarksheet({ presetId: 'custom', sessionId: 'x', now: T0, from: 150, to: 140 }));
});
