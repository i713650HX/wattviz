'use strict';
// PowerScope - whole-machine power monitor and performance-release diagnostics.
// Main process: sampling loop, IPC bridge, diagnosis engine.
// All log text is ASCII-only on purpose (Windows console safe).

const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const collector = require('./collector');
const { StressManager } = require('./stress-manager');

let win = null;
let igpuWin = null;
let timer = null;
let sampling = false;
let inFlight = false;
const HISTORY_MAX = 180; // 180 samples; at 1.5s interval ~= 4.5 min
const history = [];

// Resolve the compiled CUDA worker (extraResources, outside asar so it can run).
function cudaWorkerPath() {
  const candidates = [
    path.join(process.resourcesPath || __dirname, 'cuda-worker.exe'),
    path.join(__dirname, '..', 'build-worker', 'cuda-worker.exe'),
    path.join(__dirname, 'build-worker', 'cuda-worker.exe')
  ];
  for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
  return '';
}

const stress = new StressManager({
  workerPath: cudaWorkerPath(),
  onSample: (rec) => { if (win && !win.isDestroyed()) win.webContents.send('stress-sample', rec); },
  onState: (state) => { if (win && !win.isDestroyed()) win.webContents.send('stress-state', state); }
});

// Hidden window running an heavy WebGL shader to load the integrated GPU.
function setIgpuLoad(on) {
  if (on) {
    if (igpuWin && !igpuWin.isDestroyed()) return;
    igpuWin = new BrowserWindow({
      width: 320, height: 200, show: false,
      webPreferences: { offscreen: true, contextIsolation: true, nodeIntegration: false }
    });
    igpuWin.loadFile(path.join(__dirname, 'renderer', 'igpu-load.html'));
  } else {
    if (igpuWin && !igpuWin.isDestroyed()) igpuWin.close();
    igpuWin = null;
  }
}
stress.onIgpuRequest = setIgpuLoad;

function log(...a) { console.log('[PowerScope]', ...a); }

function createWindow() {
  win = new BrowserWindow({
    width: 1180,
    height: 820,
    minWidth: 940,
    minHeight: 640,
    frame: false,
    backgroundColor: '#f5f6f8',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false
    }
  });
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.on('closed', () => { win = null; });
}

// ---------------------------------------------------------------------------
// Diagnosis engine
// ---------------------------------------------------------------------------
// Data confidence tiers:
//   exact    - read directly from hardware/firmware
//   estimated- derived from measured components + a stated baseline
//   unknown  - no sensor available; never fabricate a number
function diagnose(d) {
  const items = [];
  const sys = d.sys || {};
  const gpu = d.gpu;
  const ac = sys.ac_online === true;
  const batt = sys.batt_present === true;
  const pct = Number(sys.batt_pct) || 0;

  // Whole-machine power: exact on battery, conservative estimate RANGE on AC.
  const whole = collector.estimateWhole(sys, gpu);

  // --- GPU power ceiling headroom -----------------------------------------
  if (gpu) {
    const cur = gpu.limitCurrentW || gpu.limitRequestedW || gpu.powerLimitW || 0;
    const max = gpu.limitMaxW || 0;
    const def = gpu.limitDefaultW || 0;
    if (max > 0 && cur > 0 && max - cur >= 3) {
      items.push({ level: 'warn', title: 'GPU power ceiling below hardware max',
        detail: `Current ${cur.toFixed(1)} W, default ${def.toFixed(1)} W, hardware max ${max.toFixed(1)} W. Headroom: ${(max - cur).toFixed(1)} W.`,
        action: { kind: 'gpu-limit', label: 'Raise GPU limit', value: max, admin: !isAdmin() } });
    } else if (max > 0 && cur > 0) {
      items.push({ level: 'ok', title: 'GPU power ceiling at/near max',
        detail: `Current ${cur.toFixed(1)} W, hardware max ${max.toFixed(1)} W.` });
    }
    if (gpu.tempC >= 86) {
      items.push({ level: 'warn', title: 'GPU temperature high',
        detail: `${gpu.tempC.toFixed(0)} C - likely thermal throttling. Check cooling / fan curve.` });
    }
  } else {
    items.push({ level: 'info', title: 'No NVIDIA GPU detected',
      detail: 'GPU metrics unavailable. CPU/battery data still shown.' });
  }

  // --- Power scheme -------------------------------------------------------
  const guid = String(sys.scheme_guid || '').toLowerCase();
  if (guid === '381b4222-f694-41f0-9685-ff5bb260df2e') {
    items.push({ level: 'warn', title: 'Power plan: Balanced',
      detail: 'Balanced can cap CPU boost on battery. High performance unlocks sustained release.',
      action: { kind: 'scheme', label: 'Switch to High performance',
        value: '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' } });
  } else if (guid === '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c' || guid === 'e9a42b02-d5df-448d-aa00-03f14749eb61') {
    items.push({ level: 'ok', title: 'Power plan: performance oriented',
      detail: `Active: ${sys.scheme_name || 'performance'}.` });
  } else if (guid === 'a1841308-3541-4fab-bc81-f71556f20b4a') {
    items.push({ level: 'warn', title: 'Power plan: Power saver',
      detail: 'Power saver heavily caps CPU frequency. Switch to Balanced or High performance.',
      action: { kind: 'scheme', label: 'Switch to Balanced',
        value: '381b4222-f694-41f0-9685-ff5bb260df2e' } });
  }

  // --- AC / DC ------------------------------------------------------------
  if (!ac && batt) {
    items.push({ level: 'info', title: 'Running on battery',
      detail: `Battery ${pct.toFixed(0)}%. Whole-system draw read from fuel gauge. Performance is power-limited on DC.` });
    if (pct <= 15) items.push({ level: 'warn', title: 'Low battery', detail: `${pct.toFixed(0)}% remaining - performance may be throttled to protect the cell.` });
  } else if (ac && batt && sys.charging) {
    items.push({ level: 'info', title: 'On AC, charging',
      detail: 'Charging power drawn from wall is not exposed as a system wattmeter here.' });
  } else if (ac) {
    items.push({ level: 'info', title: 'On AC power',
      detail: 'Full performance available. Unplug briefly for an exact whole-system watt reading.' });
  }

  // --- CPU frequency ------------------------------------------------------
  const mx = Number(sys.cpu_max_mhz) || 0;
  const cu = Number(sys.cpu_cur_mhz) || 0;
  if (mx > 0 && cu > 0 && mx - cu > 700) {
    items.push({ level: 'info', title: 'CPU below base clock',
      detail: `${cu.toFixed(0)} / ${mx.toFixed(0)} MHz at ${(Number(sys.cpu_load) || 0).toFixed(0)}% load - likely idle downclocking, not a limit.` });
  }

  return { whole, items };
}

// ---------------------------------------------------------------------------
// Sampling loop
// ---------------------------------------------------------------------------
function publish(d) {
  if (!win || win.isDestroyed()) return;
  const diag = diagnose(d);
  win.webContents.send('sample', { ...d, diag });
}

async function tick() {
  if (sampling && inFlight) return;
  inFlight = true;
  try {
    const d = await collector.collectAll();
    if (d.sys && d.sys.error) log('system collector:', d.sys.error);
    const rec = {
      t: d.ts,
      gpuW: d.gpu ? Number(d.gpu.powerDrawW) || 0 : 0,
      gpuTemp: d.gpu ? Number(d.gpu.tempC) || 0 : 0,
      cpuLoad: Number(d.sys.cpu_load) || 0,
      battPct: Number(d.sys.batt_pct) || 0,
      whole: null
    };
    const diag = diagnose(d);
    if (diag.whole && diag.whole.value != null) rec.whole = diag.whole.value;
    history.push(rec);
    if (history.length > HISTORY_MAX) history.shift();
    publish(d);
  } catch (e) {
    log('tick error:', e && e.message);
  } finally {
    inFlight = false;
  }
}

function startSampling() {
  if (timer) return;
  sampling = true;
  tick();
  timer = setInterval(tick, 1500);
  log('sampling started');
}

function stopSampling() {
  if (timer) { clearInterval(timer); timer = null; }
  sampling = false;
  log('sampling stopped');
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('get-history', () => history.slice());
ipcMain.handle('get-snapshot', async () => {
  const d = await collector.collectAll();
  return { ...d, diag: diagnose(d) };
});
ipcMain.handle('get-schemes', () => collector.powerSchemes());
ipcMain.handle('start', () => { startSampling(); return true; });
ipcMain.handle('stop', () => { stopSampling(); return true; });
ipcMain.handle('set-scheme', async (_e, guid) => collector.setPowerScheme(guid));
ipcMain.handle('set-gpu-limit', async (_e, w) => collector.setGpuPowerLimit(w));

// --- Admin elevation ------------------------------------------------------
// GPU power-limit changes need administrator rights. Detect it so the UI can
// offer a one-click "restart as admin" instead of a silent failure.
function isAdmin() {
  if (process.platform !== 'win32') return true;
  try {
    const { execFileSync } = require('child_process');
    execFileSync('net', ['session'], { stdio: 'ignore', timeout: 3000 });
    return true;
  } catch (_) { return false; }
}
ipcMain.handle('is-admin', () => isAdmin());
ipcMain.handle('restart-admin', async () => {
  if (isAdmin()) return { ok: true, msg: 'already admin' };
  const exe = app.isPackaged ? process.execPath : process.execPath;
  const args = app.isPackaged ? '' : '"' + __dirname + '"';
  const ps = 'Start-Process -FilePath "' + exe + '" -ArgumentList ' +
    (args ? args : '""') + ' -Verb RunAs';
  try {
    const { execFile } = require('child_process');
    const env = { ...process.env };
    for (const k of Object.keys(env)) if (/^ELECTRON_/i.test(k) || k === 'NODE_OPTIONS') delete env[k];
    await new Promise((resolve, reject) => {
      execFile(path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
        ['-NoProfile', '-Command', ps], { env, windowsHide: true, timeout: 8000 },
        (err) => err ? reject(err) : resolve());
    });
    setTimeout(() => app.quit(), 400);
    return { ok: true };
  } catch (e) {
    return { ok: false, msg: String(e && e.message || e).slice(0, 200) };
  }
});

// --- Stress test IPC -------------------------------------------------------
ipcMain.handle('stress-start', async (_e, opts) => {
  stopSampling(); // pause normal sampling during the stress run
  const r = await stress.start(opts.mode, opts.duration, opts.tempCeiling);
  return r;
});
ipcMain.handle('stress-stop', () => { stress.stop(); return true; });
ipcMain.handle('stress-worker-ready', () => !!cudaWorkerPath());
ipcMain.on('win-min', () => win && win.minimize());
ipcMain.on('win-max', () => { if (!win) return; win.isMaximized() ? win.unmaximize() : win.maximize(); });
ipcMain.on('win-close', () => { stopSampling(); stress.stopAll(); setIgpuLoad(false); if (win) win.close(); });
ipcMain.on('open-url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

app.on('window-all-closed', () => {
  stopSampling();
  stress.stopAll();
  setIgpuLoad(false);
  if (process.platform !== 'darwin') app.quit();
});
