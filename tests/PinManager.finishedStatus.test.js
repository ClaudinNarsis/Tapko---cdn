import { describe, it, expect, vi } from 'vitest';
import PinManager from '../src/managers/PinManager.js';

function makeFeedback(id, status) {
  return {
    feedbackId: id,
    status,
    feedbackTitle: `comment ${id}`,
    context: { pageUrl: 'https://example.com/page', coordinates: { x: 10, y: 20 } }
  };
}

async function initWith(feedbacks) {
  const pm = new PinManager(document.createElement('div'), {
    getFeedbacks: vi.fn().mockResolvedValue({ data: { feedbacks } })
  });
  pm.pinStorage = { savePin: vi.fn().mockResolvedValue() };
  pm.buildPosition = () => ({ x: 1, y: 1 });
  pm.renderPin = vi.fn();
  await pm.init('proj', 'https://example.com/page');
  return pm;
}

describe('PinManager.init — finished feedback is not drawn', () => {
  it('skips resolved and closed, keeps every other status', async () => {
    const pm = await initWith([
      makeFeedback('a', 'resolved'),
      makeFeedback('b', 'closed'),
      makeFeedback('c', 'open'),
      makeFeedback('d', 'pending'),
      makeFeedback('e', 'in_progress'),
      makeFeedback('f', undefined)
    ]);
    const rendered = pm.renderPin.mock.calls.map(([p]) => p.id);
    expect(rendered).toEqual(['c', 'd', 'e', 'f']);
    expect(pm.pinStorage.savePin).toHaveBeenCalledTimes(4);
  });

  it('draws nothing when every comment is finished', async () => {
    const pm = await initWith([makeFeedback('a', 'resolved'), makeFeedback('b', 'closed')]);
    expect(pm.renderPin).not.toHaveBeenCalled();
  });
});
