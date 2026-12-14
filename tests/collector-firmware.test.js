'use strict';
// Tests for firmware CPU power, per-process power share, and RAPL-in-estimate.
// Pure Node, no Electron / no hardware required.
const assert = require('assert');
const C = require('../collector');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

console.log('\n=== cpuPackagePower (firmware RAPL reading) ===');

test('returns null with no source (no LHM/OHM running)', () => {
  assert.strictEqual(C.cpuPackagePower({ cpu_pkg_w: 45, cpu_pkg_src: '' }), null);
});

test('returns null for implausible wattage', () => {
  assert.strictEqual(C.cpuPackagePower({ cpu_pkg_w: 900, cpu_pkg_src: 'LHM/RAPL' }), null);
  assert.strictEqual(C.cpuPackagePower({ cpu_pkg_w: -5, cpu_pkg_src: 'LHM/RAPL' }), null);
});

test('accepts a real firmware reading with source', () => {
  const r = C.cpuPackagePower({ cpu_pkg_w: 42.36, cpu_pkg_src: 'LibreHardwareMonitor/RAPL' });
  assert(r && r.tier === 'firmware');
  assert.strictEqual(r.w, 42.4);
  assert(/RAPL/.test(r.source));
});

console.log('\n=== estimateComponents uses firmware CPU when present ===');

test('firmware CPU reading replaces the model and is flagged measured', () => {
  const sys = { ac_online: true, batt_present: true, cpu_load: 100, cpu_cores: 8,
    cpu_threads: 16, cpu_pkg_w: 30, cpu_pkg_src: 'LHM/RAPL' };
  const e = C.estimateComponents(sys, { powerDrawW: 100 }, true);
  assert.strictEqual(e.breakdown.cpuW, 30);
  assert.strictEqual(e.breakdown.cpuMeasured, true);
  assert(/RAPL/.test(e.breakdown.cpuSource));
  // Total estimate sits above the component sum baseline and carries a band.
  assert(e.low < e.value && e.value < e.high);
});

test('without firmware source CPU stays a labelled model', () => {
  const sys = { ac_online: true, batt_present: true, cpu_load: 100, cpu_cores: 8, cpu_threads: 16 };
  const e = C.estimateComponents(sys, { powerDrawW: 100 }, true);
  assert.strictEqual(e.breakdown.cpuMeasured, false);
  assert.strictEqual(e.breakdown.cpuSource, 'model');
});

console.log('\n=== processShare (CPU-time distribution, share estimate) ===');

test('distributes whole watts by CPU time delta', () => {
  const before = [{ pid: 1, name: 'a', cpuMs: 100 }, { pid: 2, name: 'b', cpuMs: 100 }];
  const after = [{ pid: 1, name: 'a', cpuMs: 300 }, { pid: 2, name: 'b', cpuMs: 200 }];
  const r = C.processShare(before, after, 100, 8);
  assert.strictEqual(r.tier, 'share-estimate');
  assert.strictEqual(r.rows.length, 2);
  // pid1 used 200ms of 300ms total -> ~66.7W
  assert(Math.abs(r.rows[0].shareW - 66.7) < 0.2);
  assert(Math.abs(r.rows[0].sharePct - 66.7) < 0.2);
  assert.strictEqual(r.rows[0].pid, 1);
});

test('ignores processes with no CPU delta and sorts descending', () => {
  const before = [{ pid: 1, name: 'idle', cpuMs: 500 }, { pid: 2, name: 'busy', cpuMs: 0 }];
  const after = [{ pid: 1, name: 'idle', cpuMs: 500 }, { pid: 2, name: 'busy', cpuMs: 50 }];
  const r = C.processShare(before, after, 50, 8);
  assert.strictEqual(r.rows.length, 1);
  assert.strictEqual(r.rows[0].pid, 2);
});

test('first call with no baseline asks user to refresh again', () => {
  const r = C.processShare(null, [{ pid: 1, name: 'x', cpuMs: 10 }], 50, 8);
  assert.strictEqual(r.rows.length, 0);
  assert(/再次点击/.test(r.note));
});

test('respects topN and refuses non-positive whole watts', () => {
  const before = [{ pid: 1, name: 'x', cpuMs: 0 }, { pid: 2, name: 'y', cpuMs: 0 }];
  const after = [{ pid: 1, name: 'x', cpuMs: 10 }, { pid: 2, name: 'y', cpuMs: 10 }];
  const r = C.processShare(before, after, 50, 1);
  assert.strictEqual(r.rows.length, 1);
  const bad = C.processShare(before, after, 0, 8);
  assert.strictEqual(bad.rows.length, 0);
  assert(/不可用/.test(bad.note));
});

test('note explicitly says share estimate is not independent measurement', () => {
  const r = C.processShare([{ pid: 1, name: 'x', cpuMs: 0 }], [{ pid: 1, name: 'x', cpuMs: 10 }], 20, 8);
  assert(/非独立实测/.test(r.note));
});

console.log('\ncollector-firmware: PASS ' + pass + ' / FAIL ' + fail + '\n');
process.exit(fail ? 1 : 0);
