// UTF-8 safe Base64 helpers.
//
// `btoa()` / `atob()` only handle "binary strings" (one char = one byte), so
// feeding them Japanese text either throws (InvalidCharacterError) or silently
// produces mojibake. We always go through TextEncoder / TextDecoder bytes.
//
// GitHub Contents API returns `content` wrapped with "\n" every 60 chars, so the
// decoder strips all whitespace before decoding.

const CHUNK = 0x8000;

/** Encode bytes (Uint8Array) to standard Base64. */
export function bytesToBase64(bytes) {
  let bin = '';
  for (let i = 0; i < bytes.length; i += CHUNK) {
    bin += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(bin);
}

/** Decode standard (or URL-safe) Base64, tolerating whitespace/newlines, to bytes. */
export function base64ToBytes(b64) {
  let clean = String(b64 ?? '').replace(/\s+/g, '').replace(/-/g, '+').replace(/_/g, '/');
  const pad = clean.length % 4;
  if (pad === 2) clean += '==';
  else if (pad === 3) clean += '=';
  else if (pad === 1) throw new Error('Invalid base64 length');
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/** Encode a JS string as UTF-8 then Base64. */
export function utf8ToBase64(str) {
  return bytesToBase64(new TextEncoder().encode(String(str)));
}

/** Decode Base64 (GitHub-style, may contain newlines) into a UTF-8 JS string. BOM is stripped. */
export function base64ToUtf8(b64) {
  return new TextDecoder('utf-8').decode(base64ToBytes(b64));
}
