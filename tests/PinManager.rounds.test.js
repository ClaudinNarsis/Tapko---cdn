import { describe, it, expect, vi } from 'vitest';
import PinManager from '../src/managers/PinManager.js';

const PAGE = 'https://example.com/page';
const make = (id, round) => ({ feedbackId: id, round, status: 'open', feedbackTitle: id, context: { pageUrl: PAGE } });

async function initWith(data) {
  const getFeedbacks = vi.fn().mockResolvedValue({ data });
  const pm = new PinManager(document.createElement('div'), { getFeedbacks });
  pm.pinStorage = { savePin: vi.fn().mockResolvedValue() };
  pm.buildPosition = () => ({ x: 1, y: 1 });
  pm.renderPin = vi.fn();
  await pm.init('proj', PAGE);
  const drawn = () => pm.renderPin.mock.calls.map(([p]) => p.id);
  return { pm, drawn, getFeedbacks };
}

const feedbacks = [make('legacy'), make('one', 1), make('two', 2), make('three', 3)];

describe('PinManager rounds', () => {
  it('draws only the current round and newer; no round means Round 1', async () => {
    const { pm, drawn } = await initWith({ currentRound: 2, feedbacks });
    expect(drawn()).toEqual(['two', 'three']);
    // Old rounds are not reported as "hidden for your device".
    expect(pm.hiddenFeedbackStats?.total ?? 0).toBe(0);
  });

  it('draws everything when the backend sends no currentRound', async () => {
    const { drawn } = await initWith({ feedbacks });
    expect(drawn()).toEqual(['legacy', 'one', 'two', 'three']);
  });

  it('applies the round again after a URL change', async () => {
    const { pm, drawn, getFeedbacks } = await initWith({ currentRound: 1, feedbacks: [make('one', 1)] });
    expect(drawn()).toEqual(['one']);
    getFeedbacks.mockResolvedValue({ data: { currentRound: 2, feedbacks: [make('one', 1)] } });
    pm.renderPin.mockClear();
    await pm.refreshForUrl(PAGE);
    expect(drawn()).toEqual([]);
  });
});
