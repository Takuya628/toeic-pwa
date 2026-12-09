// Official test mark sheet (Schema v1, mode "marksheet").
//
// Time model: the deadline is WALL-CLOCK (`Date.now()` based) because the
// paper test keeps running while the phone is locked. All functions take an
// explicit `now` (ms epoch) so they are pure / testable and the state object
// is plain JSON (persisted to IndexedDB on every change so an iOS reload can
// resume the session).
//
// Phases: running -> (deadline reached) deadline -> overtime -> finished
//                 \-> finished (finished early / no limit)
// At the deadline the in-time answers are frozen ("snapshot"). In overtime
// only questions that were blank at the deadline can be answered; those count
// toward "correct_with_overtime" but never toward "correct_in_time".

import { round1, toLocalIso } from './ids.js';

export const CHOICES = ['A', 'B', 'C', 'D'];

export const PRESETS = Object.freeze({
  reading_75m: {
    id: 'reading_75m',
    label: 'Reading 75分 (Q101-200)',
    from: 101,
    to: 200,
    time_limit_sec: 4500,
    checkpoints: [
      { id: 'part5_end', label: 'Part 5 終了 (Q130)', target_sec: 600 },
      { id: 'part6_end', label: 'Part 6 終了 (Q146)', target_sec: 1080 },
      { id: 'part7_single_end', label: 'Part 7 単終了 (Q175)', target_sec: 2580 },
      { id: 'part7_multi_end', label: 'Part 7 複終了 (Q200)', target_sec: 4500 },
    ],
  },
  listening_45m: { id: 'listening_45m', label: 'Listening 45分 (Q1-100)', from: 1, to: 100, time_limit_sec: 2700, checkpoints: [] },
  part5_10m: { id: 'part5_10m', label: 'Part 5 (Q101-130, 10分)', from: 101, to: 130, time_limit_sec: 600, checkpoints: [] },
  part7_55m: { id: 'part7_55m', label: 'Part 7 (Q147-200, 55分)', from: 147, to: 200, time_limit_sec: 3300, checkpoints: [] },
  custom: { id: 'custom', label: 'カスタム範囲', from: 101, to: 200, time_limit_sec: 0, checkpoints: [] },
});

/** TOEIC L&R part for a question number. */
export function partOf(q) {
  if (q >= 1 && q <= 6) return 'Part 1';
  if (q <= 31) return 'Part 2';
  if (q <= 70) return 'Part 3';
  if (q <= 100) return 'Part 4';
  if (q <= 130) return 'Part 5';
  if (q <= 146) return 'Part 6';
  if (q <= 200) return 'Part 7';
  return null;
}

export function questionRange(from, to) {
  const out = [];
  for (let q = from; q <= to; q++) out.push(q);
  return out;
}

/**
 * @param {{presetId:string, sessionId:string, now:number, from?:number, to?:number,
 *   timeLimitSec?:number, testId?:string|null, label?:string}} p
 */
export function createMarksheet(p) {
  const preset = PRESETS[p.presetId];
  if (!preset) throw new Error(`unknown preset ${p.presetId}`);
  const from = Math.trunc(p.from ?? preset.from);
  const to = Math.trunc(p.to ?? preset.to);
  if (!(from >= 1 && to <= 200 && from <= to)) throw new Error('invalid question range');
  const limit = Math.max(0, Math.round(p.timeLimitSec ?? preset.time_limit_sec));
  return {
    session_id: p.sessionId,
    preset: preset.id,
    test_id: p.testId ?? null,
    label: p.label || preset.label,
    from,
    to,
    time_limit_sec: limit,
    started_ms: p.now,
    deadline_ms: limit > 0 ? p.now + limit * 1000 : null,
    finished_ms: null,
    phase: 'running',
    answers: {},
    unsure: {},
    last_mark_ms: p.now,
    hidden_since_mark: false,
    snapshot: null,
    checkpoint_defs: preset.checkpoints.map((c) => ({ ...c })),
    checkpoints: [],
  };
}

export function elapsedSec(state, now) {
  return Math.max(0, (now - state.started_ms) / 1000);
}

export function remainingSec(state, now) {
  if (!state.deadline_ms) return null;
  return Math.max(0, (state.deadline_ms - now) / 1000);
}

/** Freeze in-time answers once the wall-clock deadline has passed. Returns true if it fired now. */
export function checkDeadline(state, now) {
  if (state.phase !== 'running' || !state.deadline_ms || now < state.deadline_ms) return false;
  const answered = [];
  const blank = [];
  for (const q of questionRange(state.from, state.to)) {
    const a = state.answers[q];
    if (a && a.in_time) answered.push(q);
    else blank.push(q);
  }
  state.snapshot = { deadline_ms: state.deadline_ms, detected_ms: now, answered, blank };
  state.phase = 'deadline';
  return true;
}

/** One-tap switch into extension mode after the deadline. */
export function enterOvertime(state, now) {
  checkDeadline(state, now);
  if (state.phase !== 'deadline') return false;
  state.phase = 'overtime';
  state.last_mark_ms = now;
  state.hidden_since_mark = false;
  return true;
}

/** Record that the page went hidden since the last mark (for `interrupted`). */
export function noteHidden(state) {
  state.hidden_since_mark = true;
}

/** Can question q be (re)marked right now? */
export function isEditable(state, q) {
  if (q < state.from || q > state.to) return false;
  if (state.phase === 'running') return true;
  if (state.phase === 'overtime') return !(state.answers[q] && state.answers[q].in_time);
  return false;
}

/**
 * Mark (or clear, by tapping the same choice again) an answer.
 * @returns {'marked'|'cleared'|'locked'|'deadline'}
 */
export function markAnswer(state, q, choice, now) {
  if (checkDeadline(state, now) || state.phase === 'deadline') return 'deadline';
  if (!CHOICES.includes(choice)) throw new Error('choice must be A-D');
  if (!isEditable(state, q)) return 'locked';
  const prev = state.answers[q];
  if (prev && prev.choice === choice) {
    delete state.answers[q];
    return 'cleared';
  }
  state.answers[q] = {
    choice,
    in_time: state.phase === 'running',
    answered_ms: now,
    elapsed_sec: round1(elapsedSec(state, now)),
    duration_sec: round1(Math.max(0, (now - state.last_mark_ms) / 1000)),
    interrupted: !!state.hidden_since_mark,
  };
  state.last_mark_ms = now;
  state.hidden_since_mark = false;
  return 'marked';
}

export function toggleUnsure(state, q) {
  if (state.phase === 'finished' || q < state.from || q > state.to) return false;
  if (state.unsure[q]) delete state.unsure[q];
  else state.unsure[q] = true;
  return !!state.unsure[q];
}

/** Tap a checkpoint: records elapsed / remaining (re-tap overwrites). */
export function recordCheckpoint(state, id, now) {
  const def = state.checkpoint_defs.find((c) => c.id === id);
  if (!def) throw new Error(`unknown checkpoint ${id}`);
  const elapsed = elapsedSec(state, now);
  const cp = {
    id: def.id,
    label: def.label,
    target_sec: def.target_sec,
    elapsed_sec: round1(elapsed),
    remaining_sec: state.time_limit_sec ? round1(Math.max(0, state.time_limit_sec - elapsed)) : null,
    recorded_at: toLocalIso(now),
  };
  state.checkpoints = state.checkpoints.filter((c) => c.id !== id).concat(cp);
  state.checkpoints.sort(
    (a, b) => state.checkpoint_defs.findIndex((d) => d.id === a.id) - state.checkpoint_defs.findIndex((d) => d.id === b.id),
  );
  return cp;
}

export function finishMarksheet(state, now) {
  if (state.phase === 'finished') return;
  checkDeadline(state, now);
  state.phase = 'finished';
  state.finished_ms = now;
}

/**
 * Build the immutable schema-v1 result. `key` is a `keys/<test_id>.json`
 * object or null (no key -> correctness fields are null).
 */
export function buildMarksheetResult(state, key = null) {
  const keyAnswers = key && key.answers ? key.answers : null;
  const items = [];
  let answeredInTime = 0;
  let answeredOvertime = 0;
  let correctInTime = 0;
  let correctOvertime = 0;
  let unsureCount = 0;
  for (const q of questionRange(state.from, state.to)) {
    const a = state.answers[q] || null;
    const correct = keyAnswers ? keyAnswers[String(q)] ?? null : null;
    const isCorrect = correct == null ? null : !!a && a.choice === correct;
    const unsure = !!state.unsure[q];
    if (unsure) unsureCount++;
    if (a && a.in_time) {
      answeredInTime++;
      if (isCorrect) correctInTime++;
    } else if (a) {
      answeredOvertime++;
      if (isCorrect) correctOvertime++;
    }
    items.push({
      q_num: q,
      part: partOf(q),
      user_choice: a ? a.choice : null,
      correct_choice: correct,
      is_correct: isCorrect,
      unsure,
      in_time: !!(a && a.in_time),
      overtime_answer: !!(a && !a.in_time),
      elapsed_at_answer_sec: a ? a.elapsed_sec : null,
      duration_sec: a ? a.duration_sec : null,
      interrupted: a ? a.interrupted : false,
      answered_at: a ? toLocalIso(a.answered_ms) : null,
    });
  }
  const total = items.length;
  return {
    schema_version: 1,
    session_id: state.session_id,
    mode: 'marksheet',
    preset: state.preset,
    test_id: state.test_id,
    label: state.label,
    started_at: toLocalIso(state.started_ms),
    deadline_at: state.deadline_ms ? toLocalIso(state.deadline_ms) : null,
    finished_at: toLocalIso(state.finished_ms ?? state.last_mark_ms),
    time_limit_sec: state.time_limit_sec || null,
    checkpoints: state.checkpoints.map((c) => ({ ...c })),
    summary: {
      total_questions: total,
      answered_in_time: answeredInTime,
      blank_at_deadline: total - answeredInTime,
      answered_overtime: answeredOvertime,
      correct_in_time: keyAnswers ? correctInTime : null,
      correct_with_overtime: keyAnswers ? correctInTime + correctOvertime : null,
      unsure_count: unsureCount,
    },
    items,
  };
}
