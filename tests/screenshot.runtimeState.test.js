import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// Runtime-only page state the fresh render loses (hellomonday.com, #151, #152).

describe('DOM snapshot keeps runtime-only state', () => {
  beforeEach(() => {
    vi.resetModules();
    document.head.innerHTML = '';
    document.body.innerHTML = '';
    document.documentElement.removeAttribute('style');
    document.body.removeAttribute('style');
  });
  afterEach(() => vi.restoreAllMocks());

  it('copies rules added with insertRule into the clone (empty <style> text, CSS-in-JS)', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    const style = document.createElement('style');
    document.head.appendChild(style);
    style.sheet.insertRule('.hdr.is-hidden { transform: translateY(-100%); }');
    expect(style.textContent).toBe('');
    const { clone } = _snapshotDOMSync();
    expect(clone.querySelector('head style').textContent).toContain('.hdr.is-hidden');
  });

  it('leaves a normal <style> text untouched', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.head.innerHTML = '<style>/* keep */ .a > b { color: red }</style>';
    const { clone } = _snapshotDOMSync();
    expect(clone.querySelector('head style').textContent).toContain('/* keep */ .a > b');
  });

  it('bakes the computed transform, opacity and visibility of a fixed element', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.body.innerHTML = '<nav class="MainMenu">logo</nav><div class="static">x</div>';
    const nav = document.querySelector('nav');
    const real = window.getComputedStyle;
    vi.spyOn(window, 'getComputedStyle').mockImplementation((el, pseudo) => {
      const cs = real(el, pseudo);
      if (el !== nav) return cs;
      const values = { position: 'fixed', transform: 'matrix(1, 0, 0, 1, 0, -120)', opacity: '1', visibility: 'visible', translate: '' };
      return new Proxy(cs, {
        get(t, k) {
          if (k === 'getPropertyValue') return p => (p in values ? values[p] : t.getPropertyValue(p));
          if (k in values) return values[k];
          const v = t[k];
          return typeof v === 'function' ? v.bind(t) : v;
        }
      });
    });
    const { clone } = _snapshotDOMSync();
    const cloneNav = clone.querySelector('nav');
    expect(cloneNav.style.getPropertyValue('transform')).toBe('matrix(1, 0, 0, 1, 0, -120)');
    expect(cloneNav.style.getPropertyValue('transition')).toBe('none');
    expect(cloneNav.hasAttribute('data-tapko-fixed')).toBe(false);
    expect(nav.hasAttribute('data-tapko-fixed')).toBe(false); // live DOM cleaned
    expect(clone.querySelector('.static').getAttribute('style')).toBeNull();
  });

  it('bakes a non-transparent html/body background colour, skips transparent ones', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.body.style.backgroundColor = 'rgb(239, 238, 253)';
    const { clone } = _snapshotDOMSync();
    expect(clone.querySelector('body').style.getPropertyValue('background-color')).toBe('rgb(239, 238, 253)');
    expect(clone.style.getPropertyValue('background-color')).toBe('');
  });
});
