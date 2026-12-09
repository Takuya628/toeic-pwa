// Per-question timing that survives iPhone Safari's habits:
// - Timers (setInterval) are throttled/suspended in background, so we NEVER
//   accumulate ticks. Elapsed time is always a difference of timestamps.
// - When the page goes hidden (screen lock / app switch) we pause the active
//   segment and mark the question `interrupted`. Background time is excluded.
// - iOS sometimes freezes a page without firing visibilitychange. `heartbeat()`
//   (called from the UI refresh loop) treats an unexpectedly long gap between
//   beats as a freeze: the gap is excluded and the question is marked interrupted.
// - The same gap check also runs in stop(): a tap that thaws the page is often
//   handled BEFORE the next heartbeat, so the freeze must be detected there too.
//   This applies when the caller promises regular beats (`expectHeartbeat`).

export const DEFAULT_GAP_MS = 5000;

export class QuestionTimer {
  /**
   * @param {{now?: () => number, gapMs?: number, expectHeartbeat?: boolean}} [opts]
   *   expectHeartbeat: the caller calls heartbeat() more often than `gapMs`
   *   while running, so a longer silence at stop() is a freeze.
   */
  constructor(opts = {}) {
    this.now = opts.now ?? (() => performance.now());
    this.gapMs = opts.gapMs ?? DEFAULT_GAP_MS;
    this.expectHeartbeat = !!opts.expectHeartbeat;
    this.reset();
  }

  reset() {
    this.accumulated = 0;
    this.segStart = null;
    this.lastBeat = null;
    this.interrupted = false;
    this.running = false;
    this.paused = false;
  }

  /** Start timing a fresh question. */
  start() {
    this.reset();
    const t = this.now();
    this.segStart = t;
    this.lastBeat = t;
    this.running = true;
  }

  /** Page hidden / pagehide. */
  pause() {
    if (!this.running) return;
    const t = this.now();
    this.accumulated += Math.max(0, t - this.segStart);
    this.segStart = null;
    this.running = false;
    this.paused = true;
    this.interrupted = true;
  }

  /** Page visible again: resume measuring from the resume moment. */
  resume() {
    if (!this.paused) return; // idle, running or stopped
    this.paused = false;
    const t = this.now();
    this.segStart = t;
    this.lastBeat = t;
    this.running = true;
  }

  /** Detect silent freezes (no visibility event). Returns true if a gap was excluded. */
  heartbeat() {
    if (!this.running) return false;
    const t = this.now();
    const gap = t - this.lastBeat;
    let excluded = false;
    if (gap > this.gapMs) {
      // Count time up to the previous beat, drop the frozen gap.
      this.accumulated += Math.max(0, this.lastBeat - this.segStart);
      this.segStart = t;
      this.interrupted = true;
      excluded = true;
    }
    this.lastBeat = t;
    return excluded;
  }

  elapsedMs() {
    return this.accumulated + (this.running ? Math.max(0, this.now() - this.segStart) : 0);
  }

  /** Finish the question. */
  stop() {
    // Freeze -> thaw -> immediate tap: exclude the silent gap before measuring.
    if (this.expectHeartbeat) this.heartbeat();
    const ms = this.elapsedMs();
    const out = { durationSec: Math.round(ms / 100) / 10, interrupted: this.interrupted };
    this.running = false;
    this.paused = false;
    this.segStart = null;
    this.accumulated = ms;
    return out;
  }
}

/** Overtime only counts when the question was NOT interrupted. */
export function isOvertime(durationSec, interrupted, thresholdSec) {
  return !interrupted && durationSec > thresholdSec;
}

/**
 * Cumulative pace vs target. Negative = ahead of target.
 * The in-progress question only contributes once it is already over target,
 * so the number never "jumps" in your favour mid-question.
 */
export function paceDeltaSec({ answeredDurations = [], targetSecPerQ, currentElapsedSec = 0 }) {
  const used = answeredDurations.reduce((a, b) => a + b, 0);
  const budget = targetSecPerQ * answeredDurations.length;
  const live = Math.max(0, currentElapsedSec - targetSecPerQ);
  return used - budget + live;
}

/** "-14秒 順調" / "+22秒 遅れ" / "±0秒 ちょうど" */
export function formatPace(deltaSec) {
  const r = Math.round(deltaSec);
  if (r === 0) return '±0秒 ちょうど';
  if (r < 0) return `${r}秒 順調`;
  return `+${r}秒 遅れ`;
}
