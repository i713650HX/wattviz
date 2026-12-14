'use strict';
// WattViz long-term history store - pure logic, no Electron, no side effects.
// Aggregates samples into hourly / daily / monthly energy buckets.
// Whole-system energy accepts two tiers: 'exact' (battery gauge) and
// 'estimated' (component-sum). Both are tracked, but kept in separate fields
// (wholeWh = exact+estimated total, wholeWhEstimated = estimated portion) so
// the UI can state how much of the record is measured vs modelled.
// 'unavailable' contributes zero. All messages are ASCII at the console edge.

// Reject physically impossible sensor readings (the "garbage sensor" guard).
// A real high-load run is never affected; a stuck/erroneous sensor is.
// Returns a sanitized copy; the input object is never mutated.
function sanitizeSample(rec) {
  const r = Object.assign({}, rec || {});
  const clamp = (v, max) => {
    const n = Number(v);
    return Number.isFinite(n) && n >= 0 && n <= max ? +n.toFixed(2) : 0;
  };
  // Percentage loads: cap at 100 instead of discarding an out-of-range value.
  const pct = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? +Math.max(0, Math.min(100, n)).toFixed(2) : 0;
  };
  r.gpuW = clamp(r.gpuW, 1500);        // no single GPU draws >1500 W
  r.gpuTemp = clamp(r.gpuTemp, 125);   // >125 C is not a real GPU reading
  r.cpuLoad = pct(r.cpuLoad);
  r.gpuUtil = pct(r.gpuUtil);
  r.cpuTemp = clamp(r.cpuTemp, 125);
  // Whole-system reading: accept exact + estimated, drop everything else.
  if (r.wholeTier !== 'exact' && r.wholeTier !== 'estimated') {
    r.whole = null; r.wholeLow = null; r.wholeHigh = null; r.wholeTier = 'unavailable';
  } else {
    r.whole = clamp(r.whole, 2000);
    if (r.whole <= 0) r.whole = null;
    // Keep the estimate band only for estimated rows; exact mirrors value.
    if (r.wholeTier === 'estimated') {
      r.wholeLow = clamp(r.wholeLow, 2000) || r.whole;
      r.wholeHigh = clamp(r.wholeHigh, 2000) || r.whole;
      if (r.wholeHigh < r.whole) r.wholeHigh = r.whole;
      if (r.wholeLow > r.whole) r.wholeLow = r.whole;
    } else {
      r.wholeLow = r.whole; r.wholeHigh = r.whole;
    }
  }
  // GPU energy is a real nvidia-smi reading, always safe to keep.
  return r;
}

const HOUR = 3600000;
const DAY = 86400000;

function bucketKey(t, granularity) {
  const n = Number(t);
  if (!Number.isFinite(n) || n <= 0) return null;
  const d = new Date(n);
  if (granularity === 'hour') {
    return n - (n % HOUR);
  }
  if (granularity === 'day') {
    return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  }
  if (granularity === 'month') {
    return new Date(d.getFullYear(), d.getMonth(), 1).getTime();
  }
  return null;
}

// Trapezoid approximation of energy (Wh) between consecutive same-tier
// samples, integrated per bucket. We split an interval at bucket boundaries
// so a sample pair spanning two hours/day is attributed correctly.
// Both exact and estimated whole readings are integrated (estimated tracked
// separately); gpuW (nvidia-smi) always counts.
function aggregate(samples) {
  const list = (Array.isArray(samples) ? samples : [])
    .map(sanitizeSample)
    .filter((s) => Number.isFinite(Number(s.t)) && Number(s.t) > 0)
    .sort((a, b) => Number(a.t) - Number(b.t));

  const buckets = new Map();
  const ensure = (key) => {
    if (!buckets.has(key)) {
      buckets.set(key, { key, wholeWh: 0, wholeWhEstimated: 0, gpuWh: 0, samples: 0,
        wholeSamples: 0, peakW: 0, peakGpuW: 0 });
    }
    return buckets.get(key);
  };

  for (let i = 0; i < list.length; i++) {
    const cur = list[i];
    const t = Number(cur.t);
    const b = ensure(bucketKey(t, 'hour'));
    b.samples++;
    const w = Number(cur.whole);
    const g = Number(cur.gpuW);
    if (Number.isFinite(w) && w > 0) b.wholeSamples++;
    if (w > b.peakW) b.peakW = +w.toFixed(1);
    if (g > b.peakGpuW) b.peakGpuW = +g.toFixed(1);

    if (i === 0) continue;
    const prev = list[i - 1];
    const t0 = Number(prev.t);
    const dtSec = (t - t0) / 1000;
    // Ignore clock jumps / gaps (sleep, app closed, pauses). Never bridge them
    // with a fake flat line - that would fabricate energy that never happened.
    if (dtSec <= 0 || dtSec > 30) continue;

    // Integrate whole power only if BOTH ends have a whole reading. Estimated
    // intervals are additionally tracked in wholeWhEstimated so measured vs
    // modelled energy can be reported separately.
    const w0 = Number(prev.whole);
    const w1 = Number(cur.whole);
    const tierOk = (x) => x === 'exact' || x === 'estimated';
    if (tierOk(prev.wholeTier) && tierOk(cur.wholeTier) &&
        Number.isFinite(w0) && Number.isFinite(w1) && w0 > 0 && w1 > 0) {
      const eWh = (w0 + w1) / 2 * dtSec / 3600;
      addInterval(buckets, t0, t, eWh, 'wholeWh');
      if (cur.wholeTier === 'estimated') addInterval(buckets, t0, t, eWh, 'wholeWhEstimated');
    }
    const g0 = Number(prev.gpuW);
    if (Number.isFinite(g0) && Number.isFinite(g) && g0 >= 0 && g >= 0) {
      addInterval(buckets, t0, t, (g0 + g) / 2 * dtSec / 3600, 'gpuWh');
    }
  }

  return Array.from(buckets.values())
    .map((b) => ({ ...b, wholeWh: +b.wholeWh.toFixed(4),
      wholeWhEstimated: +b.wholeWhEstimated.toFixed(4), gpuWh: +b.gpuWh.toFixed(4) }))
    .sort((a, b) => a.key - b.key);
}

// Add energy to the hour bucket(s) an interval spans, splitting at boundaries.
function addInterval(buckets, t0, t1, wh, field) {
  let cursor = t0;
  let guard = 0;
  while (cursor < t1 && guard++ < 100) {
    const key = bucketKey(cursor, 'hour');
    const end = Math.min(t1, key + HOUR);
    const fraction = (end - cursor) / (t1 - t0);
    const b = buckets.get(key) || { key, wholeWh: 0, wholeWhEstimated: 0, gpuWh: 0,
      samples: 0, wholeSamples: 0, peakW: 0, peakGpuW: 0 };
    b[field] += wh * fraction;
    buckets.set(key, b);
    cursor = end;
  }
}

// Roll hourly buckets up to day / month.
function rollup(hourly, granularity) {
  const out = new Map();
  for (const h of hourly) {
    const key = bucketKey(h.key, granularity);
    if (key == null) continue;
    if (!out.has(key)) out.set(key, { key, wholeWh: 0, wholeWhEstimated: 0, gpuWh: 0,
      samples: 0, wholeSamples: 0, peakW: 0 });
    const o = out.get(key);
    o.wholeWh += h.wholeWh; o.gpuWh += h.gpuWh;
    o.wholeWhEstimated = (o.wholeWhEstimated || 0) + (h.wholeWhEstimated || 0);
    o.samples += h.samples; o.wholeSamples += h.wholeSamples;
    o.peakW = Math.max(o.peakW, h.peakW);
  }
  return Array.from(out.values())
    .map((o) => ({ ...o, wholeWh: +o.wholeWh.toFixed(3),
      wholeWhEstimated: +o.wholeWhEstimated.toFixed(3), gpuWh: +o.gpuWh.toFixed(3) }))
    .sort((a, b) => a.key - b.key);
}

// Explain a power change using ONLY measured components. Given two samples,
// report which real component moved the most. No invented attribution.
function explainDelta(a, b) {
  const x = sanitizeSample(a), y = sanitizeSample(b);
  const parts = [];
  const push = (label, before, after, unit) => {
    const d = +(after - before).toFixed(1);
    if (Math.abs(d) >= 1) parts.push({ label, delta: d, unit,
      before: +before.toFixed(1), after: +after.toFixed(1) });
  };
  push('GPU', x.gpuW, y.gpuW, 'W');
  const wholeOk = (t) => t === 'exact' || t === 'estimated';
  const wt = wholeOk(x.wholeTier) && wholeOk(y.wholeTier);
  if (wt && Number.isFinite(x.whole) && Number.isFinite(y.whole)) {
    const label = (x.wholeTier === 'exact' && y.wholeTier === 'exact')
      ? '整机(电池计)' : '整机(估算)';
    push(label, x.whole, y.whole, 'W');
  }
  parts.sort((p, q) => Math.abs(q.delta) - Math.abs(p.delta));
  const total = parts.reduce((s, p) => s + Math.abs(p.delta), 0);
  return { parts, dominant: parts.length ? parts[0].label : '',
    magnitude: +total.toFixed(1),
    honest: (x.wholeTier === 'exact' && y.wholeTier === 'exact') ? 'measured'
      : wt ? 'estimated' : 'gpu-only' };
}

// Persist format: { version, updated, hourly:[...] }. Kept small (one row per
// active hour) and reload-safe. Malformed files are treated as empty.
function serialize(buckets) {
  return JSON.stringify({ version: 1, updated: Date.now(),
    hourly: Array.isArray(buckets) ? buckets : [] });
}
function deserialize(text) {
  try {
    const o = JSON.parse(text);
    if (!o || o.version !== 1 || !Array.isArray(o.hourly)) return [];
    return o.hourly.filter((h) => h && Number.isFinite(Number(h.key)) &&
      h.key > 0 && Number.isFinite(Number(h.wholeWh)));
  } catch (_) { return []; }
}

// Merge a fresh live sample set into a persisted hourly store (dedupe by key,
// newest values win). Bounded to MAX_HOURS rows.
const MAX_HOURS = 24 * 400; // ~400 days of hourly buckets
function mergeStore(existing, freshSamples) {
  const map = new Map();
  for (const h of (Array.isArray(existing) ? existing : [])) {
    if (h && Number.isFinite(Number(h.key))) map.set(Number(h.key), h);
  }
  const fresh = aggregate(freshSamples);
  for (const h of fresh) map.set(h.key, h);
  return Array.from(map.values())
    .sort((a, b) => a.key - b.key)
    .slice(-MAX_HOURS);
}

module.exports = {
  sanitizeSample, bucketKey, aggregate, rollup, explainDelta,
  serialize, deserialize, mergeStore
};
