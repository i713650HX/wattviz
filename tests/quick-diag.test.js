'use strict';
// QUICK DIAG v1 unit + wiring tests. Run: node tests/quick-diag.test.js
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const { explainReport } = require('../analytics');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

function makeReport(over) {
  const r = {
    seconds: 180,
    samples: 18,
    reason: 'duration reached',
    power: {
      gpuPeak: 115, gpuSteady: 105, gpuAvg: 108,
      wholePeak: 175, wholeSteady: 168, wholeLow: 145, wholeHigh: 198,
      wholeTier: 'estimated'
    },
    thermal: {
      peak: 78, steady: 76, min: 62,
      cpuPeak: 91, cpuSteady: 88, cpuSource: 'WMI',
      guard: 'GPU+CPU'
    },
    clock: { peak: 2500, steady: 2490, dropPct: 0.4 },
    verdict: 'Stable - sustainably holding boost clocks',
    tempCeiling: 88,
    dataQuality: { level: 'good', note: '' }
  };
  return Object.assign(r, over || {});
}

console.log('\n=== QUICK DIAG v1 ===');

test('temperature ceiling -> cause temperature, advice tells user to fix cooling first', () => {
  const r = makeReport({ thermal: Object.assign({}, makeReport().thermal, { steady: 87, peak: 88 }) });
  const d = explainReport(r);
  assert.strictEqual(d.cause, 'temperature');
  assert(d.headline.indexOf('温度') >= 0);
  assert(d.advice.some((x) => x.indexOf('散热') >= 0));
});

test('big clock drop with thermal headroom -> cause power', () => {
  const r = makeReport({
    clock: { peak: 2500, steady: 2100, dropPct: 16 },
    thermal: Object.assign({}, makeReport().thermal, { steady: 70, peak: 74 })
  });
  const d = explainReport(r);
  assert.strictEqual(d.cause, 'power');
  assert(d.headline.indexOf('功率墙') >= 0);
  assert(d.advice.some((x) => x.indexOf('高性能电源模式') >= 0));
});

test('big clock drop near ceiling -> cause mixed', () => {
  const r = makeReport({
    clock: { peak: 2500, steady: 2100, dropPct: 16 },
    thermal: Object.assign({}, makeReport().thermal, { steady: 83, peak: 87 })
  });
  const d = explainReport(r);
  assert.strictEqual(d.cause, 'mixed');
  assert(d.advice[0].indexOf('散热') >= 0);
});

test('mild clock drop -> cause mild', () => {
  const r = makeReport({ clock: { peak: 2500, steady: 2380, dropPct: 4.8 } });
  assert.strictEqual(explainReport(r).cause, 'mild');
});

test('stable run -> cause stable', () => {
  const d = explainReport(makeReport());
  assert.strictEqual(d.cause, 'stable');
  assert(d.headline.indexOf('稳定') >= 0);
});

test('insufficient samples never guess a cause', () => {
  const r = makeReport({ samples: 2 });
  const d = explainReport(r);
  assert.strictEqual(d.cause, 'insufficient');
  assert.strictEqual(d.wholeConfidence, '数据不足');
  assert.strictEqual(explainReport(null).cause, 'insufficient');
  assert.strictEqual(explainReport({ error: 'no samples' }).cause, 'insufficient');
});

test('estimated whole-system power is explicitly labelled, never passed as measured', () => {
  const d = explainReport(makeReport());
  assert.strictEqual(d.wholeConfidence, '估算');
  assert(d.evidence.some((x) => x.indexOf('组合估算（非电池计实测）') >= 0));
  assert(d.evidence.some((x) => x.indexOf('145.0-198.0') >= 0));
});

test('exact battery-gauge whole-system power is labelled measured', () => {
  const r = makeReport();
  r.power = Object.assign({}, r.power, { wholeTier: 'exact' });
  const d = explainReport(r);
  assert.strictEqual(d.wholeConfidence, '实测');
  assert(d.evidence.some((x) => x.indexOf('电池计实测') >= 0 && x.indexOf('168.0') >= 0));
});

test('missing whole-system / CPU sensor data is disclosed, never fabricated', () => {
  const r = makeReport();
  r.power = Object.assign({}, r.power, { wholeTier: 'unavailable', wholeSteady: null });
  r.thermal = Object.assign({}, r.thermal, { cpuSteady: null, cpuPeak: null, cpuSource: null });
  const d = explainReport(r);
  assert.strictEqual(d.wholeConfidence, '部分实测');
  assert(d.evidence.some((x) => x.indexOf('无整机读数') >= 0));
  assert(d.evidence.some((x) => x.indexOf('CPU 温度：无传感器') >= 0));
});

test('pure function: report is not mutated', () => {
  const r = makeReport();
  const before = JSON.stringify(r);
  explainReport(r);
  assert.strictEqual(JSON.stringify(r), before);
});

test('UI wiring markers exist in html, controller and isolated CSS layer', () => {
  const root = path.join(__dirname, '..');
  const html = fs.readFileSync(path.join(root, 'renderer', 'index.html'), 'utf8');
  const ui = fs.readFileSync(path.join(root, 'renderer', 'stress-ui.js'), 'utf8');
  const css = fs.readFileSync(path.join(root, 'renderer', 'styles.css'), 'utf8');
  assert(html.indexOf('id="btnQuickDiag"') >= 0);
  assert(html.indexOf('id="diagConclusion"') >= 0);
  assert(html.indexOf('data-v="180"') >= 0);
  assert(ui.indexOf('function startQuickDiag') >= 0);
  assert(ui.indexOf('A.explainReport(r)') >= 0);
  assert(css.indexOf('/* ---- QUICK DIAG v1 (isolated rollback layer) ---- */') >= 0);
});

console.log('QUICK DIAG: PASS ' + pass + ' / FAIL ' + fail + '\n');
process.exit(fail ? 1 : 0);
