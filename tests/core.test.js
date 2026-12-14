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

test('AC + GPU: auto-falls back to labelled ESTIMATE with a range', () => {
  const r = estimateWhole(
    { ac_online: true, batt_present: true, cpu_load: 100, cpu_cores: 8, cpu_threads: 16, discharge_rate_mw: 0 },
    { powerDrawW: 92.1 }
  );
  assert.strictEqual(r.tier, 'estimated');
  assert(r.value > 0, 'has a number');
  assert(r.low < r.value && r.high > r.value, 'range brackets the value');
  assert(/估算/.test(r.note) && /非实测/.test(r.note), 'explicitly labelled as estimate');
  assert(r.breakdown && r.breakdown.gpuW === 92.1, 'breakdown exposes measured GPU part');
});

test('AC estimate scales with GPU load (idle < full)', () => {
  const idle = estimateWhole({ ac_online: true, cpu_load: 5, cpu_cores: 8 }, { powerDrawW: 8 });
  const full = estimateWhole({ ac_online: true, cpu_load: 100, cpu_cores: 8 }, { powerDrawW: 300 });
  assert(idle.value < full.value, 'idle estimate < full estimate');
  assert.strictEqual(idle.tier, 'estimated');
  assert.strictEqual(full.tier, 'estimated');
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

test('AC with no GPU but CPU load: estimate from CPU + platform', () => {
  const r = estimateWhole({ ac_online: true, cpu_load: 20, cpu_cores: 4 }, null);
  assert.strictEqual(r.tier, 'estimated');
  assert(r.value > 0);
  assert.strictEqual(r.breakdown.gpuW, 0);
});

test('charging power is NOT used as the estimate value', () => {
  // Charge rate is power INTO the battery; the estimate must come from the
  // component model, never from the 34 W charge rate.
  const r = estimateWhole(
    { ac_online: true, batt_present: true, cpu_load: 30, cpu_cores: 4, charge_rate_mw: 34000, discharge_rate_mw: 0 },
    { powerDrawW: 30 }
  );
  assert.strictEqual(r.tier, 'estimated');
  assert(Math.abs(r.value - 34) > 1, 'estimate is not the 34 W charge rate');
});

test('no sensor and no signal at all: unavailable, no invented number', () => {
  const r = estimateWhole({ ac_online: false, batt_present: false, cpu_load: 0, discharge_rate_mw: 0 }, null);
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

test('no exact samples -> buildReport falls back to estimated and labels it', () => {
  const samples = [];
  for (let i = 0; i < 10; i++) {
    samples.push({ t: i, gpuW: 60, gpuTemp: 70, gpuClock: 2100, cpuLoad: 100,
      whole: 150, wholeLow: 120, wholeHigh: 190, wholeTier: 'estimated', ac: true });
  }
  const r = managerWith(samples).buildReport();
  assert.strictEqual(r.power.wholeTier, 'estimated');
  assert(Math.abs(r.power.wholeSteady - 150) < 0.01);
  assert(r.power.wholeLow != null && r.power.wholeHigh != null, 'range carried');
});

test('exact samples win over estimated when both present', () => {
  const samples = [];
  for (let i = 0; i < 5; i++) {
    samples.push({ t: i, gpuW: 50, gpuTemp: 70, gpuClock: 2000, cpuLoad: 100,
      whole: 200, wholeTier: 'estimated', ac: true });
  }
  for (let i = 5; i < 10; i++) samples.push(s(i, 50, 72, 2100, 143, 'exact'));
  const r = managerWith(samples).buildReport();
  assert.strictEqual(r.power.wholeTier, 'exact');
  assert(Math.abs(r.power.wholeSteady - 143) < 0.01);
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
