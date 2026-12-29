// The guard stopped keydown at window capture, so the widget's own textarea
// never saw Enter or Esc. Uses the real guard, shadow root and CommentCard.
import { describe, it, expect, vi, afterEach } from 'vitest';

vi.mock('../src/utils/screenshot.js', () => ({
  captureScreenshot: vi.fn(),
  dataURLToBlob: vi.fn(),
  generateThumbnail: vi.fn(),
}));

const { CommentCard } = await import('../src/components/CommentCard.js');
const { installKeyboardShortcutGuard } = await import('../src/utils/keyboardShortcutGuard.js');
const { CONFIG } = await import('../src/config.js');
const P = CONFIG.CLASS_PREFIX;

describe('widget keys with the shortcut guard installed', () => {
  let teardown, host;

  function setup() {
    const el = document.body.appendChild(document.createElement('div'));
    const root = el.attachShadow({ mode: 'closed' });
    teardown = installKeyboardShortcutGuard(window, () => root);
    host = vi.fn(); // host shortcut, registered after the guard
    window.addEventListener('keydown', host, true);
    const target = root.appendChild(document.createElement('div'));
    const card = new CommentCard(target, { x: 10, y: 10 }, { userId: 'u1', projectId: 'p1' }, root, null, {});
    card.submit = vi.fn();
    const textarea = card.card.querySelector(`.${P}comment-textarea`);
    textarea.focus();
    const press = (key, init = {}) => {
      const e = new KeyboardEvent('keydown', { key, bubbles: true, composed: true, cancelable: true, ...init });
      textarea.dispatchEvent(e);
      return e;
    };
    return { card, textarea, press };
  }

  afterEach(() => {
    teardown();
    window.removeEventListener('keydown', host, true);
    document.body.innerHTML = '';
  });

  it('plain Enter submits once, without a newline or reaching the host', () => {
    const { card, press } = setup();
    expect(press('Enter').defaultPrevented).toBe(true);
    expect(card.submit).toHaveBeenCalledTimes(1);
    expect(host).not.toHaveBeenCalled();
  });

  it('Esc with a draft shows the discard hint', () => {
    const { card, textarea, press } = setup();
    textarea.value = 'half written';
    press('Escape');
    expect(card.card.querySelector(`.${P}comment-micro-label`).textContent).toContain('Esc again');
    expect(host).not.toHaveBeenCalled();
  });

  it('Enter while composing does not submit', () => {
    const { card, press } = setup();
    press('Enter', { isComposing: true });
    press('Enter', { keyCode: 229 });
    expect(card.submit).not.toHaveBeenCalled();
    expect(host).not.toHaveBeenCalled();
  });

  it('ordinary typing is left to the browser and hidden from the host', () => {
    const { press } = setup();
    expect(press('c').defaultPrevented).toBe(false);
    expect(host).not.toHaveBeenCalled();
  });
});
