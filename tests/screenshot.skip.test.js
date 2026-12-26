import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

// #162: the "Capturing Screenshot…" overlay used to block the page for up to
// ~17 s with no way out, and a capture that gave up was never mentioned.

describe('ScreenshotPermissionOverlay — skip link and notice (#162)', () => {
  let root;

  beforeEach(() => {
    vi.resetModules();
    vi.useFakeTimers();
    document.body.innerHTML = '';
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it('announces the wait to screen readers', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip: () => {} });
    const loader = root.querySelector('.screenshot-permission-loader');
    expect(loader.getAttribute('role')).toBe('status');
    expect(loader.getAttribute('aria-live')).toBe('polite');
    o.hide();
  });

  it('shows the skip link only after the delay, with the given label', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip: () => {}, skipLabel: 'Send without screenshot' });
    const btn = root.querySelector('.screenshot-capturing-skip');
    expect(btn.hidden).toBe(true);
    vi.advanceTimersByTime(ScreenshotPermissionOverlay.SKIP_DELAY_MS);
    expect(btn.hidden).toBe(false);
    expect(btn.textContent).toBe('Send without screenshot');
    o.hide();
  });

  it('offers no skip link when no onSkip is given', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing();
    vi.advanceTimersByTime(ScreenshotPermissionOverlay.SKIP_DELAY_MS * 2);
    expect(root.querySelector('.screenshot-capturing-skip').hidden).toBe(true);
    o.hide();
  });

  it('runs onSkip once from the link', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const onSkip = vi.fn();
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip });
    vi.advanceTimersByTime(ScreenshotPermissionOverlay.SKIP_DELAY_MS);
    const btn = root.querySelector('.screenshot-capturing-skip');
    btn.click();
    btn.click();
    expect(onSkip).toHaveBeenCalledTimes(1);
    o.hide();
  });

  it('lets Esc skip once the link is offered, and stops it reaching other handlers', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const onSkip = vi.fn();
    const other = vi.fn();
    document.addEventListener('keydown', other);
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip });

    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onSkip).not.toHaveBeenCalled();

    vi.advanceTimersByTime(ScreenshotPermissionOverlay.SKIP_DELAY_MS);
    document.body.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(onSkip).toHaveBeenCalledTimes(1);
    expect(other).not.toHaveBeenCalled();
    o.hide();
    document.removeEventListener('keydown', other);
  });

  it('removes its Esc handler when hidden', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const onSkip = vi.fn();
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip });
    vi.advanceTimersByTime(ScreenshotPermissionOverlay.SKIP_DELAY_MS);
    o.hide();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    expect(onSkip).not.toHaveBeenCalled();
  });

  it('shows a non-blocking notice that removes itself', async () => {
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    const o = new ScreenshotPermissionOverlay(root);
    o.showCapturing({ onSkip: () => {} });
    o.showNotice('Sending without a screenshot.');
    const overlay = root.querySelector('.screenshot-permission-overlay');
    expect(overlay.classList.contains('screenshot-permission-overlay--notice')).toBe(true);
    expect(overlay.textContent).toContain('Sending without a screenshot.');
    vi.advanceTimersByTime(ScreenshotPermissionOverlay.NOTICE_MS);
    expect(root.querySelector('.screenshot-permission-overlay')).toBeNull();
  });
});

describe('captureScreenshot — skip and no-screenshot notice (#162)', () => {
  let root;

  beforeEach(() => {
    vi.resetModules();
    vi.stubEnv('RENDERER_URL', 'https://renderer.example.com');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    document.body.innerHTML = '<p>page</p>';
    root = document.createElement('div');
    document.body.appendChild(root);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  });

  it('resolves null as soon as the user skips, without the renderer answering', async () => {
    // A renderer that never answers unless the request is aborted.
    vi.stubGlobal('fetch', vi.fn((url, opts) => new Promise((_, reject) => {
      opts?.signal?.addEventListener('abort', () => reject(opts.signal.reason));
    })));
    const { ScreenshotPermissionOverlay } = await import('../src/components/ScreenshotPermissionOverlay.js');
    ScreenshotPermissionOverlay.SKIP_DELAY_MS = 0;
    const { captureScreenshot } = await import('../src/utils/screenshot.js');

    const pending = captureScreenshot({ shadowRoot: root, noScreenshotNotice: 'Sending without a screenshot.' });
    await new Promise(r => setTimeout(r, 10));
    root.querySelector('.screenshot-capturing-skip').click();

    await expect(pending).resolves.toBeNull();
    // A skip the user chose gets no "no screenshot" notice: the overlay is gone.
    expect(root.querySelector('.screenshot-permission-overlay')).toBeNull();
  });

  it('shows the notice when the capture gives up on its own', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(
      Object.assign(new Error('slow'), { name: 'TimeoutError' })
    )));
    const { captureScreenshot } = await import('../src/utils/screenshot.js');

    const result = await captureScreenshot({ shadowRoot: root, noScreenshotNotice: 'Sending without a screenshot.' });

    expect(result).toBeNull();
    const overlay = root.querySelector('.screenshot-permission-overlay');
    expect(overlay.classList.contains('screenshot-permission-overlay--notice')).toBe(true);
    expect(overlay.textContent).toContain('Sending without a screenshot.');
  });

  it('shows no notice when the caller did not ask for one', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.reject(
      Object.assign(new Error('slow'), { name: 'TimeoutError' })
    )));
    const { captureScreenshot } = await import('../src/utils/screenshot.js');

    await captureScreenshot({ shadowRoot: root });

    expect(root.querySelector('.screenshot-permission-overlay')).toBeNull();
  });
});
