import { describe, it, expect } from 'vitest';
import { getElementHierarchy } from '../src/utils/dom.js';

describe('getElementHierarchy (#133)', () => {
  it('stores SVG className as a plain string so it can be structured-cloned', () => {
    document.body.innerHTML =
      '<div class="logo"><svg class="eyes" viewBox="0 0 10 10"><circle class="pupil" r="2"/></svg></div>';
    const circle = document.querySelector('circle');
    const hierarchy = getElementHierarchy(circle);
    const svgEntry = hierarchy.find((h) => h.tagName === 'svg');
    const circleEntry = hierarchy.find((h) => h.tagName === 'circle');
    expect(svgEntry.className).toBe('eyes');
    expect(circleEntry.className).toBe('pupil');
    expect(() => structuredClone(hierarchy)).not.toThrow();
  });

  it('keeps HTML class strings and returns null when there is no class', () => {
    document.body.innerHTML = '<section class="a b"><p>hi</p></section>';
    const hierarchy = getElementHierarchy(document.querySelector('p'));
    expect(hierarchy.find((h) => h.tagName === 'section').className).toBe('a b');
    expect(hierarchy.find((h) => h.tagName === 'p').className).toBeNull();
  });
});
