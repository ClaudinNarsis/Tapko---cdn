import { describe, it, expect, beforeEach, vi } from 'vitest';
import {
  PositionManager, snapCorner, clampBox, boxToPos, posToBox, parseStoredPosition, arrowMove,
} from '../src/managers/PositionManager.js';

describe('PositionManager pure math', () => {
  it('snaps to the quadrant holding the centre', () => {
    expect(snapCorner(10, 10, 1000, 800)).toBe('top-left');
    expect(snapCorner(900, 10, 1000, 800)).toBe('top-right');
    expect(snapCorner(10, 700, 1000, 800)).toBe('bottom-left');
    expect(snapCorner(900, 700, 1000, 800)).toBe('bottom-right');
  });
  it('clamps fully on-screen', () => {
    expect(clampBox(-50, -50, 1000, 800)).toEqual({ left: 8, top: 8 });
    expect(clampBox(5000, 5000, 1000, 800)).toEqual({ left: 948, top: 748 });
    expect(clampBox(5000, 5000, 20, 20)).toEqual({ left: 8, top: 8 }); // tiny viewport
  });
  it('box <-> pos round-trips for every corner', () => {
    for (const [l, t] of [[10, 10], [900, 10], [10, 700], [900, 700]]) {
      const pos = boxToPos(l, t, 1000, 800);
      expect(posToBox(pos, 1000, 800)).toEqual({ left: l, top: t });
    }
  });
  it('parseStoredPosition rejects corrupt / wrong-typed / unknown-corner data', () => {
    const ok = { corner: 'top-left', offsetX: 1, offsetY: 2 };
    expect(parseStoredPosition(JSON.stringify(ok))).toEqual(ok);
    expect(parseStoredPosition('{nope')).toBeNull();
    expect(parseStoredPosition(null)).toBeNull();
    expect(parseStoredPosition(JSON.stringify({ ...ok, offsetX: '1' }))).toBeNull();
    expect(parseStoredPosition('{"corner":"top-left","offsetX":null,"offsetY":2}')).toBeNull();
    expect(parseStoredPosition(JSON.stringify({ ...ok, corner: 'middle' }))).toBeNull();
  });
  it('arrow step is 8px, 32px with shift, null for other keys', () => {
    expect(arrowMove('ArrowRight', false, 0, 0)).toEqual({ left: 8, top: 0 });
    expect(arrowMove('ArrowUp', true, 0, 100)).toEqual({ left: 0, top: 68 });
    expect(arrowMove('a', false, 0, 0)).toBeNull();
  });
});

// jsdom has no layout: fake the button rect from its inline left/top, and the viewport.
function setup({ vw = 1000, vh = 800 } = {}) {
  Object.defineProperty(document.documentElement, 'clientWidth', { value: vw, configurable: true });
  Object.defineProperty(document.documentElement, 'clientHeight', { value: vh, configurable: true });
  const host = document.createElement('div');
  const root = document.createElement('div');
  document.body.append(host, root);
  const button = document.createElement('button');
  root.append(button);
  button.getBoundingClientRect = () => {
    const l = parseFloat(button.style.left);
    const r = parseFloat(button.style.right);
    const t = parseFloat(button.style.top);
    const b = parseFloat(button.style.bottom);
    const left = Number.isNaN(l) ? vw - (Number.isNaN(r) ? 24 : r) - 44 : l;
    const top = Number.isNaN(t) ? vh - (Number.isNaN(b) ? 24 : b) - 44 : t;
    return { left, top, right: left + 44, bottom: top + 44 };
  };
  const track = vi.fn();
  const mk = () => new PositionManager({ button, host, shadowRoot: root, projectId: 'p1', defaultCorner: 'bottom-right', track });
  return { button, host, root, track, mk };
}
const ptr = (el, type, x, y) =>
  el.dispatchEvent(Object.assign(new Event(type, { bubbles: true }), { clientX: x, clientY: y, isPrimary: true, button: 0, pointerId: 1 }));
const stored = () => JSON.parse(localStorage.getItem('tapko_widget_position_p1'));

beforeEach(() => {
  localStorage.clear();
  document.body.innerHTML = '';
  vi.stubGlobal('requestAnimationFrame', (f) => { f(); return 1; });
});

describe('PositionManager drag', () => {
  it('under 5px is a click, not a drag', () => {
    const { button, mk } = setup();
    const pm = mk();
    ptr(button, 'pointerdown', 100, 100);
    ptr(button, 'pointermove', 103, 102);
    ptr(button, 'pointerup', 103, 102);
    expect(pm.wasDrag()).toBe(false);
    expect(localStorage.getItem('tapko_widget_position_p1')).toBeNull();
  });

  it('drag snaps to nearest corner, persists, mirrors corner on host, fires analytics once', () => {
    const { button, host, track, mk } = setup();
    const pm = mk();
    ptr(button, 'pointerdown', 930, 730); // button sits at 932,732
    ptr(button, 'pointermove', 40, 40);
    ptr(button, 'pointerup', 40, 40);
    expect(pm.wasDrag()).toBe(true);
    expect(pm.wasDrag()).toBe(false); // consumed
    expect(stored().corner).toBe('top-left');
    expect(host.getAttribute('data-position')).toBe('top-left');
    expect(button.style.left).not.toBe('');
    expect(track).toHaveBeenCalledWith('position_drag_override_created');
    ptr(button, 'pointerdown', 40, 40);
    ptr(button, 'pointermove', 400, 40);
    ptr(button, 'pointerup', 400, 40);
    expect(track.mock.calls.filter(([n]) => n === 'position_drag_override_created')).toHaveLength(1);
  });

  it('Escape mid-drag restores the default', () => {
    const { button, mk } = setup();
    mk();
    ptr(button, 'pointerdown', 930, 730);
    ptr(button, 'pointermove', 100, 100);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    ptr(button, 'pointerup', 100, 100);
    expect(localStorage.getItem('tapko_widget_position_p1')).toBeNull();
    expect(button.style.left).toBe('');
  });

  it('P1 gate: drag far off-screen is clamped on screen', () => {
    const { button, mk } = setup();
    mk();
    ptr(button, 'pointerdown', 930, 730);
    ptr(button, 'pointermove', -5000, 9000);
    ptr(button, 'pointerup', -5000, 9000);
    const p = stored();
    expect(p.offsetX).toBeGreaterThanOrEqual(8);
    expect(p.offsetY).toBeGreaterThanOrEqual(8);
  });

  it('P1 gate: reload into a narrower viewport re-clamps and persists the fix', () => {
    localStorage.setItem('tapko_widget_position_p1', JSON.stringify({ corner: 'top-left', offsetX: 900, offsetY: 700 }));
    const { button, mk } = setup({ vw: 375, vh: 600 });
    mk();
    expect(stored()).toEqual({ corner: 'bottom-right', offsetX: 8, offsetY: 8 });
    expect(parseFloat(button.style.right)).toBe(8);
  });

  it('corrupt storage falls back to the dashboard default', () => {
    localStorage.setItem('tapko_widget_position_p1', '{bad');
    const { host, mk } = setup();
    mk();
    expect(host.getAttribute('data-position')).toBe('bottom-right');
  });

  it('blocked storage: drag still works, analytics event fires', () => {
    const { button, track, mk } = setup();
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('denied'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('denied'); });
    const pm = mk();
    ptr(button, 'pointerdown', 930, 730);
    ptr(button, 'pointermove', 40, 40);
    ptr(button, 'pointerup', 40, 40);
    expect(pm.pos.corner).toBe('top-left');
    expect(track).toHaveBeenCalledWith('position_storage_unavailable');
    vi.restoreAllMocks();
  });

  it('reset clears override, restores default corner, fires analytics', () => {
    localStorage.setItem('tapko_widget_position_p1', JSON.stringify({ corner: 'top-left', offsetX: 30, offsetY: 30 }));
    const { host, button, track, mk } = setup();
    const pm = mk();
    expect(host.getAttribute('data-position')).toBe('top-left');
    pm.reset();
    expect(localStorage.getItem('tapko_widget_position_p1')).toBeNull();
    expect(host.getAttribute('data-position')).toBe('bottom-right');
    expect(button.style.left).toBe('');
    expect(track).toHaveBeenCalledWith('position_reset_to_default');
  });
});

describe('PositionManager keyboard move mode', () => {
  const key = (el, k, shiftKey = false) => el.dispatchEvent(new KeyboardEvent('keydown', { key: k, shiftKey, bubbles: true, cancelable: true }));

  it('arrows do nothing until move mode; then move, Enter(click) commits', () => {
    const { mk, root } = setup();
    const pm = mk();
    const mv = root.querySelector('.dtc-move-btn');
    key(mv, 'ArrowLeft');
    expect(pm.pending).toBeNull();
    mv.click();
    expect(mv.getAttribute('aria-pressed')).toBe('true');
    key(mv, 'ArrowLeft');
    key(mv, 'ArrowLeft', true);
    expect(pm.pending.left).toBe(932 - 8 - 32);
    mv.click(); // Enter/Space on a button == click
    expect(mv.getAttribute('aria-pressed')).toBe('false');
    expect(stored().offsetX).toBe(24 + 40);
    expect(root.querySelector('.dtc-move-live').textContent).toMatch(/moved to bottom right/);
  });

  it('Escape and blur cancel without saving', () => {
    const { mk, root } = setup();
    mk();
    const mv = root.querySelector('.dtc-move-btn');
    mv.click();
    key(mv, 'ArrowUp');
    key(mv, 'Escape');
    expect(localStorage.getItem('tapko_widget_position_p1')).toBeNull();
    mv.click();
    key(mv, 'ArrowUp');
    mv.dispatchEvent(new Event('blur'));
    expect(localStorage.getItem('tapko_widget_position_p1')).toBeNull();
  });
});
