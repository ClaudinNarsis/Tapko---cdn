import { describe, it, expect, vi, afterEach } from 'vitest';
import { _inlineCSSUrls, _resolveCSSImports, _loadedFontUrls, _dedupeStyleDataURIs } from '../src/utils/screenshot.js';

// #127 (lusion.co): DOM captures lost the site's webfont. The renderer opens
// the snapshot at http://tapko-render.invalid with <base href> = the page URL,
// so (a) a font url() that was relative to its external stylesheet now
// resolves against the page URL (404), and (b) a font served without CORS
// headers for that origin is blocked. Fonts the page actually loaded are
// inlined from the visitor's browser (same origin, warm cache); the rest get
// absolute URLs.

const blob = (bytes, type = 'application/octet-stream') => new Blob([new Uint8Array(bytes)], { type });
const okFetch = (map) => vi.fn(async (url) => {
  if (!(url in map)) return { ok: false };
  const v = map[url];
  return typeof v === 'string' ? { ok: true, text: async () => v } : { ok: true, blob: async () => v };
});

afterEach(() => { vi.restoreAllMocks(); delete global.fetch; });

describe('_inlineCSSUrls fonts', () => {
  const sheet = 'https://site.test/_next/static/css/app.css';

  it('inlines a font the page loaded, resolving it against the stylesheet URL, as a font/* data URI', async () => {
    global.fetch = okFetch({ 'https://site.test/_next/static/media/brand.woff2': blob(100) });
    const fonts = { loaded: new Set(['https://site.test/_next/static/media/brand.woff2']), bytesLeft: 1e6 };
    const out = await _inlineCSSUrls('@font-face{font-family:B;src:url(../media/brand.woff2) format("woff2")}', sheet, fonts);
    expect(out).toMatch(/src:url\("data:font\/woff2;base64,[A-Za-z0-9+/=]+"\) format/);
    expect(fonts.bytesLeft).toBe(1e6 - 100);
  });

  it('gives fonts the page did not load (other unicode-range subsets) an absolute URL instead of inlining them', async () => {
    global.fetch = vi.fn();
    const fonts = { loaded: new Set(), bytesLeft: 1e6 };
    const out = await _inlineCSSUrls('@font-face{src:url("../media/greek.woff2")}', sheet, fonts);
    expect(out).toContain('url("https://site.test/_next/static/media/greek.woff2")');
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('stops inlining fonts once the font byte budget is spent', async () => {
    global.fetch = okFetch({ 'https://site.test/a.woff2': blob(300) });
    const fonts = { loaded: new Set(['https://site.test/a.woff2']), bytesLeft: 100 };
    const out = await _inlineCSSUrls('@font-face{src:url(/a.woff2)}', sheet, fonts);
    expect(out).toContain('url("https://site.test/a.woff2")');
  });

  it('without a font context (style attributes) fonts and failed images still become absolute', async () => {
    global.fetch = okFetch({});
    const out = await _inlineCSSUrls('a{background:url(img/x.png)}@font-face{src:url(f.woff)}', sheet);
    expect(out).toContain('url("https://site.test/_next/static/css/img/x.png")');
    expect(out).toContain('url("https://site.test/_next/static/css/f.woff")');
  });
});

describe('_resolveCSSImports', () => {
  it('resolves url()s inside an imported sheet against that sheet, not the importer', async () => {
    global.fetch = okFetch({ 'https://cdn.test/fonts/face.css': '@font-face{src:url(files/a.woff2)}' });
    const out = await _resolveCSSImports('@import url("https://cdn.test/fonts/face.css");', 'https://site.test/app.css');
    expect(out).toContain('url("https://cdn.test/fonts/files/a.woff2")');
  });
});

describe('_loadedFontUrls', () => {
  it('lists the font files the page fetched, from resource timing', () => {
    vi.spyOn(performance, 'getEntriesByType').mockReturnValue([
      { name: 'https://site.test/a.woff2', initiatorType: 'css' },
      { name: 'https://site.test/b.woff?v=2', initiatorType: 'css' },
      { name: 'https://site.test/x.png', initiatorType: 'css' },
      { name: 'https://fonts.gstatic.com/s/inter/v1/abc', initiatorType: 'css' }
    ]);
    const set = _loadedFontUrls();
    expect([...set]).toEqual(['https://site.test/a.woff2', 'https://site.test/b.woff?v=2', 'https://fonts.gstatic.com/s/inter/v1/abc']);
  });
});

describe('_dedupeStyleDataURIs', () => {
  it('never turns a font data URI into var(): @font-face src does not take custom properties', () => {
    const font = 'data:font/woff2;base64,' + 'A'.repeat(30000);
    const html = document.createElement('html');
    html.innerHTML = `<head><style>@font-face{font-family:A;src:url("${font}")}</style><style>@font-face{font-family:B;src:url("${font}")}</style></head><body></body>`;
    _dedupeStyleDataURIs(html);
    expect(html.innerHTML).not.toContain('var(--tapko-d');
  });
});

describe('_inlineFontFaces (<style> blocks)', () => {
  it('inlines only the @font-face fonts and leaves other rules alone', async () => {
    const { _inlineFontFaces } = await import('../src/utils/screenshot.js');
    global.fetch = okFetch({ 'https://site.test/_next/static/media/x.woff2': blob(10) });
    const fonts = { loaded: new Set(['https://site.test/_next/static/media/x.woff2']), bytesLeft: 1e6 };
    const css = "@font-face{font-family:'__X';src:url(/_next/static/media/x.woff2) format('woff2')}.hero{background:url(/bg.jpg)}";
    const out = await _inlineFontFaces(css, 'https://site.test/work', fonts);
    expect(out).toContain('url("data:font/woff2;base64,');
    expect(out).toContain('.hero{background:url(/bg.jpg)}');
  });
});
