/**
 * MediaRecorder writes a live webm: no Duration in the Info element, so players
 * report duration = Infinity and need seek tricks (jump to the end and back),
 * which can disturb playback. This writes the real Duration into Info so the file
 * has a known length from the first byte. Never throws: any file it does not
 * understand comes back unchanged.
 *
 * Layout it relies on (what Chrome's MediaRecorder produces): EBML header, then
 * a Segment of unknown size (so no ancestor size needs fixing), whose children
 * include one Info element of known size.
 */

const ID_SEGMENT = 0x18538067;
const ID_INFO = 0x1549a966;
const ID_TIMECODE_SCALE = 0x2ad7b1;
const ID_DURATION = 0x4489;
const HEAD_BYTES = 4096; // Info sits right after the EBML header and Segment header

// Blob.arrayBuffer() is missing in older browsers; FileReader is everywhere.
function readBuffer(blob) {
  if (typeof blob.arrayBuffer === 'function') return blob.arrayBuffer();
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result);
    reader.onerror = () => reject(reader.error);
    reader.readAsArrayBuffer(blob);
  });
}

// Element ID: leading-ones length marker is kept as part of the ID.
function readId(b, i) {
  let len = 1;
  while (len <= 4 && !(b[i] & (0x80 >> (len - 1)))) len++;
  if (len > 4 || i + len > b.length) return null;
  let id = 0;
  for (let k = 0; k < len; k++) id = id * 256 + b[i + k];
  return { id, len };
}

// Data size vint: marker bit removed; all-ones means "unknown".
function readSize(b, i) {
  let len = 1;
  while (len <= 8 && !(b[i] & (0x80 >> (len - 1)))) len++;
  if (len > 8 || i + len > b.length) return null;
  let value = b[i] & (0xff >> len);
  let allOnes = value === (0xff >> len);
  for (let k = 1; k < len; k++) {
    value = value * 256 + b[i + k];
    if (b[i + k] !== 0xff) allOnes = false;
  }
  return { value, len, unknown: allOnes };
}

function encodeSize(value) {
  let len = 1;
  while (value >= 2 ** (7 * len) - 1) len++;
  const out = new Uint8Array(len);
  let v = value;
  for (let k = len - 1; k >= 0; k--) { out[k] = v % 256; v = Math.floor(v / 256); }
  out[0] |= 0x80 >> (len - 1);
  return out;
}

/**
 * @param {Blob} blob - the recording
 * @param {number} durationMs - recorded length in milliseconds
 * @returns {Promise<Blob>} the same recording with its Duration written in
 */
export async function withWebmDuration(blob, durationMs) {
  try {
    if (!blob || !(durationMs > 0)) return blob;
    const head = new Uint8Array(await readBuffer(blob.slice(0, HEAD_BYTES)));

    // EBML header: skip it.
    const ebml = readId(head, 0);
    if (!ebml || ebml.id !== 0x1a45dfa3) return blob;
    const ebmlSize = readSize(head, ebml.len);
    if (!ebmlSize) return blob;
    let i = ebml.len + ebmlSize.len + ebmlSize.value;

    // Segment: must be unknown-size, or a later size fix-up would be needed.
    const seg = readId(head, i);
    if (!seg || seg.id !== ID_SEGMENT) return blob;
    const segSize = readSize(head, i + seg.len);
    if (!segSize || !segSize.unknown) return blob;
    i += seg.len + segSize.len;

    // Children of Segment, up to Info.
    let timecodeScale = 1e6;
    while (i < head.length) {
      const el = readId(head, i);
      const size = el && readSize(head, i + el.len);
      if (!el || !size || size.unknown) return blob;
      const dataStart = i + el.len + size.len;
      if (el.id === ID_INFO) {
        const dataEnd = dataStart + size.value;
        if (dataEnd > head.length) return blob;
        // Already has a Duration, and pick up the timecode scale.
        for (let j = dataStart; j < dataEnd;) {
          const c = readId(head, j);
          const cs = c && readSize(head, j + c.len);
          if (!c || !cs || cs.unknown) return blob;
          if (c.id === ID_DURATION) return blob;
          if (c.id === ID_TIMECODE_SCALE) {
            let scale = 0;
            for (let k = 0; k < cs.value; k++) scale = scale * 256 + head[j + c.len + cs.len + k];
            if (scale > 0) timecodeScale = scale;
          }
          j += c.len + cs.len + cs.value;
        }

        // Duration element: ID 0x4489, 8-byte float, in timecode-scale units.
        const duration = new Uint8Array(11);
        duration.set([0x44, 0x89, 0x88]);
        new DataView(duration.buffer).setFloat64(3, (durationMs * 1e6) / timecodeScale);
        const newHeader = encodeSize(size.value + duration.length);
        return new Blob([
          blob.slice(0, i + el.len),   // everything up to and including the Info ID
          newHeader,
          blob.slice(dataStart, dataEnd), // original Info content
          duration,
          blob.slice(dataEnd)           // the rest of the file, untouched
        ], { type: blob.type });
      }
      i = dataStart + size.value;
    }
    return blob;
  } catch (error) {
    console.warn('[Tapko] Could not write the recording duration:', error.message);
    return blob;
  }
}
