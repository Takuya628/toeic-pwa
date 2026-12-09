// Part 5 speed drill: set composition + result building (Schema v1, mode "part5_drill").

import { isOvertime } from './timer.js';
import { round1 } from './ids.js';

export const DEFAULT_DRILL_CONFIG = Object.freeze({
  set_size: 20,
  target_sec_per_q: 20,
  overtime_threshold_sec: 30,
});

export const MAX_REVIEW = 5;

/** Mulberry32 seeded PRNG (deterministic shuffles in tests). */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/** Why the latest attempt flags a question as weak, or null. */
export function weaknessOf(attempt, thresholdSec) {
  if (!attempt) return null;
  if (attempt.is_correct === false) return 'wrong';
  if (attempt.unsure) return 'unsure';
  const over =
    typeof attempt.overtime === 'boolean'
      ? attempt.overtime && !attempt.interrupted
      : isOvertime(Number(attempt.duration_sec) || 0, !!attempt.interrupted, thresholdSec);
  if (over) return 'overtime';
  return null;
}

const WEAK_RANK = { wrong: 0, unsure: 1, overtime: 2 };

/**
 * Collapse result history to per-question stats. Accepts drill result objects
 * (schema v1); non-drill results are ignored.
 * @returns {Map<string, {attempts:number, last:object, lastAt:string}>}
 */
export function historyStats(results) {
  const stats = new Map();
  for (const r of results || []) {
    if (!r || r.mode !== 'part5_drill' || !Array.isArray(r.items)) continue;
    for (const it of r.items) {
      if (!it || !it.source_id) continue;
      const at = it.answered_at || r.finished_at || r.started_at || '';
      const t = Date.parse(at) || 0;
      const s = stats.get(it.source_id) || { attempts: 0, last: null, lastAt: '', lastT: -1 };
      s.attempts += 1;
      if (t >= s.lastT) {
        s.last = it;
        s.lastAt = at;
        s.lastT = t;
      }
      stats.set(it.source_id, s);
    }
  }
  return stats;
}

/**
 * Build one drill set.
 *  1. Review slot: up to `maxReview` questions whose LATEST attempt was wrong /
 *     unsure / uninterrupted-overtime (wrong first, then oldest attempt first).
 *  2. Fill with never-attempted questions in bank order.
 *  3. If still short (bank nearly exhausted), backfill with already-attempted
 *     questions, least recently attempted first.
 * The final order is shuffled; source_ids are always unique.
 */
export function buildDrillSet({
  bank,
  results = [],
  setSize = DEFAULT_DRILL_CONFIG.set_size,
  maxReview = MAX_REVIEW,
  thresholdSec = DEFAULT_DRILL_CONFIG.overtime_threshold_sec,
  rand = Math.random,
}) {
  const seen = new Set();
  const uniqueBank = [];
  for (const q of bank || []) {
    if (q && q.source_id && !seen.has(q.source_id)) {
      seen.add(q.source_id);
      uniqueBank.push(q);
    }
  }
  const stats = historyStats(results);
  const unseen = [];
  const weak = [];
  const attempted = [];
  for (const q of uniqueBank) {
    const s = stats.get(q.source_id);
    if (!s) {
      unseen.push(q);
      continue;
    }
    const w = weaknessOf(s.last, thresholdSec);
    if (w) weak.push({ q, w, at: s.lastAt });
    else attempted.push({ q, at: s.lastAt });
  }
  const byOldest = (a, b) => (Date.parse(a.at) || 0) - (Date.parse(b.at) || 0);
  weak.sort((a, b) => WEAK_RANK[a.w] - WEAK_RANK[b.w] || byOldest(a, b));

  const size = Math.max(0, Math.floor(setSize));
  const review = weak.slice(0, Math.min(maxReview, size));
  const fresh = unseen.slice(0, size - review.length);
  const picked = new Set([...review.map((x) => x.q.source_id), ...fresh.map((q) => q.source_id)]);
  const backfillPool = [...weak.slice(review.length), ...attempted]
    .filter((x) => !picked.has(x.q.source_id))
    .sort(byOldest);
  const backfill = backfillPool.slice(0, size - review.length - fresh.length).map((x) => x.q);

  const items = shuffle([...review.map((x) => x.q), ...fresh, ...backfill], rand);
  return {
    items,
    reviewIds: review.map((x) => x.q.source_id),
    reviewReasons: Object.fromEntries(review.map((x) => [x.q.source_id, x.w])),
    counts: { review: review.length, fresh: fresh.length, backfill: backfill.length },
    unseenCount: unseen.length,
    weakCount: weak.length,
  };
}

/**
 * Bank runway: how many daily sets of NEW questions remain.
 * `low` when fewer than `thresholdDays` full sets are left.
 */
export function bankRunway({ unseenCount, setSize, setsPerDay = 1, thresholdDays = 3 }) {
  const perDay = Math.max(1, setSize * setsPerDay);
  const days = Math.floor(unseenCount / perDay);
  return { days, low: days < thresholdDays, needed: Math.max(0, thresholdDays * perDay - unseenCount) };
}

/**
 * Build a schema-v1 `part5_drill` result.
 * @param {{sessionId:string, startedAt:string, finishedAt:string, config:object,
 *   records: {question:object, user_choice:string|null, unsure:boolean, duration_sec:number,
 *             interrupted:boolean, answered_at:string}[]}} p
 */
export function buildDrillResult({ sessionId, startedAt, finishedAt, config, records }) {
  const cfg = { ...DEFAULT_DRILL_CONFIG, ...config };
  const items = records.map((r) => {
    const q = r.question;
    const duration = round1(Number(r.duration_sec) || 0);
    const interrupted = !!r.interrupted;
    return {
      source_id: q.source_id,
      source_book: q.source_book ?? null,
      category: q.category ?? null,
      user_choice: r.user_choice ?? null,
      correct_choice: q.correct_choice,
      is_correct: r.user_choice != null && r.user_choice === q.correct_choice,
      unsure: !!r.unsure,
      duration_sec: duration,
      interrupted,
      overtime: isOvertime(duration, interrupted, cfg.overtime_threshold_sec),
      answered_at: r.answered_at,
    };
  });
  const correct = items.filter((i) => i.is_correct).length;
  return {
    schema_version: 1,
    session_id: sessionId,
    mode: 'part5_drill',
    started_at: startedAt,
    finished_at: finishedAt,
    config: {
      set_size: cfg.set_size,
      target_sec_per_q: cfg.target_sec_per_q,
      overtime_threshold_sec: cfg.overtime_threshold_sec,
    },
    summary: {
      total: items.length,
      correct,
      wrong: items.length - correct,
      unsure: items.filter((i) => i.unsure).length,
      overtime_uninterrupted: items.filter((i) => i.overtime).length,
      interrupted_count: items.filter((i) => i.interrupted).length,
      total_active_sec: round1(items.reduce((a, i) => a + i.duration_sec, 0)),
    },
    items,
  };
}
