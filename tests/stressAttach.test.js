// Regression for #130: S-rapid scored 0/5 / NO UPLOAD although uploads landed,
// and S-rendererdown reported the harness's 70 s wait cap as a capture time.
import { describe, it, expect } from 'vitest';
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { submitPairing, attachRapid, describeWait } = require('./stress/attach.js');

const payload = (i, file) => ({ description: `harness comment ${i} at scrollY 900`, assets: { screenshot: { key: `screenshots/${file}` } } });

describe('submitPairing', () => {
  it('reads the comment index and screenshot file name from a submit payload', () => {
    expect(submitPairing(payload(3, '17-ab.jpg'))).toEqual({ i: 3, fileName: '17-ab.jpg' });
  });
  it('returns null without a screenshot or without a harness comment', () => {
    expect(submitPairing({ description: 'harness comment 1' })).toBeNull();
    expect(submitPairing({ description: 'hi', assets: { screenshot: { key: 'screenshots/x.jpg' } } })).toBeNull();
    expect(submitPairing(null)).toBeNull();
  });
});

describe('attachRapid', () => {
  it('pairs uploads to comments from submit payloads even when uploads finish out of order', () => {
    const results = [0, 1, 2].map(i => ({ i, upload: null, renders: [] }));
    const uploads = [{ name: 'b.jpg', file: 'upload-1-b.jpg' }, { name: 'a.jpg', file: 'upload-2-a.jpg' }, { name: 'c.jpg', file: 'upload-3-c.jpg' }];
    const pairings = [submitPairing(payload(1, 'b.jpg')), submitPairing(payload(0, 'a.jpg')), submitPairing(payload(2, 'c.jpg'))];
    attachRapid(results, uploads, pairings);
    expect(results.map(r => r.upload)).toEqual(['upload-2-a.jpg', 'upload-1-b.jpg', 'upload-3-c.jpg']);
    expect(results.every(r => r.pairedBy === 'submit')).toBe(true);
  });

  it('falls back to arrival order when no submit payload names the upload', () => {
    const results = [{ i: 0, upload: null }, { i: 1, error: 'no card' }, { i: 2, upload: null }, { i: 3, upload: null }];
    attachRapid(results, [{ name: 'a.jpg', file: 'u1.jpg' }, { name: 'b.jpg', file: 'u2.jpg' }]);
    expect(results[0]).toMatchObject({ upload: 'u1.jpg', pairedBy: 'order' });
    expect(results[1].upload).toBeUndefined();
    expect(results[2]).toMatchObject({ upload: 'u2.jpg', pairedBy: 'order' });
    expect(results[3]).toMatchObject({ upload: null, pairedBy: 'order' });
  });

  it('does not hand an upload already paired by submit to another comment', () => {
    const results = [{ i: 0, upload: null }, { i: 1, upload: null }];
    attachRapid(results, [{ name: 'a.jpg', file: 'u1.jpg' }, { name: 'b.jpg', file: 'u2.jpg' }], [submitPairing(payload(1, 'a.jpg'))]);
    expect(results[1]).toMatchObject({ upload: 'u1.jpg', pairedBy: 'submit' });
    expect(results[0]).toMatchObject({ upload: 'u2.jpg', pairedBy: 'order' });
  });
});

describe('describeWait', () => {
  it('reports the cap instead of a time when no upload arrived', () => {
    expect(describeWait(70400, false, 70000)).toEqual({ ms: null, note: 'waited-for-upload cap' });
  });
  it('keeps the real time when the upload arrived or the wait was short', () => {
    expect(describeWait(70400, true, 70000)).toEqual({ ms: 70400 });
    expect(describeWait(3000, false, 70000)).toEqual({ ms: 3000 });
  });
});
