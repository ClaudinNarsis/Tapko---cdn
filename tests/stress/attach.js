// Pure helpers for harness.js result bookkeeping (unit-tested in tests/stressAttach.test.js).

// The widget's /feedback/submit payload carries the comment text
// ("harness comment <i> at scrollY ...") and the uploaded screenshot's key
// ("screenshots/<fileName>"). Return { i, fileName } for that pairing, or null.
function submitPairing(payload) {
  const text = `${(payload && payload.description) || ''} ${(payload && payload.title) || ''}`;
  const m = text.match(/harness comment (\d+)\b/);
  const key = payload && payload.assets && payload.assets.screenshot && payload.assets.screenshot.key;
  if (!m || !key) return null;
  return { i: Number(m[1]), fileName: String(key).split('/').pop() };
}

// Rapid mode submits every comment without waiting for its upload, so at
// submit time each result has upload=null and renders=[]. Once the queue has
// drained, attach each comment's upload:
//  - exactly, from the submit payloads (comment index -> screenshot file name);
//  - otherwise by order (n-th upload to n-th comment). The queue uploads up to
//    2 items in parallel, so order can swap; such rows are marked pairedBy 'order'.
// uploads: [{ name, file }] in arrival order (name = uploaded fileName).
// Results without a card (error) submitted nothing and are skipped.
function attachRapid(results, uploads, pairings = []) {
  const byName = new Map(uploads.map(u => [u.name, u.file]));
  const used = new Set();
  const submitted = results.filter(r => !r.error && !r.annotateScreenshot);
  for (const r of submitted) {
    const p = pairings.find(x => x.i === r.i && byName.has(x.fileName));
    if (p) { r.upload = byName.get(p.fileName); r.pairedBy = 'submit'; used.add(r.upload); }
  }
  const left = uploads.map(u => u.file).filter(f => !used.has(f));
  for (const r of submitted) {
    if (r.pairedBy) continue;
    r.upload = left.shift() || null;
    r.pairedBy = 'order';
  }
  return results;
}

// The harness waits at most capMs for an upload. A time at or past the cap is
// the harness giving up, not the widget taking that long.
function describeWait(ms, uploaded, capMs) {
  if (!uploaded && ms >= capMs) return { ms: null, note: 'waited-for-upload cap' };
  return { ms };
}

module.exports = { submitPairing, attachRapid, describeWait };
