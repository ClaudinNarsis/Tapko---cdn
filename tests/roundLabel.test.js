import { describe, it, expect } from 'vitest';
import { FeedbackModeOverlay } from '../src/components/FeedbackModeOverlay.js';

describe('feedback mode label', () => {
  const create = (getRound) => {
    const overlay = new FeedbackModeOverlay();
    overlay.create(() => {}, () => {}, document.body, { getRound });
    return overlay;
  };

  it('follows the live round, not the one at creation', () => {
    let round = 1;
    const overlay = create(() => round);
    round = 3;
    expect(overlay.label).toBe('Feedback mode ON · Round 3');
  });

  it('stays plain when the setting is off', () => {
    expect(create(() => null).label).toBe('Feedback mode ON');
  });
});
