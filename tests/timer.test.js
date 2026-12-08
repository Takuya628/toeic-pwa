import { test } from 'node:test';
import assert from 'node:assert/strict';
import { QuestionTimer, isOvertime, paceDeltaSec, formatPace } from '../src/logic/timer.js';

function clock(start = 1000) {
  let t = start;
  return { now: () => t, advance: (ms) => (t += ms) };
}

test('measures by timestamp difference (not tick counting)', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now });
  tm.start();
  c.advance(12_340);
  const r = tm.stop();
  assert.equal(r.durationSec, 12.3);
  assert.equal(r.interrupted, false);
});

test('hidden time (screen lock) is excluded and marks interrupted', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now });
  tm.start();
  c.advance(8_000);
  tm.pause(); // visibilitychange hidden / pagehide
  c.advance(600_000); // 10 minutes locked
  tm.resume();
  c.advance(4_000);
  const r = tm.stop();
  assert.equal(r.durationSec, 12);
  assert.equal(r.interrupted, true);
});

test('pause/resume are idempotent and resume before start / after stop is a no-op', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now });
  tm.resume();
  assert.equal(tm.running, false);
  tm.start();
  c.advance(1000);
  tm.pause();
  tm.pause();
  c.advance(5000);
  tm.resume();
  tm.resume();
  c.advance(1000);
  const r = tm.stop();
  assert.equal(r.durationSec, 2);
  tm.resume();
  c.advance(9000);
  assert.equal(tm.elapsedMs(), 2000);
});

test('heartbeat excludes silent freeze gaps (no visibility event fired)', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now, gapMs: 5000 });
  tm.start();
  for (let i = 0; i < 10; i++) {
    c.advance(500);
    assert.equal(tm.heartbeat(), false);
  }
  c.advance(120_000); // frozen
  assert.equal(tm.heartbeat(), true);
  c.advance(500);
  tm.heartbeat();
  const r = tm.stop();
  assert.equal(r.durationSec, 5.5);
  assert.equal(r.interrupted, true);
});

test('start() resets per-question state', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now });
  tm.start();
  tm.pause();
  tm.start();
  c.advance(3000);
  assert.deepEqual(tm.stop(), { durationSec: 3, interrupted: false });
});

test('overtime: only uninterrupted and strictly over threshold', () => {
  assert.equal(isOvertime(31, false, 30), true);
  assert.equal(isOvertime(30, false, 30), false);
  assert.equal(isOvertime(95, true, 30), false);
});

test('cumulative pace delta and formatting', () => {
  assert.equal(paceDeltaSec({ answeredDurations: [10, 12, 24], targetSecPerQ: 20 }), -14);
  assert.equal(paceDeltaSec({ answeredDurations: [30, 32], targetSecPerQ: 20 }), 22);
  // in-progress question only counts once over target
  assert.equal(paceDeltaSec({ answeredDurations: [10], targetSecPerQ: 20, currentElapsedSec: 15 }), -10);
  assert.equal(paceDeltaSec({ answeredDurations: [10], targetSecPerQ: 20, currentElapsedSec: 26 }), -4);
  assert.equal(formatPace(-14), '-14秒 順調');
  assert.equal(formatPace(22), '+22秒 遅れ');
  assert.equal(formatPace(0.3), '±0秒 ちょうど');
});

// R1-04
test('R1-04: freeze -> thaw -> immediate tap (before any heartbeat) excludes the gap at stop()', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now, gapMs: 5000, expectHeartbeat: true });
  tm.start();
  for (let i = 0; i < 8; i++) {
    c.advance(500);
    tm.heartbeat();
  }
  c.advance(300_000); // iOS froze the page silently for 5 minutes
  const r = tm.stop(); // the thawing tap is handled before the next heartbeat
  assert.equal(r.durationSec, 4);
  assert.equal(r.interrupted, true);
  assert.equal(isOvertime(r.durationSec, r.interrupted, 30), false);
});

test('R1-04: freeze right after start (no beat yet) is also excluded', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now, expectHeartbeat: true });
  tm.start();
  c.advance(90_000);
  const r = tm.stop();
  assert.equal(r.durationSec, 0);
  assert.equal(r.interrupted, true);
});

test('R1-04: normal answers with regular heartbeats are not marked interrupted', () => {
  const c = clock();
  const tm = new QuestionTimer({ now: c.now, expectHeartbeat: true });
  tm.start();
  for (let i = 0; i < 70; i++) {
    c.advance(500);
    tm.heartbeat();
  }
  c.advance(400);
  const r = tm.stop();
  assert.equal(r.durationSec, 35.4);
  assert.equal(r.interrupted, false);
  assert.equal(isOvertime(r.durationSec, r.interrupted, 30), true);
});
