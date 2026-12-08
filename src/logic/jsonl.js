// JSONL parsing for `bank/part5.jsonl` (Schema v1).
//
// - Blank / whitespace-only lines are skipped.
// - Malformed lines are collected into `errors` instead of aborting the whole bank.
// - Duplicate `source_id`: the LATER line wins (so appending a corrected line
//   to the file is a valid way to fix a question). The merged item keeps the
//   position of its first appearance so set ordering stays stable.

const CHOICE_KEYS = ['A', 'B', 'C', 'D'];

/**
 * Generic JSONL parse.
 * @param {string} text
 * @param {{key?: string, validate?: (obj: any) => string|null}} [opts]
 * @returns {{items: object[], errors: {line: number, message: string}[], duplicates: string[]}}
 */
export function parseJsonl(text, opts = {}) {
  const key = opts.key ?? 'source_id';
  const validate = opts.validate ?? null;
  const map = new Map();
  const errors = [];
  const duplicates = [];
  const src = String(text ?? '').replace(/^﻿/, '');
  const lines = src.split(/\r?\n/);
  lines.forEach((raw, idx) => {
    const lineNo = idx + 1;
    const line = raw.trim();
    if (!line) return;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch (e) {
      errors.push({ line: lineNo, message: `JSON parse error: ${e.message}` });
      return;
    }
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      errors.push({ line: lineNo, message: 'Line is not a JSON object' });
      return;
    }
    const id = obj[key];
    if (typeof id !== 'string' || !id.trim()) {
      errors.push({ line: lineNo, message: `Missing "${key}"` });
      return;
    }
    if (validate) {
      const msg = validate(obj);
      if (msg) {
        errors.push({ line: lineNo, message: `${id}: ${msg}` });
        return;
      }
    }
    if (map.has(id)) duplicates.push(id);
    map.set(id, obj); // Map.set on an existing key keeps the original position.
  });
  return { items: [...map.values()], errors, duplicates };
}

/** Validation for a Part 5 bank question. Returns an error string or null. */
export function validatePart5(obj) {
  if (typeof obj.question !== 'string' || !obj.question.trim()) return 'missing question';
  const c = obj.choices;
  if (!c || typeof c !== 'object') return 'missing choices';
  for (const k of CHOICE_KEYS) {
    if (typeof c[k] !== 'string') return `missing choice ${k}`;
  }
  if (!CHOICE_KEYS.includes(obj.correct_choice)) return 'correct_choice must be A-D';
  return null;
}

/** Parse the Part 5 bank with schema validation. */
export function parsePart5Bank(text) {
  return parseJsonl(text, { key: 'source_id', validate: validatePart5 });
}
