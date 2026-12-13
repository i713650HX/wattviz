'use strict';
// WattViz - whole-machine power monitor and performance-release diagnostics.
// Main process: sampling loop, IPC bridge, diagnosis engine.
// All log text is ASCII-only on purpose (Windows console safe).

const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const collector = require('./collector');
const analytics = require('./analytics');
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
  onState: (state) => {
    if (win && !win.isDestroyed()) win.webContents.send('stress-state', state);
    // BUGFIX: resume normal sampling once the stress run ends, otherwise the
    // monitor view stays frozen forever after a test (stress-start pauses it).
    if (state && state.running === false) {
      log('stress finished, resuming sampling');
      startSampling();
      if (state.report) saveReport(state.report);
    }
  }
});

// Hidden window running an heavy WebGL shader to load the integrated GPU.
function setIgpuLoad(on) {
  if (on) {
    if (igpuWin && !igpuWin.isDestroyed()) return;
    igpuWin = new BrowserWindow({
      width: 320, height: 200, show: false,
      // A hidden/offscreen window is throttled by Chromium to ~1 rAF/sec by
      // default, which starves the WebGL shader and fails to load the iGPU.
      // Disable background throttling so the shader runs at full speed.
      webPreferences: {
        offscreen: true, contextIsolation: true, nodeIntegration: false,
        backgroundThrottling: false
      }
    });
    // BUGFIX: a destroyed window must be replaced, and loadFile rejects if the
    // file is missing - an unhandled rejection here used to kill the app.
    igpuWin.on('closed', () => { igpuWin = null; });
    igpuWin.loadFile(path.join(__dirname, 'renderer', 'igpu-load.html')).catch((e) => {
      log('iGPU load page failed:', e && e.message);
      setIgpuLoad(false);
    });
  } else {
    if (igpuWin && !igpuWin.isDestroyed()) { try { igpuWin.close(); } catch (_) {} }
    igpuWin = null;
  }
}
stress.onIgpuRequest = setIgpuLoad;

function log(...a) { console.log('[WattViz]', ...a); }
function safeSys(d) { return (d && d.sys && typeof d.sys === 'object') ? d.sys : {}; }

// Cached admin check. Running `net session` synchronously on every diagnose()
// blocked the main process twice per 1.5s tick (tick + publish). Privileges
// don't change mid-session, so one check at startup is enough.
let adminCache = null;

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
//   exact       - read directly from hardware/firmware (real reading)
//   unavailable - no honest sensor available; never fabricate a number
// Legacy 'estimated' rows may still exist in old archives but are never
// generated or trusted by the current code.
function diagnose(d) {
  const items = [];
  const sys = safeSys(d);
  const gpu = d.gpu;
  const ac = sys.ac_online === true;
  const batt = sys.batt_present === true;
  const pct = Number(sys.batt_pct) || 0;

  // Whole-machine power: real battery-gauge reading only. No estimate on AC.
  const whole = collector.wholePower(sys, gpu);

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

  // --- CPU temperature (only with a real sensor) --------------------------
  const cpuTemp = Number(sys.cpu_temp_c) || 0;
  const cpuTempSrc = String(sys.cpu_temp_src || '');
  if (cpuTempSrc && cpuTemp >= 20 && cpuTemp <= 125) {
    if (cpuTemp >= 95) {
      items.push({ level: 'warn', title: 'CPU temperature high',
        detail: cpuTemp.toFixed(0) + ' C via ' + cpuTempSrc + ' - likely thermal throttling. Check cooling.' });
    } else {
      items.push({ level: 'ok', title: 'CPU temperature',
        detail: cpuTemp.toFixed(0) + ' C via ' + cpuTempSrc + '.' });
    }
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
function publish(d, precomputedDiag) {
  if (!win || win.isDestroyed()) return;
  // Reuse the diagnosis already computed in the sampling loop instead of
  // running it twice per tick (it does WMI-derived work and admin checks).
  const diag = precomputedDiag || diagnose(d);
  win.webContents.send('sample', {
    // BUGFIX: collector returns `ts`, but history / CSV / energy integration
    // all expect `t`. Live samples used to have t=undefined forever.
    ...d, t: d.ts || Date.now(), diag,
    battery: collector.batteryHealthCached(),
    runtimeMin: collector.batteryRuntime(safeSys(d))
  });
}

async function tick() {
  if (sampling && inFlight) return;
  inFlight = true;
  try {
    const d = await collector.collectAll();
    // BUGFIX: a sample already in flight when the user pauses (or a stress run
    // starts) must be discarded, otherwise one late frame slips into history
    // after the UI shows "paused".
    if (!sampling) return;
    const sys = safeSys(d);
    if (sys.error) log('system collector:', sys.error);
    const rec = {
      t: Date.now(),
      gpuW: d.gpu ? Number(d.gpu.powerDrawW) || 0 : 0,
      gpuTemp: d.gpu ? Number(d.gpu.tempC) || 0 : 0,
      gpuUtil: d.gpu ? Number(d.gpu.utilGpu) || 0 : 0,
      gpuClock: d.gpu ? Number(d.gpu.clockSmMHz) || 0 : 0,
      cpuLoad: Number(sys.cpu_load) || 0,
      cpuTemp: Number(sys.cpu_temp_c) || 0,
      cpuTempSrc: String(sys.cpu_temp_src || ''),
      battPct: Number(sys.batt_pct) || 0,
      runtimeMin: collector.batteryRuntime(sys),
      whole: null
    };
    const diag = diagnose(d);
    if (diag.whole && diag.whole.value != null) rec.whole = diag.whole.value;
    // Carry the data tier so history rows record whether the value was a real
    // battery-gauge reading or unavailable (no fabricated numbers anywhere).
    if (diag.whole) rec.wholeTier = diag.whole.tier;
    history.push(rec);
    if (history.length > HISTORY_MAX) history.shift();
    publish(d, diag);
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
// Report archive - every completed stress run is saved locally for A/B
// comparison. Stored outside app.asar so it survives updates.
// ---------------------------------------------------------------------------
const REPORT_MAX = 30;
function reportsDir() { return path.join(app.getPath('userData'), 'reports'); }
function reportId(id) { return /^[a-zA-Z0-9_-]+$/.test(String(id || '')) ? String(id) : null; }
function reportPath(id) { return path.join(reportsDir(), id + '.json'); }

function saveReport(report) {
  try {
    fs.mkdirSync(reportsDir(), { recursive: true });
    const id = 'r' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    fs.writeFileSync(reportPath(id), JSON.stringify({ id, savedAt: Date.now(), report }));
    // Keep the newest REPORT_MAX by modification time, not filename.
    const dir = reportsDir();
    const files = fs.readdirSync(dir)
      .filter((f) => /^r[a-zA-Z0-9_-]+\.json$/.test(f))
      .map((f) => ({ f, m: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.m - a.m);
    for (const old of files.slice(REPORT_MAX)) {
      try { fs.unlinkSync(path.join(dir, old.f)); } catch (_) {}
    }
    log('report saved:', id);
    return id;
  } catch (e) {
    log('save report failed:', e && e.message);
    return null;
  }
}

function loadReport(id) {
  const safe = reportId(id);
  if (!safe) return null;
  try {
    const raw = JSON.parse(fs.readFileSync(reportPath(safe), 'utf8'));
    return raw && raw.report ? raw : null;
  } catch (_) { return null; }
}

function listReports() {
  try {
    const dir = reportsDir();
    if (!fs.existsSync(dir)) return [];
    return fs.readdirSync(dir)
      .filter((f) => /^r[a-zA-Z0-9_-]+\.json$/.test(f))
      .map((f) => {
        try { return JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); }
        catch (_) { return null; }
      })
      .filter(Boolean)
      .sort((a, b) => b.savedAt - a.savedAt)
      .map((x) => {
        const r = x.report || {};
        return {
          id: x.id, savedAt: x.savedAt,
          seconds: r.seconds, verdict: r.verdict || '',
          score: r.score ? r.score.score : null,
          gpuSteady: r.power ? r.power.gpuSteady : null,
          wholeSteady: r.power ? r.power.wholeSteady : null,
          wholeTier: r.power ? r.power.wholeTier : null,
          mode: r.mode || null
        };
      });
  } catch (_) { return []; }
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('get-history', () => history.slice());
ipcMain.handle('get-snapshot', async () => {
  const d = await collector.collectAll();
  return { ...d, diag: diagnose(d), battery: collector.batteryHealthCached() };
});
ipcMain.handle('battery-health', async () => collector.batteryHealth(true));
ipcMain.handle('report-list', () => listReports());
ipcMain.handle('report-get', (_e, id) => loadReport(id));
ipcMain.handle('report-delete', (_e, id) => {
  const safe = reportId(id);
  if (!safe) return { ok: false };
  try { fs.unlinkSync(reportPath(safe)); return { ok: true }; }
  catch (_) { return { ok: false }; }
});
ipcMain.handle('report-compare', (_e, a, b) => {
  const ra = loadReport(a), rb = loadReport(b);
  return ra && rb ? analytics.compareReports(ra.report, rb.report) : null;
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
  if (adminCache !== null) return adminCache;
  if (process.platform !== 'win32') { adminCache = true; return true; }
  try {
    const { execFileSync } = require('child_process');
    execFileSync('net', ['session'], { stdio: 'ignore', timeout: 3000 });
    adminCache = true;
  } catch (_) { adminCache = false; }
  return adminCache;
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
    for (const k of Object.keys(env)) if (/^ELECTRON_/i.test(k) || /^NODE_/i.test(k)) delete env[k];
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
  let r;
  try {
    r = await stress.start(opts && opts.mode, opts && opts.duration, opts && opts.tempCeiling);
  } catch (e) {
    r = { ok: false, error: String(e && e.message || e) };
  }
  // BUGFIX: if the run could not start, sampling was paused for nothing.
  if (!r || !r.ok) {
    log('stress start failed:', r && r.error, '-> resuming sampling');
    startSampling();
  }
  return r;
});
ipcMain.handle('stress-stop', async () => { await stress.stop(); return true; });
ipcMain.handle('stress-worker-ready', () => !!cudaWorkerPath());
ipcMain.on('sampling-pause', () => { stopSampling(); log('sampling paused by user'); });
ipcMain.on('sampling-resume', () => { startSampling(); log('sampling resumed by user'); });
ipcMain.on('win-min', () => win && win.minimize());
ipcMain.on('win-max', () => { if (!win) return; win.isMaximized() ? win.unmaximize() : win.maximize(); });
ipcMain.on('win-close', () => { stopSampling(); stress.stopAll(); setIgpuLoad(false); if (win) win.close(); });
ipcMain.on('open-url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

app.whenReady().then(() => {
  createWindow();
  // Battery health takes a few seconds to generate; warm the cache in the
  // background so the UI can show it without blocking first paint.
  collector.batteryHealth().catch(() => {});
  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
});

// Guarantee no orphaned CUDA worker / CPU worker / iGPU window survive any
// exit path (close button, Alt+F4, crash-driven quit), not just window-all-closed.
app.on('before-quit', () => {
  stopSampling();
  stress.stopAll();
  setIgpuLoad(false);
});

app.on('window-all-closed', () => {
  stopSampling();
  stress.stopAll();
  setIgpuLoad(false);
  if (process.platform !== 'darwin') app.quit();
});
