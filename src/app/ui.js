// Small DOM helpers: element builder, in-app modal (no alert/confirm), toast.
// All repository text is inserted with textContent (never innerHTML).

export function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    if (k === 'class') el.className = v;
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
    else if (k === 'text') el.textContent = v;
    else if (v === true) el.setAttribute(k, '');
    else el.setAttribute(k, String(v));
  }
  appendAll(el, children);
  return el;
}

/** Like Element.append but skips null/false (native append would insert "null"). */
export function append(el, ...children) {
  appendAll(el, children);
  return el;
}

function appendAll(el, children) {
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : document.createTextNode(String(c)));
  }
}

export function clear(el) {
  while (el.firstChild) el.removeChild(el.firstChild);
  return el;
}

/**
 * In-app modal. Resolves with the `value` of the pressed action
 * (or `dismissValue` when the backdrop is tapped and `dismissValue` is set).
 */
const openModals = new Set();

/** Value that showModal() resolves with when closed by closeAllModals(). */
export const MODAL_CLOSED = Symbol('modal-closed');

/** Close every open modal (each resolves with MODAL_CLOSED). */
export function closeAllModals() {
  for (const close of [...openModals]) close(MODAL_CLOSED);
}

export function showModal({ title, body, actions, dismissValue }) {
  return new Promise((resolve) => {
    const root = document.getElementById('modal-root');
    let done = false;
    const close = (v) => {
      if (done) return;
      done = true;
      openModals.delete(close);
      backdrop.remove();
      document.removeEventListener('keydown', onKey);
      resolve(v);
    };
    openModals.add(close);
    const onKey = (e) => {
      if (e.key === 'Escape' && dismissValue !== undefined) close(dismissValue);
    };
    const panel = h(
      'div',
      { class: 'modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': title },
      h('h2', { class: 'modal-title', text: title }),
      body ? h('div', { class: 'modal-body' }, body) : null,
      h(
        'div',
        { class: 'modal-actions' },
        actions.map((a) =>
          h('button', { type: 'button', class: `btn ${a.kind || ''}`, onclick: () => close(a.value) }, a.label),
        ),
      ),
    );
    const backdrop = h('div', { class: 'modal-backdrop' }, panel);
    backdrop.addEventListener('click', (e) => {
      if (e.target === backdrop && dismissValue !== undefined) close(dismissValue);
    });
    document.addEventListener('keydown', onKey);
    root.append(backdrop);
    const first = panel.querySelector('.modal-actions .btn');
    if (first) first.focus({ preventScroll: true });
  });
}

let toastTimer = null;
export function toast(msg, ms = 2600) {
  const el = document.getElementById('toast');
  el.textContent = msg;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), ms);
}

export function mmss(sec) {
  const s = Math.max(0, Math.floor(sec));
  const m = Math.floor(s / 60);
  return `${String(m).padStart(2, '0')}:${String(s % 60).padStart(2, '0')}`;
}

export function fmtDateTime(ms) {
  if (!ms) return '-';
  const d = new Date(ms);
  return `${d.getMonth() + 1}/${d.getDate()} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
}

/** Screen Wake Lock that never throws (unsupported / denied / hidden page). */
export const wake = {
  lock: null,
  wanted: false,
  async acquire() {
    this.wanted = true;
    try {
      if (!('wakeLock' in navigator) || document.visibilityState !== 'visible' || this.lock) return !!this.lock;
      this.lock = await navigator.wakeLock.request('screen');
      this.lock.addEventListener?.('release', () => {
        this.lock = null;
      });
      return true;
    } catch {
      this.lock = null;
      return false;
    }
  },
  async release() {
    this.wanted = false;
    try {
      await this.lock?.release();
    } catch {
      /* ignore */
    }
    this.lock = null;
  },
  async reacquireIfWanted() {
    if (this.wanted && !this.lock) await this.acquire();
  },
};
