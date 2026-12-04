import { describe, it, expect, beforeEach } from 'vitest';

// #122: one transient 422 (flat-colour frame) must not pin the page to DOM fallback; two do.
describe('markUrlCaptureFailed — 422 strikes', () => {
  let mod;
  beforeEach(async () => {
    const { vi } = await import('vitest');
    vi.resetModules();
    mod = await import('../src/utils/screenshot.js');
  });

  const err422 = Object.assign(new Error('x'), { status: 422 });

  it('first 422 stays retryable, second goes sticky', () => {
    mod.markUrlCaptureFailed(err422);
    expect(mod._urlCaptureFailed.size).toBe(0);
    mod.markUrlCaptureFailed(err422);
    expect(mod._urlCaptureFailed.size).toBe(1);
  });

  it('other failures stay immediately sticky; aborts never', () => {
    mod.markUrlCaptureFailed(Object.assign(new Error('x'), { name: 'AbortError' }));
    expect(mod._urlCaptureFailed.size).toBe(0);
    mod.markUrlCaptureFailed(new Error('boom'));
    expect(mod._urlCaptureFailed.size).toBe(1);
  });
});
