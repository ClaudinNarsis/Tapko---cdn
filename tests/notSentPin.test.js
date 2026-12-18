import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import PinManager from '../src/managers/PinManager.js';
import SyncStatusIndicator from '../src/components/SyncStatusIndicator.js';

function pinWith(extra = {}) {
  const pm = new PinManager(document.createElement('div'), { userId: 'u1' });
  pm.pinStorage = { savePin: vi.fn().mockResolvedValue() };
  pm._calculatePinPosition = () => ({ left: 5, top: 5 });
  pm.shadowRoot = document.body;
  const data = {
    id: 'q1', queueId: 'q1', isOwner: true,
    comment: { text: 'hello', createdAt: new Date().toISOString() },
    position: {}, ...extra
  };
  pm.renderPin(data);
  return { pm, data };
}

describe('PinManager "Not sent" pins', () => {
  it('marks and unmarks a pin', () => {
    const { pm } = pinWith();
    const el = pm.getPins().get('q1').element;
    expect(pm.setPinNotSent('q1', true)).toBe(true);
    expect(el.classList.contains('dtc-not-sent')).toBe(true);
    pm.setPinNotSent('q1', false);
    expect(el.classList.contains('dtc-not-sent')).toBe(false);
  });

  it('returns false for an unknown pin', () => {
    const { pm } = pinWith();
    expect(pm.setPinNotSent('nope', true)).toBe(false);
  });

  it('detail card shows Not sent + Retry, and hides Edit/Delete', () => {
    const { pm, data } = pinWith();
    pm.setPinNotSent('q1', true);
    const card = pm._createPinDetailCard(data);
    expect(card.textContent).toContain('Not sent');
    expect(card.querySelector('.dtc-pin-detail-retry')).not.toBeNull();
    expect(card.querySelector('.dtc-pin-detail-edit')).toBeNull();
  });

  it('Retry calls onRetry with the queue id and clears the mark', () => {
    const { pm, data } = pinWith();
    pm.onRetry = vi.fn();
    pm.setPinNotSent('q1', true);
    const card = pm._createPinDetailCard(data);
    document.body.appendChild(card);
    card.querySelector('.dtc-pin-detail-retry').click();
    expect(pm.onRetry).toHaveBeenCalledWith('q1');
    expect(data.notSent).toBe(false);
    expect(document.body.contains(card)).toBe(false);
  });

  it('a normal pin keeps Edit/Delete and has no Retry', () => {
    const { pm, data } = pinWith();
    const card = pm._createPinDetailCard(data);
    expect(card.querySelector('.dtc-pin-detail-edit')).not.toBeNull();
    expect(card.querySelector('.dtc-pin-detail-retry')).toBeNull();
  });
});

describe('SyncStatusIndicator stale timers', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function make() {
    const handlers = {};
    const qm = {
      on: (e, f) => { handlers[e] = f; },
      getQueueStats: vi.fn().mockResolvedValue({ failed: 1, pending: 0 }),
      isProcessingQueue: () => false
    };
    return { ind: new SyncStatusIndicator(qm), qm };
  }

  it('a failed banner is not hidden by the earlier queued banner timer', async () => {
    const { ind } = make();
    ind.showQueued(1);
    await ind.showFailed();
    vi.advanceTimersByTime(4000);
    expect(ind.currentState).toBe('failed');
    expect(ind.element.style.display).toBe('block');
    ind.destroy();
  });

  it('a failed banner survives an in-flight fade-out from hide()', async () => {
    const { ind } = make();
    ind.showResumed(1);
    vi.advanceTimersByTime(3000); // hide() starts its 300ms fade
    await ind.showFailed();
    vi.advanceTimersByTime(500);
    expect(ind.currentState).toBe('failed');
    expect(ind.element.style.display).toBe('block');
    ind.destroy();
  });

  it('banners still auto-hide on their own', () => {
    const { ind } = make();
    ind.showQueued(1);
    vi.advanceTimersByTime(3400);
    expect(ind.element.style.display).toBe('none');
    ind.destroy();
  });
});
