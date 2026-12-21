// Regression for #137: Esc or a tap elsewhere silently threw away a half-written comment.
import { describe, it, expect, vi, afterEach, beforeEach } from 'vitest';

vi.mock('../src/utils/screenshot.js', () => ({
  captureScreenshot: vi.fn(),
  dataURLToBlob: vi.fn(),
  generateThumbnail: vi.fn(),
}));

const { CommentCard } = await import('../src/components/CommentCard.js');
const { CONFIG } = await import('../src/config.js');
const P = CONFIG.CLASS_PREFIX;

function makeCard() {
  const target = document.createElement('div');
  document.body.appendChild(target);
  return new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, document.body, null, {});
}
const type = (card, v) => { card.card.querySelector(`.${P}comment-textarea`).value = v; };
const hint = (card) => card.card.querySelector(`.${P}comment-micro-label`).textContent;
const escKey = (card) => card.card.querySelector(`.${P}comment-textarea`)
  .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));

describe('CommentCard draft guard', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.useRealTimers(); document.body.innerHTML = ''; });

  it('hasDraft is false for empty or whitespace-only text', () => {
    const card = makeCard();
    expect(card.hasDraft()).toBe(false);
    type(card, '   \n ');
    expect(card.hasDraft()).toBe(false);
  });

  it('hasDraft is true for text, annotations or a recording', () => {
    const a = makeCard(); type(a, 'hello'); expect(a.hasDraft()).toBe(true);
    const b = makeCard(); b.annotationData = { paths: [[1]] }; expect(b.hasDraft()).toBe(true);
    const c = makeCard(); c.recording = { blob: new Blob(['x']), duration: 1000 }; expect(c.hasDraft()).toBe(true);
    const d = makeCard(); d.annotationData = { paths: [], hasAnnotations: false }; expect(d.hasDraft()).toBe(false);
  });

  it('an empty card closes on the first Esc', () => {
    const card = makeCard();
    const close = vi.spyOn(card, 'close');
    escKey(card);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('a draft shows a hint on the first Esc and discards on the second', () => {
    const card = makeCard(); type(card, 'half written');
    const close = vi.spyOn(card, 'close');
    escKey(card);
    expect(close).not.toHaveBeenCalled();
    expect(hint(card)).toContain('Esc again to discard');
    escKey(card);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it('the hint expires after 2s and the next Esc re-arms instead of discarding', () => {
    const card = makeCard(); type(card, 'half written');
    const close = vi.spyOn(card, 'close');
    const original = hint(card);
    escKey(card);
    vi.advanceTimersByTime(2100);
    expect(hint(card)).toBe(original);
    escKey(card);
    expect(close).not.toHaveBeenCalled();
    expect(hint(card)).toContain('Esc again');
  });

  it('nudge keeps the draft and refocuses the textarea', () => {
    const card = makeCard(); type(card, 'keep me');
    card.card.animate = vi.fn();
    const focus = vi.spyOn(card.card.querySelector(`.${P}comment-textarea`), 'focus');
    card.nudge();
    expect(card.card.animate).toHaveBeenCalled();
    expect(focus).toHaveBeenCalled();
    expect(card.hasDraft()).toBe(true);
  });

  it('nudge works without the Web Animations API', () => {
    const card = makeCard(); type(card, 'x');
    expect(() => card.nudge()).not.toThrow();
  });
});
