/**
 * PositionManager — visitor drag / keyboard override of the entry button's
 * corner (widget position v2). Design: TapKo/docs/designs/widget-position-and-drag.md
 *
 * The visitor's spot is stored as { corner, offsetX, offsetY } (px from the
 * snapped corner) under tapko_widget_position_{projectId}. Corner is mirrored
 * onto the shadow host's data-position so the other corner-anchored elements
 * (view-all, warnings, prompt) follow the corner.
 * ponytail: only the entry button follows the exact offset; the rest sit at
 * the snapped corner's default 24px inset. Add shared --tapko-anchor vars if
 * the group should track the exact drop point.
 */

import { resolveWidgetPosition } from '../utils/dom.js';

const SIZE = 44; // entry button px (widget.css)
const MARGIN = 8;
const DRAG_THRESHOLD = 5;
const STEP = 8;
const STEP_BIG = 32;

// ---- pure helpers (unit-tested) -------------------------------------------

const isNum = (n) => typeof n === 'number' && Number.isFinite(n);

/** Corner = viewport quadrant holding the box centre. */
export function snapCorner(left, top, vw, vh, size = SIZE) {
  const v = top + size / 2 < vh / 2 ? 'top' : 'bottom';
  const h = left + size / 2 < vw / 2 ? 'left' : 'right';
  return `${v}-${h}`;
}

/** Keep the box fully inside the viewport (MARGIN px of air). */
export function clampBox(left, top, vw, vh, size = SIZE) {
  const c = (n, max) => Math.min(Math.max(n, MARGIN), Math.max(MARGIN, max - size - MARGIN));
  return { left: c(left, vw), top: c(top, vh) };
}

export function boxToPos(left, top, vw, vh, size = SIZE) {
  const corner = snapCorner(left, top, vw, vh, size);
  return {
    corner,
    offsetX: corner.endsWith('left') ? left : vw - left - size,
    offsetY: corner.startsWith('top') ? top : vh - top - size,
  };
}

export function posToBox({ corner, offsetX, offsetY }, vw, vh, size = SIZE) {
  return {
    left: corner.endsWith('left') ? offsetX : vw - offsetX - size,
    top: corner.startsWith('top') ? offsetY : vh - offsetY - size,
  };
}

/** Stored JSON -> valid pos or null (corrupt / wrong types / unknown corner). */
export function parseStoredPosition(raw) {
  try {
    const p = JSON.parse(raw);
    if (!p || resolveWidgetPosition(p.corner) !== p.corner) return null;
    if (!isNum(p.offsetX) || !isNum(p.offsetY)) return null;
    return { corner: p.corner, offsetX: p.offsetX, offsetY: p.offsetY };
  } catch {
    return null;
  }
}

const ARROWS = { ArrowLeft: [-1, 0], ArrowRight: [1, 0], ArrowUp: [0, -1], ArrowDown: [0, 1] };

/** Arrow key -> new (unclamped) box, or null for non-arrow keys. */
export function arrowMove(key, shift, left, top) {
  const d = ARROWS[key];
  if (!d) return null;
  const s = shift ? STEP_BIG : STEP;
  return { left: left + d[0] * s, top: top + d[1] * s };
}

// ---- manager ---------------------------------------------------------------

export class PositionManager {
  /**
   * @param {object} o
   * @param {HTMLElement} o.button entry button (already in shadowRoot)
   * @param {HTMLElement} o.host shadow host (gets data-position)
   * @param {ShadowRoot} o.shadowRoot
   * @param {string} o.projectId
   * @param {string} o.defaultCorner dashboard-configured corner
   * @param {Function} [o.track] (eventName) => void
   */
  constructor({ button, host, shadowRoot, projectId, defaultCorner, track = () => {} }) {
    Object.assign(this, { button, host, shadowRoot, defaultCorner, track });
    this.key = `tapko_widget_position_${projectId}`;
    this.pos = null; // committed override
    this.session = null; // in-memory fallback when storage is blocked
    this.dragging = false;
    this.moveMode = false;
    this.justDragged = false;
    this.pending = null; // box not yet written (rAF)
    this._on = [];
    this._build();
    this._load();
  }

  wasDrag() {
    const d = this.justDragged;
    this.justDragged = false;
    return d;
  }

  destroy() {
    this._on.forEach(([t, e, f, o]) => t.removeEventListener(e, f, o));
    clearTimeout(this._rt);
    this.controls?.remove();
    this.live?.remove();
  }

  _listen(t, e, f, o) {
    t.addEventListener(e, f, o);
    this._on.push([t, e, f, o]);
  }

  _vp() {
    return { vw: document.documentElement.clientWidth, vh: document.documentElement.clientHeight };
  }

  _build() {
    const mk = (tag, cls, attrs) => {
      const el = document.createElement(tag);
      el.className = `dtc-${cls}`;
      Object.assign(el, attrs);
      return el;
    };
    this.controls = mk('div', 'move-controls');
    this.moveBtn = mk('button', 'move-btn', { type: 'button', textContent: '✥', title: 'Move widget' });
    this.moveBtn.setAttribute('aria-label', 'Move widget (then use arrow keys, Enter to place, Escape to cancel)');
    this.moveBtn.setAttribute('aria-pressed', 'false');
    this.resetBtn = mk('button', 'move-reset', { type: 'button', textContent: 'Move back' });
    this.resetBtn.hidden = true;
    this.live = mk('div', 'move-live');
    this.live.setAttribute('aria-live', 'polite');
    this.controls.append(this.moveBtn, this.resetBtn);
    this.shadowRoot.append(this.controls, this.live);

    const b = this.button;
    b.style.touchAction = 'none'; // no page scroll while dragging on touch
    this._listen(b, 'pointerdown', (e) => this._down(e));
    this._listen(b, 'pointermove', (e) => this._move(e));
    this._listen(b, 'pointerup', () => this._up());
    this._listen(b, 'pointercancel', () => this._up()); // pointer capture lost
    this._listen(window, 'blur', () => this._interrupt());
    this._listen(document, 'visibilitychange', () => this._interrupt());
    this._listen(window, 'keydown', (e) => e.key === 'Escape' && this.dragging && this._cancel());
    this._listen(window, 'resize', () => {
      clearTimeout(this._rt);
      this._rt = setTimeout(() => this._reclamp(), 150);
    });

    this._listen(this.moveBtn, 'click', () => (this.moveMode ? this._commit() : this._enterMove()));
    this._listen(this.moveBtn, 'keydown', (e) => this._key(e));
    this._listen(this.moveBtn, 'blur', () => this.moveMode && this._cancel()); // blur == Escape
    this._listen(this.resetBtn, 'click', () => this.reset());
  }

  // -- storage ---------------------------------------------------------------

  _load() {
    let raw = null;
    try {
      raw = localStorage.getItem(this.key);
    } catch {
      this.track('position_storage_unavailable');
    }
    const pos = parseStoredPosition(raw);
    if (!pos) return this._place();
    this.pos = pos;
    this._reclamp();
  }

  _save(pos) {
    this.pos = pos;
    try {
      localStorage.setItem(this.key, JSON.stringify(pos));
    } catch {
      this.track('position_storage_unavailable'); // session-only, reverts on reload
    }
  }

  // -- applying --------------------------------------------------------------

  _box() {
    const { vw, vh } = this._vp();
    return this.pos ? posToBox(this.pos, vw, vh) : this._rectBox();
  }

  _rectBox() {
    const r = this.button.getBoundingClientRect();
    return { left: r.left, top: r.top };
  }

  /** Write committed pos (or the dashboard default) to the DOM. */
  _place() {
    const s = this.button.style;
    this.host.setAttribute('data-position', this.pos ? this.pos.corner : this.defaultCorner);
    this.resetBtn.hidden = !this.pos;
    for (const p of ['left', 'right', 'top', 'bottom']) s[p] = '';
    if (this.pos) {
      const { corner, offsetX, offsetY } = this.pos;
      s[corner.endsWith('left') ? 'left' : 'right'] = `${offsetX}px`;
      s[corner.startsWith('top') ? 'top' : 'bottom'] = `${offsetY}px`;
    }
    this._placeControls();
  }

  /** Live box while dragging / in move mode (left/top space). */
  _show(box) {
    const { vw, vh } = this._vp();
    this.pending = clampBox(box.left, box.top, vw, vh);
    if (this._raf) return; // at most one DOM write per frame
    this._raf = requestAnimationFrame(() => {
      this._raf = 0;
      this._flush();
    });
  }

  _flush() {
    if (!this.pending) return;
    const s = this.button.style;
    s.transition = 'none';
    s.right = s.bottom = 'auto';
    s.left = `${this.pending.left}px`;
    s.top = `${this.pending.top}px`;
    this._placeControls();
  }

  _placeControls() {
    const r = this.button.getBoundingClientRect();
    const { vw, vh } = this._vp();
    const c = this.controls.style;
    const below = r.top + SIZE / 2 < vh / 2;
    c.top = `${below ? r.bottom + 4 : r.top - 28}px`;
    const leftSide = r.left + SIZE / 2 < vw / 2;
    c.left = leftSide ? `${r.left}px` : 'auto';
    c.right = leftSide ? 'auto' : `${vw - r.right}px`;
  }

  _commit() {
    this._raf && cancelAnimationFrame(this._raf);
    this._raf = 0;
    const b = this.pending || { left: this._rectBox().left, top: this._rectBox().top };
    const { vw, vh } = this._vp();
    const first = !this.pos;
    this._save(boxToPos(b.left, b.top, vw, vh));
    this.pending = null;
    this.button.style.transition = '';
    this.dragging = false;
    this._exitMove();
    this._place();
    if (first) this.track('position_drag_override_created');
    this.live.textContent = `Widget moved to ${this.pos.corner.replace('-', ' ')}`;
  }

  _cancel() {
    this._raf && cancelAnimationFrame(this._raf);
    this._raf = 0;
    this.pending = null;
    this.button.style.transition = '';
    this.dragging = false;
    this._exitMove();
    this._place();
  }

  _interrupt() {
    // alt-tab mid-drag settles where it is; mid-move blur cancels via moveBtn blur
    if (this.dragging) this._commit();
  }

  _reclamp() {
    if (!this.pos) return this._place();
    const { vw, vh } = this._vp();
    const box = posToBox(this.pos, vw, vh);
    const c = clampBox(box.left, box.top, vw, vh);
    if (c.left !== box.left || c.top !== box.top) this._save(boxToPos(c.left, c.top, vw, vh));
    this._place();
  }

  reset() {
    try {
      localStorage.removeItem(this.key);
    } catch {
      /* session-only already */
    }
    this.pos = null;
    this._place();
    this.live.textContent = 'Widget moved back';
    this.track('position_reset_to_default');
  }

  // -- pointer drag ----------------------------------------------------------

  _down(e) {
    if (!e.isPrimary || e.button > 0) return; // ignore secondary touches / right click
    this.start = { x: e.clientX, y: e.clientY, ...this._rectBox() };
    this.down = true;
    try {
      this.button.setPointerCapture(e.pointerId);
    } catch {
      /* jsdom / released pointer */
    }
  }

  _move(e) {
    if (!this.down || !e.isPrimary) return;
    const dx = e.clientX - this.start.x;
    const dy = e.clientY - this.start.y;
    if (!this.dragging) {
      if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return; // still a click
      this.dragging = true;
    }
    this._show({ left: this.start.left + dx, top: this.start.top + dy });
  }

  _up() {
    if (!this.down) return;
    this.down = false;
    if (this.dragging) {
      this.justDragged = true; // swallow the click that follows the drop
      this._commit();
    }
  }

  // -- keyboard move mode ----------------------------------------------------

  _enterMove() {
    this.moveMode = true;
    this.moveBtn.setAttribute('aria-pressed', 'true');
    this.moveBtn.classList.add('dtc-active');
    this.pending = this._rectBox();
    this.live.textContent = 'Move mode. Arrow keys move, Shift for bigger steps, Enter to place, Escape to cancel.';
  }

  _exitMove() {
    this.moveMode = false;
    this.moveBtn.setAttribute('aria-pressed', 'false');
    this.moveBtn.classList.remove('dtc-active');
  }

  _key(e) {
    if (!this.moveMode) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      return this._cancel();
    }
    const base = this.pending || this._rectBox();
    const next = arrowMove(e.key, e.shiftKey, base.left, base.top);
    if (next) {
      e.preventDefault();
      this._show(next);
    }
  }
}
