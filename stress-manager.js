'use strict';
// PowerScope stress-test engine.
// Manages three independent loads:
//   dGPU  - compiled cuda-worker.exe (PTX FMA kernel, full NVIDIA GPU load)
//   iGPU  - a hidden BrowserWindow running a heavy WebGL shader
//   cpu   - worker_threads doing integer math on all logical cores
// Samples power/thermal/frequency during the run and builds a report.
// Safety: auto-stop when temperature exceeds a configurable ceiling.
// All text is ASCII-only (Windows console safe).

const { spawn } = require('child_process');
const { Worker } = require('worker_threads');
const path = require('path');
const fs = require('fs');
const collector = require('./collector');

const SYSTEM32 = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32';
function sysTaskkill() {
  const p = path.join(SYSTEM32, 'taskkill.exe');
  try { if (fs.existsSync(p)) return p; } catch (_) {}
  return 'taskkill';
}

const CPU_WORKER_CODE = `
const { parentPort, workerData } = require('worker_threads');
let x = workerData.seed >>> 0 || 12345;
let acc = 0;
// Tight integer loop: keeps one logical core at 100%.
for (;;) {
  for (let i = 0; i < 2000000; i++) {
    x = (Math.imul(x, 1664525) + 1013904223) >>> 0;
    acc ^= x >>> 7;
  }
  parentPort.postMessage({ acc });
}
`;

class StressManager {
  constructor(opts = {}) {
    this.onSample = opts.onSample || (() => {});
    this.onState = opts.onState || (() => {});
    this.running = false;
    this.loads = { dgpu: false, igpu: false, cpu: false };
    this.duration = 0;
    this.tempCeiling = 88;
    this.startAt = 0;
    this.timer = null;
    this.cudaProc = null;
    this.cpuWorkers = [];
    this.igpuWindow = null;
    this.samples = [];
    this.stopReason = '';
    this.workerPath = opts.workerPath || '';
  }

  // mode: { dgpu, igpu, cpu }, duration seconds, tempCeiling C
  async start(mode, duration, tempCeiling) {
    if (this.running) return { ok: false, error: 'already running' };
    this.loads = { dgpu: !!mode.dgpu, igpu: !!mode.igpu, cpu: !!mode.cpu };
    if (!this.loads.dgpu && !this.loads.igpu && !this.loads.cpu) {
      return { ok: false, error: 'no load selected' };
    }
    this.duration = Math.max(1, Number(duration) || 30);
    this.tempCeiling = Math.max(50, Number(tempCeiling) || 88);
    this.samples = [];
    this.stopReason = '';
    this.running = true;
    this.startAt = Date.now();

    const started = [];
    try {
      if (this.loads.dgpu) {
        // Pass duration + a small buffer so the worker self-terminates even if
        // the parent is killed; kill() remains the path for an early stop.
        const r = this.startDgpu(this.duration + 3);
        if (!r.ok) throw new Error(r.error);
        started.push('dgpu');
      }
      if (this.loads.cpu) { this.startCpu(); started.push('cpu'); }
      if (this.loads.igpu) { this.startIgpu(); started.push('igpu'); }
    } catch (e) {
      this.stopAll();
      this.running = false;
      return { ok: false, error: e.message };
    }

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
      if (/^ELECTRON_/i.test(k) || k === 'NODE_OPTIONS') delete env[k];
    });
    // Worker self-terminates at duration+3s as a safety net (e.g. app crash).
    this.cudaProc = spawn(this.workerPath, [String(Math.max(1, duration || 0))], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], env, cwd: path.dirname(this.workerPath) });
    let lastOut = '';
    this.cudaProc.stdout.on('data', (b) => { lastOut += b.toString().slice(0, 200); });
    this.cudaProc.stderr.on('data', (b) => { lastOut += b.toString().slice(0, 200); });
    this.cudaProc.on('error', (e) => { this.stopReason = 'cuda error: ' + e.message; });
    this.cudaProc.on('exit', (code) => {
      this.onState({ note: 'cuda worker exit code=' + code + ' out=' + lastOut.slice(0, 160) + ' running=' + this.running });
    });
    console.log('[PowerScope] cuda worker spawned:', this.workerPath, 'pid', this.cudaProc.pid);
    return { ok: true };
  }

  startCpu() {
    const n = Math.max(1, (require('os').cpus() || [{}]).length);
    // Leave one logical core free so the PS collector / nvidia-smi can run.
    const usable = n > 1 ? n - 1 : 1;
    for (let i = 0; i < usable; i++) {
      try {
        const w = new Worker(CPU_WORKER_CODE, { eval: true, workerData: { seed: 12345 + i } });
        w.on('error', () => {});
        this.cpuWorkers.push(w);
      } catch (_) {}
    }
  }

  startIgpu() {
    // Created by main.js which owns BrowserWindow; signal via callback.
    if (this.onIgpuRequest) this.onIgpuRequest(true);
  }

  async sampleOnce() {
    if (!this.running) return;
    const elapsed = (Date.now() - this.startAt) / 1000;
    let d;
    try { d = await collector.collectAll(); }
    catch (e) {
      this.onState({ note: 'collect failed: ' + (e && e.message) });
      this.scheduleNext();
      return;
    }
    if (!this.running) return;
    const gpuW = d.gpu ? Number(d.gpu.powerDrawW) || 0 : 0;
    const gpuTemp = d.gpu ? Number(d.gpu.tempC) || 0 : 0;
    const gpuUtil = d.gpu ? Number(d.gpu.utilGpu) || 0 : 0;
    const gpuClock = d.gpu ? Number(d.gpu.clockSmMHz) || 0 : 0;
    const cpuLoad = Number(d.sys.cpu_load) || 0;
    const ac = d.sys.ac_online === true;
    // Whole-system power: exact on battery, conservative estimate RANGE on AC.
    const est = collector.estimateWhole(d.sys, d.gpu);
    const whole = est.value;
    const wholeTier = est.tier;
    const rec = {
      t: +elapsed.toFixed(1), gpuW, gpuTemp, gpuUtil, gpuClock, cpuLoad,
      whole, wholeLow: est.low, wholeHigh: est.high, wholeTier, ac
    };
    this.samples.push(rec);
    this.onSample(rec);

    // Safety: temperature ceiling (use GPU temp; CPU temp rarely exposed).
    if (gpuTemp >= this.tempCeiling) {
      this.finish('temperature ceiling reached (' + gpuTemp.toFixed(0) + ' C)');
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
    if (!this.running) return;
    this.timer = setTimeout(() => this.sampleOnce(), 1000);
  }

  finish(reason) {
    if (!this.running) return;
    this.stopReason = reason || 'stopped';
    this.running = false;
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
      try {
        const tk = spawn(sysTaskkill(), ['/F', '/IM', 'cuda-worker.exe'], { windowsHide: true, stdio: 'ignore' });
        tk.on('error', () => {});
      } catch (_) {}
      this.cudaProc = null;
    }
    for (const w of this.cpuWorkers) { try { w.terminate(); } catch (_) {} }
    this.cpuWorkers = [];
    if (this.onIgpuRequest) this.onIgpuRequest(false);
  }

  stop() { this.finish('user stopped'); }

  buildReport() {
    const s = this.samples;
    if (!s.length) return { error: 'no samples' };
    const last = s[s.length - 1];
    const gpuWs = s.map(x => x.gpuW).filter(x => x > 0);
    const temps = s.map(x => x.gpuTemp).filter(x => x > 0);
    const clocks = s.map(x => x.gpuClock).filter(x => x > 0);
    const wholes = s.map(x => x.whole).filter(x => x != null);
    // Steady state = average of last 60% of samples.
    const steady = s.slice(Math.floor(s.length * 0.4));
    const avg = (arr) => arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : 0;
    const gpuSteady = avg(steady.map(x => x.gpuW).filter(x => x > 0));
    const tempSteady = avg(steady.map(x => x.gpuTemp).filter(x => x > 0));
    const clockSteady = avg(steady.map(x => x.gpuClock).filter(x => x > 0));
    const wholeSteady = avg(steady.map(x => x.whole).filter(x => x != null));
    const max = (arr) => arr.length ? Math.max(...arr) : 0;
    const min = (arr) => arr.length ? Math.min(...arr) : 0;
    // Stability: clock drop from peak to steady indicates power/thermal limit.
    const clockPeak = max(clocks);
    const clockDrop = clockPeak > 0 ? (1 - clockSteady / clockPeak) * 100 : 0;
    return {
      seconds: +last.t.toFixed(1),
      samples: s.length,
      reason: this.stopReason,
      mode: this.loads,
      power: {
        gpuPeak: +max(gpuWs).toFixed(1),
        gpuSteady: +gpuSteady.toFixed(1),
        gpuAvg: +avg(gpuWs).toFixed(1),
        wholePeak: wholes.length ? +max(wholes).toFixed(1) : null,
        wholeSteady: wholeSteady ? +wholeSteady.toFixed(1) : null,
        wholeLow: last.wholeLow != null ? Math.round(last.wholeLow) : null,
        wholeHigh: last.wholeHigh != null ? Math.round(last.wholeHigh) : null,
        wholeTier: last.wholeTier
      },
      thermal: {
        peak: +max(temps).toFixed(1),
        steady: +tempSteady.toFixed(1),
        min: +min(temps).toFixed(1)
      },
      clock: {
        peak: Math.round(clockPeak),
        steady: Math.round(clockSteady),
        dropPct: +clockDrop.toFixed(1)
      },
      verdict: this.verdict(clockDrop, +tempSteady.toFixed(1))
    };
  }

  verdict(clockDrop, tempSteady) {
    if (tempSteady >= this.tempCeiling - 2) return 'Thermal limited - cooling is the bottleneck';
    if (clockDrop > 12) return 'Power/thermal limited - clocks dropped under load';
    if (clockDrop > 4) return 'Mild clock reduction - near the power ceiling';
    return 'Stable - sustainably holding boost clocks';
  }
}

module.exports = { StressManager, CPU_WORKER_CODE };
