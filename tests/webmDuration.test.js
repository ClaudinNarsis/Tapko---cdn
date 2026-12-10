import { describe, it, expect } from 'vitest';
import { withWebmDuration } from '../src/utils/webmDuration.js';

// Smallest webm-shaped file Chrome's MediaRecorder would write: EBML header,
// unknown-size Segment, Info (TimecodeScale + app names), then a fake Cluster.
const el = (idBytes, data) => [...idBytes, 0x80 | data.length, ...data]; // 1-byte size vint, data < 127 bytes
const ebmlHeader = el([0x1a, 0x45, 0xdf, 0xa3], el([0x42, 0x82], [0x77, 0x65, 0x62, 0x6d])); // DocType "webm"
const info = (extra = []) => el([0x15, 0x49, 0xa9, 0x66], [
  ...el([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]), // TimecodeScale = 1,000,000 ns
  ...el([0x4d, 0x80], [0x61, 0x62]),             // MuxingApp "ab"
  ...extra
]);
const cluster = el([0x1f, 0x43, 0xb6, 0x75], [0xe7, 0x81, 0x00, 0xa3, 0x84, 0x81, 0x00, 0x80, 0x00]);
const segmentUnknown = [0x18, 0x53, 0x80, 0x67, 0x01, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff];
const file = ({ segment = segmentUnknown, infoExtra = [] } = {}) =>
  new Blob([new Uint8Array([...ebmlHeader, ...segment, ...info(infoExtra), ...cluster])], { type: 'video/webm' });
const bytes = (b) => new Promise((resolve) => {
  const reader = new FileReader();
  reader.onload = () => resolve(new Uint8Array(reader.result));
  reader.readAsArrayBuffer(b);
});
const find = (hay, needle) => hay.findIndex((_, i) => needle.every((n, k) => hay[i + k] === n));

describe('withWebmDuration', () => {
  it('writes the duration into Info, grows Info by exactly the new element, and leaves the rest alone', async () => {
    const original = file();
    const out = await withWebmDuration(original, 8016);
    const a = await bytes(original);
    const b = await bytes(out);
    expect(b.length).toBe(a.length + 11);
    expect(out.type).toBe('video/webm');

    const d = find(b, [0x44, 0x89, 0x88]);
    expect(d).toBeGreaterThan(0);
    expect(new DataView(b.buffer).getFloat64(d + 3)).toBe(8016); // ms, TimecodeScale 1e6

    // Info's size vint grew by 11.
    const infoAt = find(b, [0x15, 0x49, 0xa9, 0x66]);
    const oldAt = find(a, [0x15, 0x49, 0xa9, 0x66]);
    expect(b[infoAt + 4] & 0x7f).toBe((a[oldAt + 4] & 0x7f) + 11);

    // The Cluster after Info is byte-identical.
    const clusterAt = find(b, [0x1f, 0x43, 0xb6, 0x75]);
    expect([...b.slice(clusterAt)]).toEqual([...a.slice(find(a, [0x1f, 0x43, 0xb6, 0x75]))]);
  });

  it('converts to the file\'s timecode scale', async () => {
    const scale = el([0x2a, 0xd7, 0xb1], [0x0f, 0x42, 0x40]);
    const f = new Blob([new Uint8Array([
      ...ebmlHeader, ...segmentUnknown,
      ...el([0x15, 0x49, 0xa9, 0x66], el([0x2a, 0xd7, 0xb1], [0x07, 0xa1, 0x20])), // 500,000 ns
      ...cluster
    ])], { type: 'video/webm' });
    const b = await bytes(await withWebmDuration(f, 1000));
    expect(new DataView(b.buffer).getFloat64(find(b, [0x44, 0x89, 0x88]) + 3)).toBe(2000);
    expect(scale.length).toBeGreaterThan(0);
  });

  it('returns the original for anything it does not understand', async () => {
    const notWebm = new Blob(['hello world'], { type: 'video/webm' });
    expect(await withWebmDuration(notWebm, 5000)).toBe(notWebm);

    const knownSegment = file({ segment: [0x18, 0x53, 0x80, 0x67, 0x84, 0x00, 0x00, 0x00, 0x00] });
    expect(await withWebmDuration(knownSegment, 5000)).toBe(knownSegment);

    const hasDuration = file({ infoExtra: [0x44, 0x89, 0x88, 0, 0, 0, 0, 0, 0, 0, 0] });
    expect(await withWebmDuration(hasDuration, 5000)).toBe(hasDuration);

    const ok = file();
    expect(await withWebmDuration(ok, 0)).toBe(ok);
    expect(await withWebmDuration(null, 5000)).toBe(null);
  });
});
