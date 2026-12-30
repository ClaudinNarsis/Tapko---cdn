import { describe, it, expect, vi, afterEach } from 'vitest';
import PinManager from '../src/managers/PinManager.js';

afterEach(() => { document.body.innerHTML = ''; });

function make(pins) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const pm = new PinManager(host, { userId: 'u1' });
  pm.pinStorage = { savePin: vi.fn(), deletePin: vi.fn() };
  pm.isPinsVisible = true;
  pins.forEach(([x, replyCount], i) => pm.renderPin({
    id: `p${i}`, projectId: 'proj', replyCount,
    position: { documentX: x, documentY: 100 },
    comment: { text: 'hi', createdAt: '2026-12-01' }, status: 'pending'
  }));
  return { pm, el: (id) => pm.getPins().get(id).element };
}

describe('PinManager replies', () => {
  it('marks only the dots that have replies', () => {
    const { el } = make([[100, 2], [400, 0]]);
    expect(el('p0').dataset.replies).toBe('2');
    expect(el('p0').title).toBe('2 replies');
    expect(el('p1').dataset.replies).toBeUndefined();
  });

  it('adds up the replies behind a group marker', () => {
    const { el } = make([[100, 1], [102, 3]]);
    expect(el('p0').dataset.replies).toBe('4');
  });

  it('links the detail card to the board', () => {
    const { pm } = make([[100, 1]]);
    const link = pm._createPinDetailCard(pm.getPins().get('p0').data).querySelector('a');
    expect(link.href).toContain('/feedbacks/proj?item=p0');
    expect(link.textContent).toBe('1 reply · View');
  });
});
