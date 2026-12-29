import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/db/IndexedDBWrapper.js', () => ({
  default: class MockIndexedDBWrapper {
    static isSupported() { return true; }
    constructor() { this.items = new Map(); }
    async init() {}
    async count() { return this.items.size; }
    async getAll(q) {
      const all = Array.from(this.items.values());
      return q?.index === 'status' ? all.filter(i => i.status === q.value) : all;
    }
    async put(item) { this.items.set(item.id, structuredClone(item)); }
    async get(id) { const i = this.items.get(id); return i ? structuredClone(i) : i; }
    async delete(id) { this.items.delete(id); }
  }
}));

const renderURLImage = vi.fn();
const compositeWidgetOverlay = vi.fn(async d => d + '#overlay');
vi.mock('../src/utils/screenshot.js', () => ({
  renderURLImage: (...a) => renderURLImage(...a),
  compositeWidgetOverlay: (...a) => compositeWidgetOverlay(...a),
  dataURLToBlob: () => new Blob([new Uint8Array([9, 9])], { type: 'image/jpeg' })
}));

if (!Blob.prototype.arrayBuffer) {
  Blob.prototype.arrayBuffer = function () {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(r.result);
      r.onerror = () => reject(r.error);
      r.readAsArrayBuffer(this);
    });
  };
}

const { default: FeedbackQueueManager } = await import('../src/managers/FeedbackQueueManager.js');

function makeApi({ onPut } = {}) {
  let n = 0;
  return {
    getPresignedUrl: vi.fn(async ({ folderName }) => {
      n += 1;
      return { data: { uploadUrl: `https://s3/${folderName}/${n}`, url: `u${n}`, key: `${folderName}/k${n}`, bucket: 'b' } };
    }),
    uploadToS3: vi.fn(async (url) => { await onPut?.(url); return true; }),
    submitFeedback: vi.fn(async () => ({ data: { feedbackId: 'f1' } }))
  };
}

const feedback = (extra = {}) => ({
  title: 't', description: 'd',
  screenshot: new Blob([new Uint8Array([1])], { type: 'image/jpeg' }),
  logs: new Blob(['l'], { type: 'text/plain' }),
  networkLogs: new Blob(['[]'], { type: 'text/plain' }),
  context: {}, idempotencyKey: 'k', projectId: 'p', userId: 'u',
  ...extra
});

describe('queue — retry back-off', () => {
  it('does not resend an item before its back-off has elapsed (regression)', async () => {
    const api = makeApi();
    api.submitFeedback.mockRejectedValueOnce(new Error('502'));
    const m = new FeedbackQueueManager(api, { autoCleanup: false, baseRetryDelay: 5000 });
    await m.init();
    await m.enqueue(feedback());
    const t = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0);
    await m.processQueue();           // attempt 1 fails
    expect(api.submitFeedback).toHaveBeenCalledTimes(1);
    await m.processQueue();           // immediately again: still backing off
    expect(api.submitFeedback).toHaveBeenCalledTimes(1);
    expect((await m.db.getAll({ index: 'status', value: 'pending' }))[0].nextAttemptAt).toBeGreaterThan(Date.now());
    t.mockRestore();
  });

  it('resends once the back-off has elapsed', async () => {
    const api = makeApi();
    api.submitFeedback.mockRejectedValueOnce(new Error('502'));
    const m = new FeedbackQueueManager(api, { autoCleanup: false, baseRetryDelay: 5000 });
    await m.init();
    await m.enqueue(feedback());
    const t = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0);
    await m.processQueue();
    const [item] = await m.db.getAll({ index: 'status', value: 'pending' });
    item.nextAttemptAt = Date.now() - 1;
    await m.db.put(item);
    await m.processQueue();
    expect(api.submitFeedback).toHaveBeenCalledTimes(2);
    t.mockRestore();
  });

  it('Retry Now clears the back-off', async () => {
    const api = makeApi();
    const m = new FeedbackQueueManager(api, { autoCleanup: false, maxRetries: 1 });
    await m.init();
    await m.enqueue(feedback());
    const t = vi.spyOn(globalThis, 'setTimeout').mockImplementation(() => 0);
    api.submitFeedback.mockRejectedValueOnce(new Error('502'));
    await m.processQueue();           // maxRetries 1 -> failed
    const [failed] = await m.db.getAll({ index: 'status', value: 'failed' });
    failed.nextAttemptAt = Date.now() + 60000;
    await m.db.put(failed);
    await m.retryFailed();
    const [again] = await m.db.getAll({ index: 'status', value: 'pending' });
    expect(again.nextAttemptAt).toBeNull();
    t.mockRestore();
  });
});
