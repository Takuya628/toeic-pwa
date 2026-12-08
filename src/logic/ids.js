// Session id / timestamp helpers.

const pad = (n, w = 2) => String(Math.trunc(Math.abs(n))).padStart(w, '0');

/** Local ISO-8601 with numeric offset, e.g. 2026-12-08T17:15:00+09:00 */
export function toLocalIso(input = Date.now()) {
  const d = input instanceof Date ? input : new Date(input);
  const off = -d.getTimezoneOffset(); // minutes east of UTC
  const sign = off >= 0 ? '+' : '-';
  return (
    `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}` +
    `T${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}` +
    `${sign}${pad(off / 60)}:${pad(off % 60)}`
  );
}

/** 4 lowercase base36 chars. `rand` is injectable for tests. */
export function randomSuffix(rand = Math.random) {
  let s = '';
  for (let i = 0; i < 4; i++) s += Math.floor(rand() * 36).toString(36);
  return s;
}

/** Session id: YYYYMMDD-HHMMSS-xxxx (local time). */
export function makeSessionId(input = Date.now(), rand = Math.random) {
  const d = input instanceof Date ? input : new Date(input);
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}-${randomSuffix(rand)}`
  );
}

/** `results/<YYYY-MM-DD>-<session_id>.json` using the local date embedded in started_at. */
export function resultPath(result) {
  const date = String(result.started_at || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error('result.started_at must be ISO date-time');
  if (!/^[A-Za-z0-9_-]+$/.test(String(result.session_id || ''))) throw new Error('invalid session_id');
  return `results/${date}-${result.session_id}.json`;
}

export const round1 = (n) => Math.round(n * 10) / 10;
