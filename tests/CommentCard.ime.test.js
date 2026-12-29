// Regression for #153: Enter/Esc during IME composition sent or closed the comment.
import { describe, it, expect, vi, afterEach } from 'vitest';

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
  const card = new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, document.body, null, {});
  card.submit = vi.fn();
  card.requestEscape = vi.fn();
  return card;
}
const press = (card, key, init = {}) => card.card.querySelector(`.${P}comment-textarea`)
  .dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init }));

describe('CommentCard IME composition', () => {
  afterEach(() => { document.body.innerHTML = ''; });

  it('ignores Enter and Esc while composing', () => {
    const card = makeCard();
    press(card, 'Enter', { isComposing: true });
    press(card, 'Escape', { isComposing: true });
    press(card, 'Enter', { keyCode: 229 }); // Safari
    expect(card.submit).not.toHaveBeenCalled();
    expect(card.requestEscape).not.toHaveBeenCalled();
  });

  it('still submits and closes on plain Enter and Esc', () => {
    const card = makeCard();
    press(card, 'Enter');
    press(card, 'Escape');
    expect(card.submit).toHaveBeenCalledTimes(1);
    expect(card.requestEscape).toHaveBeenCalledTimes(1);
  });

  it('leaves the priority dropdown alone while composing', () => {
    const card = makeCard();
    card._priorityDropdownOpen = true;
    card._acceptPriorityDropdownHighlight = vi.fn(() => true);
    card._closePriorityDropdown = vi.fn();
    for (const key of ['Enter', 'Tab', 'Escape']) press(card, key, { isComposing: true });
    expect(card._acceptPriorityDropdownHighlight).not.toHaveBeenCalled();
    expect(card._closePriorityDropdown).not.toHaveBeenCalled();
    press(card, 'Enter');
    expect(card._acceptPriorityDropdownHighlight).toHaveBeenCalledTimes(1);
  });
});
