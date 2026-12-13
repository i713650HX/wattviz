'use strict';
// WattViz core logic tests - pure Node, no Electron/GUI required.
// Run: node tests/core.test.js
const assert = require('assert');
const { estimateWhole } = require('../collector');
const { StressManager } = require('../stress-manager');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

console.log('\n=== estimateWhole ===');

test('AC + GPU: NO estimate - unavailable, no fabricated number', () => {
  const r = estimateWhole(
    { ac_online: true, batt_present: true, cpu_load: 100, discharge_rate_mw: 0 },
    { powerDrawW: 92.1 }
  );
  assert.strictEqual(r.tier, 'unavailable');
  assert.strictEqual(r.value, null);
  assert.strictEqual(r.low, null);
  assert.strictEqual(r.high, null);
  assert(/插电/.test(r.note), 'explains why no reading on AC');
});

test('AC never produces a number regardless of GPU load', () => {
  const idle = estimateWhole({ ac_online: true, cpu_load: 5 }, { powerDrawW: 8 });
  const full = estimateWhole({ ac_online: true, cpu_load: 100 }, { powerDrawW: 300 });
  assert.strictEqual(idle.value, null);
  assert.strictEqual(full.value, null);
  assert.strictEqual(idle.tier, 'unavailable');
  assert.strictEqual(full.tier, 'unavailable');
});

test('battery discharge: exact reading, low=high=value', () => {
  const r = estimateWhole(
    { ac_online: false, batt_present: true, cpu_load: 50, discharge_rate_mw: 143000 },
    { powerDrawW: 92 }
  );
  assert.strictEqual(r.tier, 'exact');
  assert.strictEqual(r.value, 143);
  assert.strictEqual(r.low, r.value);
  assert.strictEqual(r.high, r.value);
});

test('AC with no GPU: unavailable, no fabricated number', () => {
  const r = estimateWhole({ ac_online: true, cpu_load: 20 }, null);
  assert.strictEqual(r.tier, 'unavailable');
  assert.strictEqual(r.value, null);
  assert.strictEqual(r.low, null);
});

test('charging is NOT reported as whole-system consumption', () => {
  // Charge rate is power INTO the battery, not total system draw.
  const r = estimateWhole(
    { ac_online: true, batt_present: true, charge_rate_mw: 34000, discharge_rate_mw: 0 },
    { powerDrawW: 30 }
  );
  assert.strictEqual(r.tier, 'unavailable');
  assert.strictEqual(r.value, null);
});

test('handles null/garbage sys without throwing', () => {
  assert.doesNotThrow(() => estimateWhole(null, null));
  const r = estimateWhole({ ac_online: 'yes', cpu_load: 'abc' }, { powerDrawW: 'NaN' });
  assert.strictEqual(r.tier, 'unavailable');
  assert.strictEqual(r.value, null);
});

console.log('\n=== buildReport ===');

// Helper: build a manager with injected samples, no workers spawned.
function managerWith(samples, stopReason) {
  const m = new StressManager({});
  m.samples = samples;
  m.stopReason = stopReason || 'duration completed';
  m.loads = { dgpu: true, igpu: false, cpu: false };
  return m;
}
function s(t, gpuW, gpuTemp, gpuClock, whole, tier) {
  const exact = tier === 'exact';
  return { t, gpuW, gpuTemp, gpuUtil: 100, gpuClock, cpuLoad: 100,
    whole: exact ? whole : null, wholeTier: tier, ac: !exact };
}

test('buildReport with no samples returns error object', () => {
  const r = managerWith([]).buildReport();
  assert(r.error);
});

test('steady state uses last 60% of samples', () => {
  // 10 samples: first 4 low, last 6 high -> gpuSteady should be near high.
  const samples = [];
  for (let i = 0; i < 4; i++) samples.push(s(i, 10, 50, 1000, 30, 'unavailable'));
  for (let i = 4; i < 10; i++) samples.push(s(i, 100, 80, 2500, 180, 'unavailable'));
  const r = managerWith(samples).buildReport();
  assert(Math.abs(r.power.gpuSteady - 100) < 1, 'gpuSteady ~100: ' + r.power.gpuSteady);
});

test('NO estimate: unavailable whole never produces a number, even mid-test', () => {
  const samples = [];
  for (let i = 0; i < 10; i++) samples.push(s(i, 50, 72, 2100, null, 'unavailable'));
  const r = managerWith(samples).buildReport();
  assert.strictEqual(r.power.wholeTier, 'unavailable');
  assert.strictEqual(r.power.wholeSteady, null);
  assert.strictEqual(r.power.wholePeak, null);
});

test('exact tier -> whole steady/peak come only from real readings', () => {
  const samples = [];
  for (let i = 0; i < 3; i++) samples.push(s(i, 50, 70, 2000, null, 'unavailable'));
  for (let i = 3; i < 10; i++) samples.push(s(i, 50, 72, 2100, 143, 'exact'));
  const r = managerWith(samples).buildReport();
  assert.strictEqual(r.power.wholeTier, 'exact');
  assert(Math.abs(r.power.wholeSteady - 143) < 0.01, 'wholeSteady = 143 exact');
  assert.strictEqual(r.power.wholePeak, 143);
});

test('verdict: thermal limited when steady near ceiling', () => {
  const m = managerWith([]);
  m.tempCeiling = 88;
  assert(/Thermal/.test(m.verdict(0, 87)));
  assert(/Power\/thermal/.test(m.verdict(20, 70)));
  assert(/Stable/.test(m.verdict(1, 70)));
});

test('clock drop percentage computed from peak to steady', () => {
  const samples = [];
  for (let i = 0; i < 4; i++) samples.push(s(i, 50, 70, 2730, 130, 'unavailable'));
  for (let i = 4; i < 10; i++) samples.push(s(i, 50, 75, 2400, 130, 'unavailable'));
  const r = managerWith(samples).buildReport();
  assert(r.clock.dropPct > 10 && r.clock.dropPct < 13, 'drop ~12%: ' + r.clock.dropPct);
});

console.log('\n=== worker lifecycle (BUGFIX: crash detection) ===');

test('finish() emits terminal state with report and stops run', () => {
  const states = [];
  const m = new StressManager({ onState: (s) => states.push(s) });
  m.running = true;
  m.loads = { dgpu: true, igpu: false, cpu: false };
  m.startAt = Date.now() - 5000;
  m.samples = [s(1, 50, 70, 2000, 130, 'unavailable'), s(5, 50, 72, 2100, 132, 'unavailable')];
  m.stopAll = () => {}; // avoid taskkill side effects
  m.finish('cuda worker stopped unexpectedly (code=9)');
  assert.strictEqual(m.running, false, 'manager stopped');
  const terminal = states.find((x) => x.running === false && x.report);
  assert(terminal, 'terminal state with report emitted');
  assert(/unexpectedly/.test(terminal.reason), 'crash reason carried to UI');
});

test('finish() is idempotent - second call does nothing', () => {
  const states = [];
  const m = new StressManager({ onState: (s) => states.push(s) });
  m.running = true;
  m.samples = [s(1, 50, 70, 2000, 130, 'unavailable')];
  m.stopAll = () => {};
  m.finish('first');
  const n = states.length;
  m.finish('second');
  assert.strictEqual(states.length, n, 'no duplicate terminal states');
});

test('exit handler source guards on this.running (static check)', () => {
  // The exit callback is registered inside startDgpu() and can't be unit-fired
  // without spawning a real process. Verify the guard is present in source.
  const fs = require('fs');
  const src = fs.readFileSync(require.resolve('../stress-manager'), 'utf8');
  assert(/this\.cudaProc\.on\('exit'/.test(src), 'exit handler registered');
  const block = src.slice(src.indexOf("this.cudaProc.on('exit'"), src.indexOf("this.cudaProc.on('exit'") + 1200);
  assert(/this\.running/.test(block), 'guards on running before finish');
  assert(/this\.finish\('cuda worker stopped unexpectedly/.test(block), 'calls finish with crash reason');
  assert(/safety timer/.test(block), 'handles clean worker safety-timer exit separately');
});

console.log('\n=== summary ===');
console.log('PASS ' + pass + ' / FAIL ' + fail);
process.exit(fail ? 1 : 0);
