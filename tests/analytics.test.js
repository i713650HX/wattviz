'use strict';
// WattViz v1.4 analytics + stability tests. Run: node tests/analytics.test.js
const assert = require('assert');
const analytics = require('../analytics');
const collector = require('../collector');
const { StressManager } = require('../stress-manager');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}
async function atest(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

(async () => {
console.log('\n=== energy integration ===');

test('100 W for 30 s integrates to 0.833 Wh (seconds time base)', () => {
  const r = analytics.integrateEnergy([{ t: 0, whole: 100, wholeTier: 'exact' }, { t: 30, whole: 100, wholeTier: 'exact' }], 's');
  assert(Math.abs(r.wh - 100 * 30 / 3600) < 0.001, JSON.stringify(r));
});

test('NO estimate: unavailable and legacy estimated rows integrate to zero', () => {
  const r = analytics.integrateEnergy([
    { t: 0, whole: 170, wholeLow: 145, wholeHigh: 204, wholeTier: 'estimated' },
    { t: 30, whole: 170, wholeLow: 145, wholeHigh: 204, wholeTier: 'estimated' },
    { t: 60, whole: null, wholeTier: 'unavailable' },
    { t: 90, whole: null, wholeTier: 'unavailable' }
  ], 's');
  assert.strictEqual(r.wh, 0, JSON.stringify(r));
  assert.strictEqual(r.lowWh, 0);
  assert.strictEqual(r.highWh, 0);
});

test('epoch-ms time base works and clock jumps are ignored', () => {
  const t = Date.now();
  const r = analytics.integrateEnergy([
    { t: t, whole: 100, wholeTier: 'exact' },
    { t: t + 1500, whole: 100, wholeTier: 'exact' },
    { t: t + 1500 + 3600000, whole: 100, wholeTier: 'exact' }
  ], 'ms');
  assert(Math.abs(r.wh - 100 * 1.5 / 3600) < 0.001, JSON.stringify(r));
});

test('empty / malformed input never throws', () => {
  assert.doesNotThrow(() => analytics.integrateEnergy(null, 'ms'));
  const r = analytics.integrateEnergy([{}, { t: 'x', whole: 5 }, null], 's');
  assert.strictEqual(r.intervals, 0);
});

console.log('\n=== performance score ===');

function fakeReport(o) {
  return Object.assign({
    power: { gpuPeak: 100, gpuSteady: 100, wholeSteady: 160, wholeTier: 'exact' },
    thermal: { peak: 65, steady: 65 },
    clock: { peak: 2500, steady: 2500, dropPct: 0 },
    tempCeiling: 88,
    samples: 10
  }, o);
}

test('ideal run scores 100', () => {
  const r = analytics.scoreStress(fakeReport({}));
  assert.strictEqual(r.score, 100, JSON.stringify(r));
  assert.strictEqual(r.parts.length, 4);
});

test('throttled hot run scores low and is graded', () => {
  const r = analytics.scoreStress(fakeReport({
    power: { gpuPeak: 100, gpuSteady: 60, wholeTier: 'unavailable' },
    thermal: { peak: 87, steady: 87 },
    clock: { peak: 2500, steady: 1900, dropPct: 24 }
  }));
  assert(r.score < 60, 'score=' + r.score);
  assert(/受限|一般/.test(r.grade), r.grade);
});

test('thin dataset (2 samples) lowers the confidence sub-score', () => {
  const full = analytics.scoreStress(fakeReport({ samples: 20 }));
  const thin = analytics.scoreStress(fakeReport({ samples: 2 }));
  assert(full.score > thin.score, 'full=' + full.score + ' thin=' + thin.score);
  assert(thin.parts[3].score < full.parts[3].score, 'confidence not penalised');
});

test('score handles missing report without throwing', () => {
  const r = analytics.scoreStress(null);
  assert.strictEqual(r.score, null);
});

console.log('\n=== thresholds ===');

test('temperature and whole-power rules fire independently', () => {
  const a = analytics.checkThresholds({ gpuTemp: 86, whole: 120 }, { temp: 85, whole: 150 });
  assert.strictEqual(a.length, 1);
  assert(/温度/.test(a[0].text));
  const b = analytics.checkThresholds({ gpuTemp: 70, whole: 190 }, { temp: 85, whole: 150 });
  assert.strictEqual(b.length, 1);
  assert(/整机/.test(b[0].text));
  assert.strictEqual(analytics.checkThresholds({ gpuTemp: 70, whole: 100 }, { temp: 0, whole: 0 }).length, 0);
});

console.log('\n=== battery runtime ===');

test('runtime uses remaining capacity / discharge rate', () => {
  assert.strictEqual(collector.batteryRuntime({ ac_online: false, remaining_mwh: 50000, discharge_rate_mw: 50000 }), 60);
  assert.strictEqual(collector.batteryRuntime({ ac_online: true, remaining_mwh: 50000, discharge_rate_mw: 50000 }), null);
  assert.strictEqual(collector.batteryRuntime({ remaining_mwh: 0, discharge_rate_mw: 10 }), null);
});

test('runtime is capped at 24 hours', () => {
  const r = collector.batteryRuntime({ ac_online: false, remaining_mwh: 1000000, discharge_rate_mw: 1 });
  assert.strictEqual(r, 1440);
});

console.log('\n=== A/B comparison ===');

test('lower temperature is marked better; higher score is better', () => {
  const a = fakeReport({
    power: { gpuPeak: 100, gpuSteady: 90, wholeTier: 'unavailable' },
    thermal: { peak: 80, steady: 80 },
    clock: { peak: 2500, steady: 2250, dropPct: 10 }
  });
  const b = fakeReport({
    power: { gpuPeak: 110, gpuSteady: 110, wholeTier: 'exact' },
    thermal: { peak: 60, steady: 62 },
    clock: { peak: 2600, steady: 2600, dropPct: 0 }
  });
  const rows = analytics.compareReports(a, b);
  const score = rows.find((r) => r.label === '性能释放评分');
  const temp = rows.find((r) => r.label === '温度稳态');
  assert(score.delta > 0 && score.better === true, JSON.stringify(score));
  assert(temp.delta < 0 && temp.better === true, JSON.stringify(temp));
});

console.log('\n=== effective temperature (thermal safety) ===');

test('CPU temp counted only with a real sensor source', () => {
  assert.strictEqual(analytics.effectiveTemp({ gpuTemp: 70, cpuTemp: 88, cpuTempSrc: 'LibreHardwareMonitor' }).source, 'CPU (LibreHardwareMonitor)');
  assert.strictEqual(analytics.effectiveTemp({ gpuTemp: 70, cpuTemp: 88, cpuTempSrc: '' }).source, 'GPU');
  assert.strictEqual(analytics.effectiveTemp({ gpuTemp: 70, cpuTemp: 0, cpuTempSrc: 'ACPI' }).source, 'GPU');
});

test('no sensors -> zero temp, empty source (never fabricated)', () => {
  const r = analytics.effectiveTemp({ gpuTemp: 0, cpuTemp: 0, cpuTempSrc: '' });
  assert.strictEqual(r.c, 0);
  assert.strictEqual(r.source, '');
});

test('out-of-range readings ignored', () => {
  assert.strictEqual(analytics.effectiveTemp({ gpuTemp: 300, cpuTemp: 0 }).c, 0);
  assert.strictEqual(analytics.effectiveTemp({ gpuTemp: 5, cpuTemp: 0 }).c, 0);
});

console.log('\n=== compare corrupted archives ===');

test('compareReports returns null for missing/partial reports', () => {
  assert.strictEqual(analytics.compareReports(null, fakeReport({})), null);
  assert.strictEqual(analytics.compareReports({ power: {} }, fakeReport({})), null);
  assert.strictEqual(analytics.compareReports({ error: 'bad' }, fakeReport({})), null);
});

console.log('\n=== report CPU temperature ===');

await atest('buildReport exposes CPU temp only when a real sensor exists', async () => {
  const m = new StressManager({});
  const base = (t, cpuTemp, src) => ({ t, gpuW: 90, gpuTemp: 60, gpuClock: 2500, cpuTemp, cpuTempSrc: src, whole: null, wholeTier: 'unavailable' });
  m.samples = [base(0, 75, 'LHM'), base(10, 78, 'LHM')];
  let r = m.buildReport();
  assert.strictEqual(r.thermal.cpuPeak, 78);
  assert.strictEqual(r.thermal.cpuSource, 'LHM');
  assert(/GPU\+CPU/.test(r.thermal.guard));
  m.samples = [base(0, 0, ''), base(10, 0, '')];
  r = m.buildReport();
  assert.strictEqual(r.thermal.cpuPeak, null);
  assert(/GPU only/.test(r.thermal.guard));
});

console.log('\n=== stress stability ===');

await atest('start(undefined) returns error instead of throwing', async () => {
  const m = new StressManager({});
  const r = await m.start(undefined, 5, 88);
  assert.strictEqual(r.ok, false);
  assert(/no load/.test(r.error));
});

await atest('report carries tempCeiling, energy and score', async () => {
  const m = new StressManager({});
  m.tempCeiling = 88;
  m.samples = [
    { t: 0, gpuW: 90, gpuTemp: 60, gpuClock: 2500, whole: 150, wholeTier: 'exact' },
    { t: 10, gpuW: 95, gpuTemp: 65, gpuClock: 2500, whole: 155, wholeTier: 'exact' }
  ];
  const r = m.buildReport();
  assert.strictEqual(r.tempCeiling, 88);
  assert(r.energy && r.energy.wh > 0);
  assert(r.score && typeof r.score.score === 'number');
});

await atest('three consecutive collector failures auto-stop the run', async () => {
  const states = [];
  const m = new StressManager({ onState: (s) => states.push(s) });
  m.running = true;
  m.loads = { dgpu: false, igpu: false, cpu: true };
  m.scheduleNext = () => {};
  m.stopAll = () => {};
  m.startAt = Date.now();
  const original = collector.collectAll;
  collector.collectAll = async () => { throw new Error('WMI down'); };
  try {
    for (let i = 0; i < 3; i++) await m.sampleOnce();
  } finally { collector.collectAll = original; }
  assert.strictEqual(m.running, false);
  assert(/采集连续失败/.test(m.stopReason), m.stopReason);
  assert(states.some((s) => s.running === false && s.report), 'terminal report emitted');
});

console.log('\nANALYTICS PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
})();
