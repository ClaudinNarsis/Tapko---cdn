import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// #129 (cuberto.com): the DOM capture showed a grey gradient where an autoplay
// background <video> was playing. The clone's <video> reloads from scratch in
// the renderer (or not at all), so the current frame must be baked in as a poster.

const rect = (left, top, width, height) => ({ left, top, width, height, right: left + width, bottom: top + height, x: left, y: top });

function fakeVideo(el, { readyState = 4, videoWidth = 1920, videoHeight = 1080, box = rect(0, 0, 1440, 810) } = {}) {
  Object.defineProperty(el, 'readyState', { value: readyState, configurable: true });
  Object.defineProperty(el, 'videoWidth', { value: videoWidth, configurable: true });
  Object.defineProperty(el, 'videoHeight', { value: videoHeight, configurable: true });
  el.getBoundingClientRect = () => box;
}

describe('DOM snapshot: playing <video> frames', () => {
  let drawn;
  beforeEach(() => {
    vi.resetModules();
    document.body.innerHTML = '';
    drawn = [];
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(function () {
      return { drawImage: (src, x, y, w, h) => drawn.push({ src, w, h }) };
    });
    vi.spyOn(HTMLCanvasElement.prototype, 'toDataURL').mockReturnValue('data:image/jpeg;base64,FRAME');
  });
  afterEach(() => vi.restoreAllMocks());

  it('bakes the current frame of an on-screen video in as its poster and stops it reloading', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.body.innerHTML = '<div class="hero"><video id="v" class="bg" autoplay muted loop src="https://cdn.example/hero.mp4"><source src="https://cdn.example/hero.webm"></video></div>';
    fakeVideo(document.getElementById('v'));
    const { clone } = _snapshotDOMSync();
    const v = clone.querySelector('video#v');
    expect(v).not.toBeNull();
    expect(v.className).toBe('bg');
    expect(v.getAttribute('poster')).toBe('data:image/jpeg;base64,FRAME');
    expect(v.hasAttribute('src')).toBe(false);
    expect(v.hasAttribute('autoplay')).toBe(false);
    expect(v.querySelector('source')).toBeNull();
    expect(v.getAttribute('preload')).toBe('none');
    // Drawn no larger than the CSS box at the page DPR (1 in jsdom).
    expect(drawn[0]).toMatchObject({ w: 1440, h: 810 });
  });

  it('leaves a video without a decoded frame (or off screen) untouched', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.body.innerHTML = '<video id="a" src="a.mp4" poster="a.jpg"></video><video id="b" src="b.mp4"></video>';
    fakeVideo(document.getElementById('a'), { readyState: 1 });
    fakeVideo(document.getElementById('b'), { box: rect(0, 5000, 1440, 810) });
    const { clone } = _snapshotDOMSync();
    expect(clone.querySelector('#a').getAttribute('poster')).toBe('a.jpg');
    expect(clone.querySelector('#a').getAttribute('src')).toBe('a.mp4');
    expect(clone.querySelector('#b').hasAttribute('poster')).toBe(false);
    expect(drawn).toHaveLength(0);
  });

  it('keeps the original video when the frame cannot be read (cross-origin taint)', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    HTMLCanvasElement.prototype.toDataURL.mockImplementation(() => { throw new DOMException('tainted', 'SecurityError'); });
    document.body.innerHTML = '<video id="v" autoplay src="https://other.example/v.mp4" poster="p.jpg"></video>';
    fakeVideo(document.getElementById('v'));
    const { clone } = _snapshotDOMSync();
    const v = clone.querySelector('#v');
    expect(v.getAttribute('poster')).toBe('p.jpg');
    expect(v.getAttribute('src')).toBe('https://other.example/v.mp4');
  });

  it('pairs videos by index even when a masked element holding a video is removed', async () => {
    const { _snapshotDOMSync } = await import('../src/utils/screenshot.js');
    document.body.innerHTML = '<div class="mk-mask"><video id="a"></video></div><video id="b"></video>';
    fakeVideo(document.getElementById('a'), { readyState: 0 });
    fakeVideo(document.getElementById('b'));
    const { clone } = _snapshotDOMSync();
    expect(clone.querySelector('#a')).toBeNull();
    expect(clone.querySelector('#b').getAttribute('poster')).toBe('data:image/jpeg;base64,FRAME');
  });
});
