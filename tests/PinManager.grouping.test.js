import { describe, it, expect, vi, afterEach } from 'vitest';
import PinManager from '../src/managers/PinManager.js';

afterEach(() => { document.body.innerHTML = ''; });

function make(points, options) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const pm = new PinManager(host, { userId: 'u1' }, options);
  pm.pinStorage = { savePin: vi.fn(), deletePin: vi.fn() };
  pm.isPinsVisible = true;
  points.forEach(([x, y, extra], i) => pm.renderPin({
    id: `p${i}`,
    position: { documentX: x, documentY: y },
    comment: { text: `comment ${i}\nsecond line`, createdAt: '2026-12-01' },
    status: 'pending',
    ...extra
  }));
  return { pm, host };
}

const el = (pm, id) => pm.getPins().get(id).element;
const shown = (pm) => [...pm.getPins().values()]
  .filter(p => p.element.style.display !== 'none').map(p => p.element.textContent);
const list = (host) => host.querySelector('.dtc-pin-group-list');
const visibleRows = (host) => [...list(host).querySelectorAll('li')].filter(li => !li.hidden);
const key = (target, k) => target.dispatchEvent(new KeyboardEvent('keydown', { key: k, bubbles: true }));

describe('PinManager grouping', () => {
  it('groups overlapping pins into a count and leaves the rest alone', () => {
    const { pm } = make([[100, 100], [110, 100], [300, 300]]);
    expect(shown(pm)).toEqual(['2', '']);
    expect(el(pm, 'p0').getAttribute('aria-label')).toBe('2 comments');
    expect(el(pm, 'p2').hasAttribute('tabindex')).toBe(false);
  });

  it('does not chain a row of close pins into one group', () => {
    const { pm } = make([[100, 100], [115, 100], [130, 100], [145, 100]]);
    expect(shown(pm)).toEqual(['2', '2']);
  });

  it('keeps members hidden through hide/show', () => {
    const { pm } = make([[100, 100], [100, 100]]);
    pm.hide();
    expect(shown(pm)).toEqual([]);
    pm.show();
    expect(shown(pm)).toEqual(['2']);
  });

  it('restores the single pin when one of two is removed', async () => {
    const { pm } = make([[100, 100], [100, 100]]);
    await pm.removePin('p0');
    expect(shown(pm)).toEqual(['']);
    expect(el(pm, 'p1').classList.contains('dtc-pin-group')).toBe(false);
    expect(el(pm, 'p1').hasAttribute('role')).toBe(false);
  });

  it('regroups when the anchor resizes, keeping the same marker node', () => {
    let width = 1000;
    const anchorEl = { getBoundingClientRect: () => ({ left: 0, top: 0, width, height: width }) };
    const { pm } = make([], { anchorEl, anchorBasis: 1000 });
    [['a', 0.1], ['b', 0.2]].forEach(([id, xPct]) => pm.renderPin({
      id, position: { xPct, yPx: 50, basis: 1000 }, comment: { text: id, createdAt: '2026-12-01' }
    }));
    expect(shown(pm)).toEqual(['', '']);
    width = 100;
    pm.updateAllPinPositions();
    expect(shown(pm)).toEqual(['2']);
    const marker = el(pm, 'a');
    pm.updateAllPinPositions();
    expect(el(pm, 'a')).toBe(marker);
    width = 1000;
    pm.updateAllPinPositions();
    expect(shown(pm)).toEqual(['', '']);
  });

  it('shows a Not sent member on the marker and clears it after retry', () => {
    const { pm } = make([[100, 100], [100, 100]]);
    pm.setPinNotSent('p1', true);
    expect(el(pm, 'p0').classList.contains('dtc-not-sent')).toBe(true);
    pm.setPinNotSent('p1', false);
    expect(el(pm, 'p0').classList.contains('dtc-not-sent')).toBe(false);
  });

  it('lists first lines, filters by status and escapes comment text', () => {
    const { pm, host } = make([
      [100, 100],
      [100, 100, { status: 'in_progress', comment: { text: '<img src=x>', createdAt: '2026-12-01' } }],
      [100, 100, { notSent: true }]
    ]);
    el(pm, 'p0').click();
    expect(visibleRows(host)).toHaveLength(3);
    expect(list(host).textContent).toContain('comment 0');
    expect(list(host).textContent).not.toContain('second line');
    expect(list(host).querySelector('img')).toBeNull();

    const filter = list(host).querySelector('select');
    expect([...filter.options].map(o => o.text)).toEqual(['All statuses', 'Pending', 'In Progress', 'Not sent']);
    filter.value = 'in_progress';
    filter.dispatchEvent(new Event('change'));
    expect(visibleRows(host)).toHaveLength(1);
    filter.value = '';
    filter.dispatchEvent(new Event('change'));
    expect(visibleRows(host)).toHaveLength(3);
  });

  it('opens from the keyboard and Escape returns focus without reaching the page', () => {
    const { pm, host } = make([[100, 100], [100, 100]]);
    const onDocument = vi.fn();
    document.addEventListener('keydown', onDocument);

    el(pm, 'p0').focus();
    key(el(pm, 'p0'), 'Enter');
    expect(document.activeElement).toBe(list(host).querySelector('li button'));
    onDocument.mockClear();
    key(document.activeElement, 'Escape');
    expect(list(host)).toBeNull();
    expect(document.activeElement).toBe(el(pm, 'p0'));
    expect(onDocument).not.toHaveBeenCalled();
    document.removeEventListener('keydown', onDocument);
  });

  it('picking a row opens that comment with focus on close', () => {
    const { pm, host } = make([[100, 100], [100, 100]]);
    el(pm, 'p0').click();
    list(host).querySelectorAll('li button')[1].click();
    expect(list(host)).toBeNull();
    const card = host.querySelector('.dtc-pin-detail');
    expect(card.textContent).toContain('comment 1');
    expect(document.activeElement).toBe(card.querySelector('.dtc-pin-detail-close'));
  });

  it('closes the list when its group changes or pins are hidden', async () => {
    const { pm, host } = make([[100, 100], [100, 100]]);
    el(pm, 'p0').click();
    pm.updateAllPinPositions();
    expect(list(host)).not.toBeNull();
    await pm.removePin('p1');
    expect(list(host)).toBeNull();

    pm.renderPin({ id: 'p9', position: { documentX: 100, documentY: 100 }, comment: { text: 'x', createdAt: '2026-12-01' } });
    el(pm, 'p0').click();
    pm.hide();
    expect(list(host)).toBeNull();
  });

  it('closes the list when a member becomes Not sent', () => {
    const { pm, host } = make([[100, 100], [100, 100]]);
    el(pm, 'p0').click();
    pm.setPinNotSent('p1', true);
    expect(list(host)).toBeNull();
  });

  it('closing with × returns focus to the marker', () => {
    const { pm, host } = make([[100, 100], [100, 100]]);
    el(pm, 'p0').click();
    list(host).querySelectorAll('li button')[1].click();
    host.querySelector('.dtc-pin-detail-close').click();
    expect(document.activeElement).toBe(el(pm, 'p0'));
  });
});
