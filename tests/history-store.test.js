'use strict';
const assert = require('assert');
const H = require('../history-store');
let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); pass++; console.log('PASS', name); }
  catch (e) { fail++; console.log('FAIL', name, '-', e.message); }
}
const HOUR = 3600000;
const t0 = new Date(2026, 11, 13, 10, 0, 0).getTime();

test('sanitize rejects impossible GPU watts / temp', () => {
  const s = H.sanitizeSample({ gpuW: 99999, gpuTemp: 500, cpuLoad: 150 });
  assert.strictEqual(s.gpuW, 0);
  assert.strictEqual(s.gpuTemp, 0);
  assert.strictEqual(s.cpuLoad, 100);
});

test('sanitize keeps valid reading unchanged', () => {
  const s = H.sanitizeSample({ gpuW: 41.1, gpuTemp: 67, cpuLoad: 88,
    whole: 120, wholeTier: 'exact' });
  assert.strictEqual(s.gpuW, 41.1);
  assert.strictEqual(s.whole, 120);
});

test('sanitize drops whole reading only when tier is unavailable', () => {
  const s = H.sanitizeSample({ whole: 172, wholeTier: 'unavailable' });
  assert.strictEqual(s.whole, null);
  // Estimated tier is accepted, with its band normalised around the value.
  const s2 = H.sanitizeSample({ whole: 172, wholeLow: 140, wholeHigh: 210, wholeTier: 'estimated' });
  assert.strictEqual(s2.whole, 172);
  assert.strictEqual(s2.wholeTier, 'estimated');
  assert(s2.wholeLow <= 172 && s2.wholeHigh >= 172);
});

test('aggregate integrates exact whole energy over interval', () => {
  // Real 1.5 s sampling cadence; 3 intervals = 4.5 s = 0.00125 h.
  const samples = [
    { t: t0, whole: 100, wholeTier: 'exact', gpuW: 40 },
    { t: t0 + 1500, whole: 100, wholeTier: 'exact', gpuW: 40 },
    { t: t0 + 3000, whole: 100, wholeTier: 'exact', gpuW: 40 },
    { t: t0 + 4500, whole: 100, wholeTier: 'exact', gpuW: 40 }
  ];
  const h = H.aggregate(samples);
  // 100W for 4.5s = 0.125 Wh
  assert(Math.abs(h[0].wholeWh - 0.125) < 0.001, 'wholeWh=' + h[0].wholeWh);
  // 40W for 4.5s = 0.05 Wh
  assert(Math.abs(h[0].gpuWh - 0.05) < 0.001, 'gpuWh=' + h[0].gpuWh);
});

test('aggregate counts estimated whole energy but tracks it separately', () => {
  const samples = [
    { t: t0, whole: 200, wholeLow: 160, wholeHigh: 240, wholeTier: 'estimated', gpuW: 40 },
    { t: t0 + 1500, whole: 200, wholeLow: 160, wholeHigh: 240, wholeTier: 'estimated', gpuW: 40 }
  ];
  const h = H.aggregate(samples);
  assert(Math.abs(h[0].wholeWh - 200 * 1.5 / 3600) < 0.001, 'wholeWh=' + h[0].wholeWh);
  assert(Math.abs(h[0].wholeWhEstimated - h[0].wholeWh) < 0.001, 'all estimated');
});

test('aggregate never counts unavailable whole energy', () => {
  const samples = [
    { t: t0, whole: null, wholeTier: 'unavailable', gpuW: 40 },
    { t: t0 + 1500, whole: null, wholeTier: 'unavailable', gpuW: 40 }
  ];
  const h = H.aggregate(samples);
  assert.strictEqual(h[0].wholeWh, 0);
  assert(Math.abs(h[0].gpuWh - 40 * 1.5 / 3600) < 0.001);
});

test('aggregate ignores sleep gaps >30s (no fake bridging)', () => {
  const samples = [
    { t: t0, whole: 100, wholeTier: 'exact', gpuW: 40 },
    { t: t0 + 8 * HOUR, whole: 100, wholeTier: 'exact', gpuW: 40 }
  ];
  const h = H.aggregate(samples);
  assert.strictEqual(h.length, 2, 'two separate hour buckets');
  assert.strictEqual(h[0].wholeWh, 0, 'no energy bridged across gap');
});

test('aggregate splits an interval spanning an hour boundary', () => {
  const boundary = t0 + HOUR;
  const samples = [
    { t: boundary - 750, whole: 100, wholeTier: 'exact', gpuW: 0 },
    { t: boundary + 750, whole: 100, wholeTier: 'exact', gpuW: 0 }
  ];
  const h = H.aggregate(samples);
  assert.strictEqual(h.length, 2, 'two hour buckets');
  // 1.5s total at 100W = 0.04167 Wh, split evenly across the boundary.
  assert(Math.abs(h[0].wholeWh - 100 * 0.75 / 3600) < 0.001, 'h0=' + h[0].wholeWh);
  assert(Math.abs(h[1].wholeWh - 100 * 0.75 / 3600) < 0.001, 'h1=' + h[1].wholeWh);
});

test('rollup groups hours into a day', () => {
  const hourly = [
    { key: t0, wholeWh: 10, gpuWh: 4, samples: 10, wholeSamples: 10, peakW: 100, peakGpuW: 40 },
    { key: t0 + HOUR, wholeWh: 20, gpuWh: 8, samples: 10, wholeSamples: 10, peakW: 120, peakGpuW: 50 }
  ];
  const days = H.rollup(hourly, 'day');
  assert.strictEqual(days.length, 1);
  assert.strictEqual(days[0].wholeWh, 30);
  assert.strictEqual(days[0].peakW, 120);
});

test('explainDelta finds dominant measured component', () => {
  const r = H.explainDelta({ gpuW: 40, whole: 100, wholeTier: 'exact' },
    { gpuW: 90, whole: 180, wholeTier: 'exact' });
  assert.strictEqual(r.dominant, '整机(电池计)');
  assert.strictEqual(r.honest, 'measured');
});

test('explainDelta labels estimated whole component honestly', () => {
  const r = H.explainDelta({ gpuW: 40, whole: 100, wholeTier: 'estimated' },
    { gpuW: 45, whole: 180, wholeTier: 'estimated' });
  assert.strictEqual(r.dominant, '整机(估算)');
  assert.strictEqual(r.honest, 'estimated');
});

test('explainDelta on AC is gpu-only, honest flag', () => {
  const r = H.explainDelta({ gpuW: 40, whole: null, wholeTier: 'unavailable' },
    { gpuW: 95, whole: null, wholeTier: 'unavailable' });
  assert.strictEqual(r.dominant, 'GPU');
  assert.strictEqual(r.honest, 'gpu-only');
});

test('serialize / deserialize round-trip', () => {
  const h = [{ key: t0, wholeWh: 1.5, gpuWh: 0.5, samples: 3 }];
  const s = H.serialize(h);
  const back = H.deserialize(s);
  assert.strictEqual(back.length, 1);
  assert.strictEqual(back[0].wholeWh, 1.5);
});

test('deserialize tolerates corrupt json', () => {
  assert.deepStrictEqual(H.deserialize('{bad json'), []);
  assert.deepStrictEqual(H.deserialize('{"version":9,"hourly":[]}'), []);
});

test('mergeStore dedupes by hour key, newest wins', () => {
  const existing = [{ key: t0, wholeWh: 99, gpuWh: 0, samples: 1 }];
  const fresh = [{ t: t0 + 1000, whole: 100, wholeTier: 'exact', gpuW: 0 },
    { t: t0 + 1800000, whole: 100, wholeTier: 'exact', gpuW: 0 }];
  const merged = H.mergeStore(existing, fresh);
  const row = merged.find((h) => h.key === t0);
  assert(row && row.wholeWh < 99, 'fresh replaced stale value');
});

console.log('\n=== history-store: PASS ' + pass + ' / FAIL ' + fail + ' ===');
process.exit(fail ? 1 : 0);
