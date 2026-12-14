'use strict';
// WattViz stress-test engine.
// Manages six independent loads (the original three plus three sub-loads):
//   dgpu  - compiled cuda-worker.exe (PTX FMA kernel, full NVIDIA GPU load)
//   igpu  - a hidden BrowserWindow running a heavy WebGL shader
//   cpu   - worker_threads doing integer math on all logical cores
//   fpu   - worker_threads doing floating-point math on all logical cores
//   mem   - worker_threads chasing pointers in a bounded 64 MB buffer
//   cache - worker_threads hammering a small L1/L2-sized array
// Samples power/thermal/frequency during the run and builds a report.
// Safety: auto-stop when temperature exceeds a configurable ceiling.
// All text is ASCII-only (Windows console safe).

const { spawn, spawnSync } = require('child_process');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const collector = require('./collector');
const analytics = require('./analytics');

function log(...a) { console.log('[WattViz:stress]', ...a); }

const SYSTEM32 = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32';
function sysTaskkill() {
  const p = path.join(SYSTEM32, 'taskkill.exe');
  try { if (fs.existsSync(p)) return p; } catch (_) {}
  return 'taskkill';
}

const CPU_WORKER_CODE = `
const { workerData } = require('worker_threads');
let x = workerData.seed >>> 0 || 12345;
let acc = 0;
// Tight integer loop: keeps one logical core at 100%.
// BUGFIX: do NOT postMessage every iteration - with n-1 workers that floods
// the main process with hundreds of messages/sec, starving Electron's script
// execution (Failed to CompileAndCall electron script) and the PS collector.
// The infinite loop alone keeps the worker alive; no messages are needed.
for (;;) {
  for (let i = 0; i < 2000000; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    acc ^= x >>> 7;
  }
}
`;

// Floating-point pipeline stress. sin/cos/sqrt are mixed so the JIT cannot
// fold the loop away. The result is accumulated into a global and read back
// on the next outer pass, forcing the math to stay live.
const FPU_WORKER_CODE = `
let acc = globalThis.__fpuAcc || 0.12345;
for (;;) {
  for (let i = 0; i < 1000000; i++) {
    acc = Math.sin(acc) + Math.cos(acc * 0.5) + Math.sqrt(Math.abs(acc) + 1);
  }
  globalThis.__fpuAcc = acc;
  acc = globalThis.__fpuAcc;
}
`;

// Memory bandwidth/latency stress. A bounded buffer (64 MB per worker by
// default) is linked into a pseudo-random pointer chain using an odd stride;
// each read depends on the previous one, which defeats the hardware
// prefetcher. Allocation failure leaves the worker idle until terminate()
// rather than crashing the worker or the main process.
const MEM_WORKER_CODE = `
const { workerData } = require('worker_threads');
const mb = Math.max(1, Math.min(Number(workerData && workerData.mb) || 64, 256));
try {
  const array = new BigInt64Array(Math.floor(mb * 1024 * 1024 / 8));
  const n = array.length;
  // Odd stride is coprime with 2^23, so the chain visits every slot once.
  const stride = n > 2 ? (Math.floor(n / 2) | 1) : 1;
  for (let i = 0; i < n; i++) array[i] = BigInt((i + stride) % n);
  let idx = 0n;
  let sink = 0n;
  for (;;) {
    for (let k = 0; k < 65536; k++) {
      const at = Number(idx);
      const next = array[at];
      array[at] = next;
      idx = next;
      sink ^= next;
    }
    globalThis.__memSink = sink;
  }
} catch (_) {
  // Out of memory: stay alive but idle; main process terminates us later.
  setInterval(() => {}, 1000);
}
`;

// Cache stress. A small hot array (32K elements / 128 KB) stays resident in
// L1/L2, so repeated read-modify-write cycles generate cache-level pressure
// with no main-memory traffic - the contrast to MEM_WORKER_CODE.
const CACHE_WORKER_CODE = `
const arr = new Int32Array(32768);
for (let i = 0; i < arr.length; i++) arr[i] = i | 1;
let acc = 0;
let v = 0;
for (;;) {
  for (let i = 0; i < arr.length; i++) {
    v = arr[i] + 1;
    arr[i] = v;
    acc = (acc + v) | 0;
  }
  globalThis.__cacheAcc = acc;
}
`;

class StressManager {
  constructor(opts = {}) {
    this.onSample = opts.onSample || (() => {});
    this.onState = opts.onState || (() => {});
    this.running = false;
    this.loads = { dgpu: false, igpu: false, cpu: false, fpu: false, mem: false, cache: false };
    this.duration = 0;
    this.tempCeiling = 88;
    this.startAt = 0;
    this.timer = null;
    this.cudaProc = null;
    this.cpuWorkers = [];
    this.fpuWorkers = [];
    this.memWorkers = [];
    this.cacheWorkers = [];
    this.igpuWindow = null;
    this.samples = [];
    this.stopReason = '';
    this.workerPath = opts.workerPath || '';
    this.failCount = 0;
    this.collectInFlight = false;
    this.stopRequested = false;
  }

  // mode: { dgpu, igpu, cpu, fpu, mem, cache }, duration seconds, tempCeiling C
  async start(mode, duration, tempCeiling) {
    if (this.running) return { ok: false, error: 'already running' };
    // BUGFIX: IPC callers can omit opts entirely; never dereference undefined.
    const m = mode && typeof mode === 'object' ? mode : {};
    this.loads = {
      dgpu: !!m.dgpu, igpu: !!m.igpu, cpu: !!m.cpu,
      fpu: !!m.fpu, mem: !!m.mem, cache: !!m.cache
    };
    const any = this.loads.dgpu || this.loads.igpu || this.loads.cpu ||
      this.loads.fpu || this.loads.mem || this.loads.cache;
    if (!any) {
      return { ok: false, error: 'no load selected' };
    }
    this.duration = Math.max(1, Number(duration) || 30);
    this.tempCeiling = Math.max(50, Number(tempCeiling) || 88);
    this.samples = [];
    this.stopReason = '';
    this.failCount = 0;
    this.stopRequested = false;
    this.collectInFlight = false;
    this.running = true;
    this.startAt = Date.now();

    const started = [];
    try {
      if (this.loads.dgpu) {
        // The worker's own timer is only a safety net for the case where the
        // parent dies. It must run MUCH longer than the test duration: under a
        // full three-way load (CUDA + iGPU WebGL + all CPU cores), a single
        // PowerShell sample can take 10+ seconds, so duration+3 used to fire
        // mid-run and was misreported as a crash. kill()/stopAll() remain the
        // real stop path; this is just a generous backstop.
        const safety = Math.max(this.duration * 2 + 30, 60);
        const r = this.startDgpu(safety);
        if (!r.ok) throw new Error(r.error);
        started.push('dgpu');
      }
      // BUGFIX: the four CPU-side loads must SHARE one core budget. Giving
      // each group (n-2) workers meant a 20-thread machine with all four
      // checked spawned 72 workers, starving the PowerShell/nvidia-smi
      // collector -> sampling stalled and reports became meaningless. Split
      // the spare cores across whichever CPU-side groups are enabled.
      const cpuGroups = ['cpu', 'fpu', 'mem', 'cache'].filter((k) => this.loads[k]);
      const totalCores = Math.max(1, (require('os').cpus() || [{}]).length);
      const spare = totalCores > 2 ? totalCores - 2 : 1;
      const perGroup = Math.max(1, Math.floor(spare / Math.max(1, cpuGroups.length)));
      if (this.loads.cpu) { this.startCpu(perGroup); started.push('cpu'); }
      if (this.loads.fpu) { this.startFpu(perGroup); started.push('fpu'); }
      if (this.loads.mem) { this.startMem(perGroup); started.push('mem'); }
      if (this.loads.cache) { this.startCache(perGroup); started.push('cache'); }
      if (this.loads.igpu) { this.startIgpu(); started.push('igpu'); }
    } catch (e) {
      // BUGFIX: set running=false BEFORE stopAll(). Otherwise killing an already
      // spawned CUDA worker fires its 'exit' handler while running is still
      // true, which misreports it as a crash and emits a bogus report/state.
      this.running = false;
      this.stopAll();
      return { ok: false, error: e.message };
    }
    // A CUDA worker that died during startup already called finish(); never
    // override that with a "running" state or the UI will show stale controls.
    if (!this.running) return { ok: false, error: 'worker failed during startup' };

    this.onState({ running: true, started, mode: this.loads, duration: this.duration });
    // Recursive scheduling: wait for each (slow, PowerShell-based) sample to
    // finish before queuing the next. A plain setInterval piles up overlapping
    // collectAll() calls, which starve under full CPU load.
    this.sampleOnce();
    return { ok: true, started };
  }

  startDgpu(duration) {
    if (!this.workerPath || !fs.existsSync(this.workerPath)) {
      return { ok: false, error: 'cuda worker not found: ' + this.workerPath };
    }
    // Strip Electron-injected env vars from the child so the standalone
    // worker starts in a clean environment (ELECTRON_RUN_AS_NODE etc.).
    const env = { ...process.env };
    Object.keys(env).forEach((k) => {
      if (/^ELECTRON_/i.test(k) || /^NODE_/i.test(k)) delete env[k];
    });
    // Worker self-terminates at duration+3s as a safety net (e.g. app crash).
    this.cudaProc = spawn(this.workerPath, [String(Math.max(1, duration || 0))], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env, cwd: path.dirname(this.workerPath) });
    // Keep only a bounded tail of worker output for crash diagnostics. An
    // unbounded string grows every tick and leaks memory on long stress runs.
    let lastOut = '';
    const keepTail = (chunk) => {
      lastOut = (lastOut + chunk.toString().slice(0, 200)).slice(-2000);
    };
    this.cudaProc.stdout.on('data', (b) => { keepTail(b); log('cuda out:', b.toString().trim().slice(0, 200)); });
    this.cudaProc.stderr.on('data', (b) => { keepTail(b); log('cuda err:', b.toString().trim().slice(0, 200)); });
    this.cudaProc.on('error', (e) => {
      this.stopReason = 'cuda error: ' + e.message;
      // BUGFIX: a spawn error means no load ever started. Fail the run instead
      // of silently continuing with a dead worker and a misleading report.
      if (this.running && this.loads.dgpu) this.finish('cuda worker failed to start: ' + e.message);
    });
    this.cudaProc.on('exit', (code) => {
      // Expected: we called stopAll() (finishing) and killed the worker, or the
      // worker self-terminated after its safety timer. Both happen while
      // !running. An exit while still running means the worker died early.
      let completed = false;
      try { completed = /"done"\s*:/.test(lastOut) && Number(code) === 0; } catch (_) {}
      if (this.running && completed) {
        // Worker finished its (long) safety timer before the test ended: this
        // is not a crash. End cleanly so samples already collected are kept.
        log('cuda worker safety timer reached, ending run cleanly');
        this.finish('duration completed (worker safety timer)');
      } else if (this.running) {
        log('cuda worker exited unexpectedly (code=' + code + '), ending run; out=' + lastOut.slice(0, 160));
        this.finish('cuda worker stopped unexpectedly (code=' + code + ')');
      } else {
        this.onState({ note: 'cuda worker exit code=' + code + ' out=' + lastOut.slice(0, 160) });
      }
    });
    log('cuda worker spawned:', this.workerPath, 'pid', this.cudaProc.pid);
    return { ok: true };
  }

  startCpu(count) {
    const n = Math.max(1, (require('os').cpus() || [{}]).length);
    // Leave two logical cores free so the PowerShell collector and nvidia-smi
    // can still be spawned under load. One core was not enough: spawn() failed
    // with ERROR_ACCESS_DENIED / exit 5 when all-but-one cores were busy.
    // `count` is the shared per-group budget computed in start(); when called
    // directly (tests) fall back to the whole spare budget.
    const usable = Math.max(1, Number(count) || (n > 2 ? n - 2 : 1));
    for (let i = 0; i < usable; i++) {
      try {
        const w = new Worker(CPU_WORKER_CODE, { eval: true, workerData: { seed: 12345 + i } });
        w.on('error', () => {});
        this.cpuWorkers.push(w);
      } catch (_) {}
    }
  }

  // Shared core budget with cpu: leave two logical cores for the collector
  // and nvidia-smi. Same loop shape as startCpu(), no postMessage flooding.
  startFpu(count) {
    const n = Math.max(1, (require('os').cpus() || [{}]).length);
    const usable = Math.max(1, Number(count) || (n > 2 ? n - 2 : 1));
    for (let i = 0; i < usable; i++) {
      try {
        const w = new Worker(FPU_WORKER_CODE, { eval: true });
        w.on('error', () => {});
        this.fpuWorkers.push(w);
      } catch (_) {}
    }
  }

  // Memory load is capped to avoid OOM: 64 MB per worker, at most 8 workers.
  startMem(count) {
    const n = Math.max(1, (require('os').cpus() || [{}]).length);
    const usable = Math.max(1, Math.min(Number(count) || (n > 2 ? n - 2 : 1), 8));
    for (let i = 0; i < usable; i++) {
      try {
        const w = new Worker(MEM_WORKER_CODE, { eval: true, workerData: { mb: 64 } });
        w.on('error', () => {});
        this.memWorkers.push(w);
      } catch (_) {}
    }
  }

  startCache(count) {
    const n = Math.max(1, (require('os').cpus() || [{}]).length);
    const usable = Math.max(1, Number(count) || (n > 2 ? n - 2 : 1));
    for (let i = 0; i < usable; i++) {
      try {
        const w = new Worker(CACHE_WORKER_CODE, { eval: true });
        w.on('error', () => {});
        this.cacheWorkers.push(w);
      } catch (_) {}
    }
  }

  startIgpu() {
    // Created by main.js which owns BrowserWindow; signal via callback.
    if (this.onIgpuRequest) this.onIgpuRequest(true);
  }

  async sampleOnce() {
    if (!this.running || this.stopRequested) return;
    const elapsed = (Date.now() - this.startAt) / 1000;
    let d;
    this.collectInFlight = true;
    try {
      d = await collector.collectAll();
      this.failCount = 0;
    } catch (e) {
      // BUGFIX: a permanently broken collector used to schedule endlessly and
      // left the loads running with an empty report. Fail the run after 3
      // consecutive collector errors instead of spinning forever.
      this.failCount++;
      this.collectInFlight = false;
      this.onState({ note: 'collect failed (' + this.failCount + '/3): ' + (e && e.message) });
      if (this.failCount >= 3) {
        this.finish('采集连续失败，已自动停止负载');
        return;
      }
      if (this.stopRequested) { this.finish('user stopped'); return; }
      this.scheduleNext();
      return;
    }
    this.collectInFlight = false;
    // A stop request arrived while this sample was being collected. Keep the
    // completed sample in the report instead of throwing it away - short runs
    // used to produce an empty "no samples" report for exactly this reason.
    if (!this.running) return;
    const gpuW = d.gpu ? Number(d.gpu.powerDrawW) || 0 : 0;
    const gpuTemp = d.gpu ? Number(d.gpu.tempC) || 0 : 0;
    const gpuUtil = d.gpu ? Number(d.gpu.utilGpu) || 0 : 0;
    const gpuClock = d.gpu ? Number(d.gpu.clockSmMHz) || 0 : 0;
    const cpuLoad = Number(d.sys.cpu_load) || 0;
    const cpuTemp = Number(d.sys.cpu_temp_c) || 0;
    const cpuTempSrc = String(d.sys.cpu_temp_src || '');
    const ac = d.sys.ac_online === true;
    // Whole-system power: exact reading first, else component-sum estimate.
    // Carry the whole band so energy integration can use the estimate range.
    const wp = collector.wholePower(d.sys, d.gpu);
    const whole = wp.value;
    const wholeTier = wp.tier;
    const rec = {
      t: +elapsed.toFixed(1), gpuW, gpuTemp, gpuUtil, gpuClock, cpuLoad,
      cpuTemp, cpuTempSrc,
      whole, wholeLow: wp.low, wholeHigh: wp.high, wholeTier, ac
    };
    this.samples.push(rec);
    this.onSample(rec);
    if (this.stopRequested) { this.finish('user stopped'); return; }

    // Safety: temperature ceiling. Use the highest TRUSTED sensor reading
    // (GPU, or CPU when a real CPU sensor exists). On machines with no CPU
    // temperature sensor, GPU temp is the only available guard - that is
    // recorded in the report so it is never mistaken for full coverage.
    const eff = analytics.effectiveTemp({ gpuTemp, cpuTemp, cpuTempSrc });
    if (eff.c > 0 && eff.c >= this.tempCeiling) {
      this.finish('temperature ceiling reached (' + eff.source + ' ' + eff.c.toFixed(0) + ' C)');
      return;
    }
    // Duration reached.
    if (this.duration > 0 && elapsed >= this.duration) {
      this.finish('duration completed');
      return;
    }
    this.scheduleNext();
  }

  scheduleNext() {
    if (!this.running || this.stopRequested) return;
    this.timer = setTimeout(() => this.sampleOnce(), 1000);
  }

  finish(reason) {
    if (!this.running) return;
    this.stopReason = reason || 'stopped';
    this.running = false;
    this.collectInFlight = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    this.stopAll();
    const report = this.buildReport();
    this.onState({ running: false, reason: this.stopReason, report });
  }

  stopAll() {
    if (this.cudaProc) {
      // PyInstaller onefile runs a parent + child; kill() only ends the parent
      // and leaves the GPU-burning child alive. Kill every cuda-worker.exe by
      // name is the only reliable way (only one test runs at a time).
      try { this.cudaProc.kill(); } catch (_) {}
      // BUGFIX: PyInstaller onefile spawns a child that outlives kill() on the
      // parent. Kill the whole PROCESS TREE by PID (/T), then sweep by name as
      // a fallback for orphaned children. Use a CLEAN environment (ELECTRON_*/
      // NODE_* vars make spawned Windows tools fail - same root cause as the
      // PowerShell collector). Wait synchronously so a fast "stop->restart"
      // cannot kill the NEW worker by name.
      const killEnv = { ...process.env };
      Object.keys(killEnv).forEach((k) => {
        if (/^ELECTRON_/i.test(k) || /^NODE_/.test(k)) delete killEnv[k];
      });
      const tk = sysTaskkill();
      const pid = this.cudaProc.pid;
      if (pid) {
        try {
          const k = spawnSync(tk, ['/F', '/T', '/PID', String(pid)], {
            windowsHide: true, stdio: 'ignore', timeout: 5000, env: killEnv
          });
          // status=128 means "no matching process" (worker already gone) - normal.
          log('taskkill pid tree ' + pid + ': status=' + k.status + (k.error ? ' err=' + k.error.message : ''));
        } catch (e) { log('taskkill pid failed:', e.message); }
      }
      try {
        const k = spawnSync(tk, ['/F', '/IM', 'cuda-worker.exe'], {
          windowsHide: true, stdio: 'ignore', timeout: 5000, env: killEnv
        });
        log('taskkill by name: status=' + k.status);
      } catch (e) { log('taskkill by name failed:', e.message); }
      this.cudaProc = null;
    }
    for (const w of this.cpuWorkers) { try { w.terminate(); } catch (_) {} }
    this.cpuWorkers = [];
    for (const w of this.fpuWorkers) { try { w.terminate(); } catch (_) {} }
    this.fpuWorkers = [];
    for (const w of this.memWorkers) { try { w.terminate(); } catch (_) {} }
    this.memWorkers = [];
    for (const w of this.cacheWorkers) { try { w.terminate(); } catch (_) {} }
    this.cacheWorkers = [];
    if (this.onIgpuRequest) this.onIgpuRequest(false);
  }

  async stop() {
    if (!this.running) return;
    this.stopRequested = true;
    // Wait briefly for an in-flight collector call so its final sample is
    // included. Capped at 5s: the UI never hangs on a stuck PowerShell call.
    const t0 = Date.now();
    while (this.collectInFlight && Date.now() - t0 < 5000) {
      await new Promise((r) => setTimeout(r, 100));
    }
    this.finish('user stopped');
  }

  buildReport() {
    const s = this.samples;
    if (!s.length) return { error: 'no samples' };
    const last = s[s.length - 1];
    const gpuWs = s.map(x => x.gpuW).filter(x => x > 0);
    const temps = s.map(x => x.gpuTemp).filter(x => x > 0);
    const clocks = s.map(x => x.gpuClock).filter(x => x > 0);
    // Steady state = average of last 60% of samples.
    const steady = s.slice(Math.floor(s.length * 0.4));
    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    const gpuSteady = avg(steady.map(x => x.gpuW).filter(x => x > 0));
    const tempSteady = avg(steady.map(x => x.gpuTemp).filter(x => x > 0));
    const clockSteady = avg(steady.map(x => x.gpuClock).filter(x => x > 0));
    // Prefer real battery-gauge readings ('exact'). If none exist (e.g. the
    // whole run was on AC), fall back to the component-sum 'estimated' samples
    // - but keep the tier so the UI labels them as estimates, never as measured.
    const usable = (tier) => steady.filter(x => x.wholeTier === tier && x.whole != null);
    const exactSamples = usable('exact');
    const estSamples = usable('estimated');
    const wholeSamples = exactSamples.length ? exactSamples : estSamples;
    const wholeTier = exactSamples.length ? 'exact' : (estSamples.length ? 'estimated' : 'unavailable');
    const wholeSteady = avg(wholeSamples.map(x => x.whole));
    const max = (arr) => arr.length ? Math.max(...arr) : 0;
    const min = (arr) => arr.length ? Math.min(...arr) : 0;
    // Stability: clock drop from peak to steady indicates power/thermal limit.
    const clockPeak = max(clocks);
    const clockDrop = clockPeak > 0 ? (1 - clockSteady / clockPeak) * 100 : 0;
    // CPU temperature is reported only when a real sensor source exists.
    const cpuTemps = s.map(x => Number(x.cpuTemp)).filter(v => Number.isFinite(v) && v >= 20 && v <= 125);
    const cpuTempSrcSample = s.map(x => x.cpuTempSrc).find(v => v) || '';
    const report = {
      seconds: +last.t.toFixed(1),
      samples: s.length,
      reason: this.stopReason,
      mode: this.loads,
      power: {
        gpuPeak: +max(gpuWs).toFixed(1),
        gpuSteady: +gpuSteady.toFixed(1),
        gpuAvg: +avg(gpuWs).toFixed(1),
        wholePeak: wholeSamples.length ? +max(wholeSamples.map(x => x.whole)).toFixed(1) : null,
        wholeSteady: wholeSamples.length ? +wholeSteady.toFixed(1) : null,
        wholeLow: wholeSamples.length
          ? +(wholeTier === 'exact' ? wholeSteady
              : (avg(wholeSamples.map(x => x.wholeLow)) || wholeSteady)).toFixed(1) : null,
        wholeHigh: wholeSamples.length
          ? +(wholeTier === 'exact' ? wholeSteady
              : (avg(wholeSamples.map(x => x.wholeHigh)) || wholeSteady)).toFixed(1) : null,
        wholeTier
      },
      thermal: {
        peak: +max(temps).toFixed(1),
        steady: +tempSteady.toFixed(1),
        min: +min(temps).toFixed(1),
        // CPU temperature: null when no real sensor (never fabricated).
        cpuPeak: cpuTemps.length ? +max(cpuTemps).toFixed(1) : null,
        cpuSteady: cpuTemps.length ? +avg(steady.map(x => Number(x.cpuTemp)).filter(v => Number.isFinite(v) && v >= 20 && v <= 125)).toFixed(1) : null,
        cpuSource: cpuTempSrcSample || null,
        guard: cpuTemps.length ? 'GPU+CPU' : 'GPU only (no CPU temperature sensor)'
      },
      clock: {
        peak: Math.round(clockPeak),
        steady: Math.round(clockSteady),
        dropPct: +clockDrop.toFixed(1)
      },
      verdict: this.verdict(clockDrop, +tempSteady.toFixed(1)),
      tempCeiling: this.tempCeiling,
      energy: analytics.integrateEnergy(s, 's')
    };
    report.score = analytics.scoreStress(report);
    // Data quality: under a full three-way load the WMI/PowerShell collector
    // can slow to one sample per ~10s, so a 10s run may yield only 2 points.
    // Flag thin datasets instead of presenting them as if they were precise.
    const interval = s.length > 1 ? +(last.t - s[0].t).toFixed(1) : 0;
    const sampleRate = interval > 0 ? +(s.length / interval).toFixed(2) : 0;
    let quality = 'good';
    let qualityNote = '';
    if (s.length < 4) {
      quality = 'low';
      qualityNote = '样本偏少（' + s.length + ' 点），统计仅供参考';
    } else if (sampleRate < 0.5) {
      quality = 'medium';
      qualityNote = '满载下采样偏慢（' + sampleRate + ' 点/秒），稳态值可能不稳';
    }
    report.dataQuality = { level: quality, note: qualityNote, samples: s.length, rate: sampleRate };
    return report;
  }

  verdict(clockDrop, tempSteady) {
    if (tempSteady >= this.tempCeiling - 2) return 'Thermal limited - cooling is the bottleneck';
    if (clockDrop > 12) return 'Power/thermal limited - clocks dropped under load';
    if (clockDrop > 4) return 'Mild clock reduction - near the power ceiling';
    return 'Stable - sustainably holding boost clocks';
  }
}

module.exports = {
  StressManager, CPU_WORKER_CODE, FPU_WORKER_CODE, MEM_WORKER_CODE, CACHE_WORKER_CODE
};
