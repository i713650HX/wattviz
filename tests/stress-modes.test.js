'use strict';
// WattViz stress-mode tests - pure Node, no Electron/GUI and no real stress run.
// Run: node tests/stress-modes.test.js
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const {
  StressManager, CPU_WORKER_CODE, FPU_WORKER_CODE, MEM_WORKER_CODE, CACHE_WORKER_CODE
} = require('../stress-manager');

const ALL_CODES = { CPU_WORKER_CODE, FPU_WORKER_CODE, MEM_WORKER_CODE, CACHE_WORKER_CODE };

test('worker code constants are non-empty eval strings without message flooding', () => {
  for (const [name, code] of Object.entries(ALL_CODES)) {
    assert.strictEqual(typeof code, 'string', name + ' is a string');
    assert(code.trim().length > 0, name + ' is non-empty');
    // The infinite loop alone keeps a worker alive; no postMessage calls.
    assert(!/postMessage\s*\(/.test(code), name + ' does not call postMessage');
  }
  assert(/Math\.(sin|cos|sqrt)/.test(FPU_WORKER_CODE), 'FPU mixes floating-point intrinsics');
  assert(/globalThis/.test(FPU_WORKER_CODE), 'FPU result escapes the JIT via a global');
  assert(/BigInt64Array|Buffer\.alloc/.test(MEM_WORKER_CODE), 'MEM allocates a typed buffer');
  assert(/try\s*\{/.test(MEM_WORKER_CODE) && /catch\s*\(/.test(MEM_WORKER_CODE), 'MEM guards allocation failure');
  assert(/Int32Array/.test(CACHE_WORKER_CODE), 'CACHE uses a small hot array');
});

test('default loads expose all six switches as false', () => {
  assert.deepStrictEqual(new StressManager().loads, {
    dgpu: false, igpu: false, cpu: false, fpu: false, mem: false, cache: false
  });
});

test('start() rejects an explicitly empty mode without spawning anything', async () => {
  const m = new StressManager();
  const r = await m.start(
    { dgpu: false, igpu: false, cpu: false, fpu: false, mem: false, cache: false }, 1, 88
  );
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'no load selected');
  assert.strictEqual(m.running, false);
});

test('start() rejects a missing mode object', async () => {
  const m = new StressManager();
  const r = await m.start(undefined, 1, 88);
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.error, 'no load selected');
});

test('start() parses all six flags and wires the three new sub-loads (static)', () => {
  const src = fs.readFileSync(require.resolve('../stress-manager'), 'utf8');
  for (const flag of ['fpu', 'mem', 'cache']) {
    assert(src.includes('this.loads.' + flag), flag + ' flag parsed from mode');
    const method = 'start' + flag.charAt(0).toUpperCase() + flag.slice(1);
    // Starters now take a shared per-group worker budget argument.
    assert(new RegExp('this\\.' + method + '\\([^)]*\\)').test(src), method + ' wired into start()');
    assert(src.includes(method + '(count) {'), method + ' is implemented');
  }
  for (const arr of ['fpuWorkers', 'memWorkers', 'cacheWorkers']) {
    assert(src.includes('this.' + arr), arr + ' is tracked');
    assert(src.includes('this.' + arr + ' = []'), arr + ' is cleared on stopAll()');
  }
});

test('buildReport passes the new load flags through in mode', () => {
  const m = new StressManager();
  m.loads = { dgpu: false, igpu: false, cpu: true, fpu: true, mem: true, cache: true };
  m.stopReason = 'duration completed';
  m.tempCeiling = 88;
  for (let i = 0; i < 6; i++) {
    m.samples.push({
      t: i, gpuW: 100, gpuTemp: 70, gpuUtil: 100, gpuClock: 2000,
      cpuLoad: 100, cpuTemp: 65, cpuTempSrc: 'WMI',
      whole: 180, wholeLow: 150, wholeHigh: 210, wholeTier: 'estimated', ac: true
    });
  }
  const report = m.buildReport();
  assert(report && !report.error, 'report built from legal samples');
  assert.strictEqual(report.mode.fpu, true);
  assert.strictEqual(report.mode.mem, true);
  assert.strictEqual(report.mode.cache, true);
  assert.strictEqual(report.mode.cpu, true);
  assert.strictEqual(report.mode.dgpu, false);
  assert.strictEqual(report.mode.igpu, false);
  assert(report.energy && Number.isFinite(report.energy.wh), 'energy integrated without throwing');
});

test('CPU-side loads share one core budget (no worker explosion)', () => {
  const src = require('node:fs').readFileSync(require('node:path').join(__dirname, '..', 'stress-manager.js'), 'utf8');
  // The four groups must derive a shared per-group count from the enabled set,
  // and pass it to each starter - not spawn (n-2) workers independently.
  assert(/cpuGroups\s*=\s*\['cpu',\s*'fpu',\s*'mem',\s*'cache'\]/.test(src),
    'start() computes the enabled CPU-side group list');
  assert(/perGroup\s*=\s*Math\.max\(1,\s*Math\.floor\(spare\s*\/\s*Math\.max\(1,\s*cpuGroups\.length\)\)\)/.test(src),
    'per-group budget divides spare cores by enabled group count');
  assert(/startCpu\(perGroup\)/.test(src) && /startFpu\(perGroup\)/.test(src) &&
         /startMem\(perGroup\)/.test(src) && /startCache\(perGroup\)/.test(src),
    'each CPU-side starter receives the shared budget');
  // Starters must honour the passed count.
  for (const name of ['startCpu', 'startFpu', 'startMem', 'startCache']) {
    const at = src.indexOf(name + '(count) {');
    assert(at >= 0, name + ' accepts a count argument');
    const body = src.slice(at, at + 1000);
    assert(body.indexOf('Number(count)') >= 0, name + ' honours the count argument');
  }
});
