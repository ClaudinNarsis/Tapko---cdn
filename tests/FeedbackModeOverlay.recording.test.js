import { describe, it, expect, afterEach } from 'vitest';
import { FeedbackModeOverlay } from '../src/components/FeedbackModeOverlay.js';
import { CONFIG } from '../src/config.js';

const cls = `${CONFIG.CLASS_PREFIX}recording-passthrough`;

describe('FeedbackModeOverlay during a screen recording', () => {
  let overlay;
  afterEach(() => { overlay?.destroy(); document.body.innerHTML = ''; });

  it('becomes click-through when a recording starts and solid again when it ends', () => {
    overlay = new FeedbackModeOverlay();
    overlay.create(() => {}, () => {}, document.body, { alwaysOn: true });
    expect(overlay.overlay.classList.contains(cls)).toBe(false);

    window.dispatchEvent(new CustomEvent(CONFIG.EVENTS.RECORDING_STARTED));
    expect(overlay.overlay.classList.contains(cls)).toBe(true);

    window.dispatchEvent(new CustomEvent(CONFIG.EVENTS.RECORDING_ENDED));
    expect(overlay.overlay.classList.contains(cls)).toBe(false);
  });

  it('stops listening once destroyed', () => {
    overlay = new FeedbackModeOverlay();
    overlay.create(() => {}, () => {}, document.body, { alwaysOn: true });
    const el = overlay.overlay;
    overlay.destroy();
    window.dispatchEvent(new CustomEvent(CONFIG.EVENTS.RECORDING_STARTED));
    expect(el.classList.contains(cls)).toBe(false);
  });
});
