'use strict';
// WattViz - whole-machine power monitor and performance-release diagnostics.
// Main process: sampling loop, IPC bridge, diagnosis engine.
// All log text is ASCII-only on purpose (Windows console safe).

const { app, BrowserWindow, ipcMain, shell, dialog, Tray, Menu, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const collector = require('./collector');
const analytics = require('./analytics');
const historyStore = require('./history-store');
const { StressManager } = require('./stress-manager');

let win = null;
let igpuWin = null;
let miniWin = null;
let tray = null;
let timer = null;
let sampling = false;
let inFlight = false;
let appQuitting = false;
const HISTORY_MAX = 180; // 180 samples; at 1.5s interval ~= 4.5 min
const history = [];

// ---- Long-term measured history (hourly buckets on disk) -----------------
// Raw live samples are kept only in memory (~4.5 min) for the chart; every
// successful tick also feeds the durable hourly store so closing the window
// never leaves a hole in the record. Persisted outside app.asar, survives update.
const LONGTERM_MAX_SAMPLES = 600; // rolling raw buffer used to rebuild buckets
const longTermRaw = [];
let longTermHourly = [];
let lastFlushAt = 0;
const FLUSH_INTERVAL = 15000; // persist at most every 15 s

function longTermPath() { return path.join(app.getPath('userData'), 'history.json'); }

function loadLongTerm() {
  try {
    if (fs.existsSync(longTermPath())) {
      longTermHourly = historyStore.deserialize(fs.readFileSync(longTermPath(), 'utf8'));
    }
  } catch (_) { longTermHourly = []; }
}

function flushLongTerm(force) {
  const now = Date.now();
  if (!force && now - lastFlushAt < FLUSH_INTERVAL) return;
  if (!longTermRaw.length) return;
  try {
    longTermHourly = historyStore.mergeStore(longTermHourly, longTermRaw);
    fs.mkdirSync(path.dirname(longTermPath()), { recursive: true });
    fs.writeFileSync(longTermPath(), historyStore.serialize(longTermHourly));
    lastFlushAt = now;
  } catch (e) { log('flush history failed:', e && e.message); }
}

function recordLongTerm(rec) {
  longTermRaw.push(Object.assign({}, rec));
  if (longTermRaw.length > LONGTERM_MAX_SAMPLES) longTermRaw.shift();
  flushLongTerm(false);
}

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
  // Closing the window hides to tray instead of quitting, so background
  // recording never leaves a hole in the history (same as PCWattVault).
  win.on('close', (e) => {
    if (appQuitting) return; // real quit goes through tray -> app.quit()
    e.preventDefault();
    if (win) win.hide();
  });
  win.on('closed', () => { win = null; });
}

// ---- System tray: live watt title + background recording -----------------
function trayIcon() {
  try {
    const img = nativeImage.createFromPath(path.join(__dirname, 'icon.png'));
    return img.isEmpty() ? nativeImage.createEmpty() : img.resize({ width: 16, height: 16 });
  } catch (_) { return nativeImage.createEmpty(); }
}

function buildTrayMenu() {
  return Menu.buildFromTemplate([
    { label: 'Show WattViz', click: () => showMainWindow() },
    { label: 'Mini window', click: () => toggleMiniWindow() },
    { type: 'separator' },
    { label: 'Pause / resume recording', click: () => {
      if (timer) stopSampling(); else startSampling();
      updateTray();
    } },
    { label: sampling ? 'Recording: ON' : 'Recording: PAUSED', enabled: false },
    { type: 'separator' },
    { label: 'Quit (stop recording)', click: () => { appQuitting = true; app.quit(); } }
  ]);
}

function updateTray() {
  if (!tray) return;
  // Title shows the last whole-system watt: exact readings plain, estimates
  // prefixed with '~' so they are never mistaken for a measurement.
  const last = history[history.length - 1];
  let title = 'WattViz';
  if (last) {
    if (last.wholeTier === 'exact' && Number.isFinite(last.whole) && last.whole > 0) {
      title = 'W ' + last.whole.toFixed(0);
    } else if (last.wholeTier === 'estimated' && Number.isFinite(last.whole) && last.whole > 0) {
      title = '~W ' + last.whole.toFixed(0);
    } else if (Number.isFinite(last.gpuW) && last.gpuW > 0) {
      title = 'GPU ' + last.gpuW.toFixed(0) + 'W';
    }
  }
  try { tray.setTitle(title); } catch (_) {}
  try { tray.setToolTip('WattViz - ' + (sampling ? 'recording' : 'paused')); } catch (_) {}
  try { tray.setContextMenu(buildTrayMenu()); } catch (_) {}
}

function createTray() {
  try {
    tray = new Tray(trayIcon());
    tray.on('click', () => showMainWindow());
    tray.on('double-click', () => toggleMiniWindow());
    updateTray();
    log('tray created');
  } catch (e) { log('tray failed:', e && e.message); }
}

function showMainWindow() {
  if (win && !win.isDestroyed()) {
    win.show();
    if (win.isMinimized()) win.restore();
    win.focus();
  } else {
    createWindow();
  }
}

// ---- Always-on-top mini window -------------------------------------------
function toggleMiniWindow() {
  if (miniWin && !miniWin.isDestroyed()) {
    try { miniWin.close(); } catch (_) {}
    miniWin = null;
    return;
  }
  miniWin = new BrowserWindow({
    width: 210, height: 96, frame: false, alwaysOnTop: true, resizable: false,
    skipTaskbar: true, transparent: true, backgroundColor: '#00000000',
    icon: path.join(__dirname, 'icon.png'),
    webPreferences: { contextIsolation: true, nodeIntegration: false,
      preload: path.join(__dirname, 'preload.js') }
  });
  miniWin.on('closed', () => { miniWin = null; });
  miniWin.loadFile(path.join(__dirname, 'renderer', 'mini.html')).catch((e) => {
    log('mini window failed:', e && e.message);
  });
}

function pushMiniSample(rec) {
  if (miniWin && !miniWin.isDestroyed()) {
    try { miniWin.webContents.send('mini-sample', rec); } catch (_) {}
  }
}

// ---------------------------------------------------------------------------
// Diagnosis engine
// ---------------------------------------------------------------------------
// Data confidence tiers:
//   exact       - read directly from hardware/firmware (real reading)
//   estimated   - component-sum estimate (GPU measured + CPU/platform model),
//                 always labelled as an estimate in the UI
//   unavailable - no sensor and no basis for an estimate
function diagnose(d) {
  const items = [];
  const sys = safeSys(d);
  const gpu = d.gpu;
  const ac = sys.ac_online === true;
  const batt = sys.batt_present === true;
  const pct = Number(sys.batt_pct) || 0;

  // Whole-machine power: exact battery gauge first, else labelled estimate.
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
      detail: 'Charging rate is power into the battery, not system draw. Whole-system value below is an estimate; unplug for an exact reading.' });
  } else if (ac) {
    items.push({ level: 'info', title: 'On AC power',
      detail: 'Whole-system value is an estimate (GPU measured + CPU/platform model). Unplug briefly for an exact wattmeter reading.' });
  }
  if (whole && whole.tier === 'estimated' && whole.breakdown) {
    const b = whole.breakdown;
    const cpuLabel = b.cpuMeasured
      ? `CPU ${b.cpuW.toFixed(0)}W (firmware ${b.cpuSource})`
      : `CPU ${b.cpuW.toFixed(0)}W (model)`;
    items.push({ level: b.cpuMeasured ? 'ok' : 'info', title: 'Whole-system value is ESTIMATED',
      detail: `GPU ${b.gpuW.toFixed(0)}W (measured) + ${cpuLabel} + platform ${b.platformW.toFixed(0)}W ≈ ${whole.value.toFixed(0)}W (range ${whole.low.toFixed(0)}-${whole.high.toFixed(0)}W). Not a full hardware reading.` });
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
  // Mini window + tray title track the same measured sample.
  const last = history[history.length - 1];
  if (last) {
    pushMiniSample({ whole: last.whole, wholeTier: last.wholeTier,
      wholeLow: last.wholeLow, wholeHigh: last.wholeHigh,
      gpuW: last.gpuW, gpuTemp: last.gpuTemp });
    updateTray();
  }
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
    // Carry the tier and the estimate band so every consumer can tell an exact
    // battery reading from a labelled estimate.
    if (diag.whole) {
      rec.wholeTier = diag.whole.tier;
      rec.wholeLow = diag.whole.low;
      rec.wholeHigh = diag.whole.high;
    }
    // Garbage-sensor guard: drop physically impossible readings before they
    // reach the chart, CSV or the durable store.
    const clean = historyStore.sanitizeSample(rec);
    history.push(clean);
    if (history.length > HISTORY_MAX) history.shift();
    recordLongTerm(clean);
    // Power-change attribution using only measured components.
    if (history.length >= 2) {
      clean.delta = historyStore.explainDelta(history[history.length - 2], clean);
    }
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
// Local read-only data API (opt-in, loopback only, no UI, no upload).
// Exposes the latest measurement as JSON so users can wire WattViz into their
// own automation. Disabled by default; only listens on 127.0.0.1. Never writes
// files and never accepts input beyond path selection.
// ---------------------------------------------------------------------------
let localApi = null;
let localApiPort = 0;
function localSnapshot() {
  const last = history[history.length - 1] || null;
  return {
    app: 'WattViz', ts: Date.now(),
    whole: last ? { value: last.whole, tier: last.wholeTier || 'unavailable',
      low: last.wholeLow, high: last.wholeHigh } : null,
    gpuW: last ? last.gpuW : null, gpuTemp: last ? last.gpuTemp : null,
    cpuLoad: last ? last.cpuLoad : null, cpuTemp: last ? last.cpuTemp : null,
    cpuTempSrc: last ? last.cpuTempSrc : null,
    battPct: last ? last.battPct : null, runtimeMin: last ? last.runtimeMin : null,
    energy: analytics.integrateEnergy(history, 'ms')
  };
}
async function startLocalApi(port) {
  if (localApi) return { ok: true, port: localApiPort, msg: 'already running' };
  const http = require('http');
  const p = Math.max(1024, Math.min(65535, Number(port) || 18760));
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader('Cache-Control', 'no-store');
    const pathname = (req.url || '/').split('?')[0];
    let body;
    if (pathname === '/api/snapshot') body = localSnapshot();
    else if (pathname === '/api/history') body = { count: history.length, samples: history.slice(-120) };
    else if (pathname === '/api/health') body = { ok: true };
    else { res.statusCode = 404; body = { error: 'not found' }; }
    try { res.end(JSON.stringify(body)); } catch (_) { res.end('{}'); }
  });
  return await new Promise((resolve) => {
    server.once('error', (e) => resolve({ ok: false, msg: String(e && e.message || e) }));
    server.listen(p, '127.0.0.1', () => {
      localApi = server; localApiPort = p;
      log('local API listening on 127.0.0.1:' + p);
      resolve({ ok: true, port: p });
    });
  });
}
function stopLocalApi() {
  if (localApi) { try { localApi.close(); } catch (_) {} localApi = null; localApiPort = 0; }
  return { ok: true };
}

// ---------------------------------------------------------------------------
// IPC
// ---------------------------------------------------------------------------
ipcMain.handle('get-history', () => history.slice());
ipcMain.handle('local-api-status', () => ({ running: !!localApi, port: localApiPort }));
ipcMain.handle('local-api-start', (_e, port) => startLocalApi(port));
ipcMain.handle('local-api-stop', () => stopLocalApi());
// Long-term measured history: hourly / daily / monthly rollups + attribution.
ipcMain.handle('get-longterm', () => {
  flushLongTerm(true);
  const hours = historyStore.rollup(longTermHourly, 'hour');
  const days = historyStore.rollup(longTermHourly, 'day');
  const months = historyStore.rollup(longTermHourly, 'month');
  return {
    hours: hours.slice(-48), days: days.slice(-30), months: months.slice(-12),
    attribution: history.length >= 2
      ? historyStore.explainDelta(history[history.length - 2], history[history.length - 1])
      : null
  };
});
ipcMain.handle('mini-toggle', () => { toggleMiniWindow(); return true; });
ipcMain.handle('get-snapshot', async () => {
  const d = await collector.collectAll();
  return { ...d, diag: diagnose(d), battery: collector.batteryHealthCached() };
});
ipcMain.handle('battery-health', async () => collector.batteryHealth(true));
// Wake-source diagnostics (real powercfg counters, no estimate).
let wakeCache = null;
ipcMain.handle('wake-sources', async () => {
  if (!wakeCache) wakeCache = collector.wakeSources();
  try { return await wakeCache; } finally { wakeCache = null; }
});
// Per-process power attribution. Two snapshots separated by a short window;
// distribution by CPU time share, explicitly labelled as an estimate. Uses
// the most recent whole-system watts from the live history.
let procPrev = null;
ipcMain.handle('process-share', async (_e, opts) => {
  const after = await collector.processSnapshot();
  const last = history[history.length - 1];
  const w = last && last.wholeTier !== 'unavailable' && Number.isFinite(last.whole)
    ? last.whole : 0;
  const result = collector.processShare(procPrev, after, w, opts && opts.topN);
  procPrev = after;
  return result;
});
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
// Close hides to tray; recording continues in the background on purpose.
ipcMain.on('win-close', () => { if (win) win.close(); });
ipcMain.on('open-url', (_e, url) => { if (/^https?:\/\//.test(url)) shell.openExternal(url); });

app.whenReady().then(() => {
  loadLongTerm();
  createWindow();
  createTray();
  // Battery health takes a few seconds to generate; warm the cache in the
  // background so the UI can show it without blocking first paint.
  collector.batteryHealth().catch(() => {});
  app.on('activate', () => { showMainWindow(); });
});

// Guarantee no orphaned CUDA worker / CPU worker / iGPU window survive any
// exit path, and never lose the last few minutes of measured history.
app.on('before-quit', () => {
  appQuitting = true;
  stopSampling();
  stress.stopAll();
  setIgpuLoad(false);
  stopLocalApi();
  flushLongTerm(true);
});

// With a tray app, closing the last window must NOT quit - recording continues.
// Fallback: if the tray failed to create, quitting here avoids a zombie app
// with neither window nor tray to interact with.
app.on('window-all-closed', () => {
  if (!tray && process.platform !== 'darwin') {
    appQuitting = true;
    flushLongTerm(true);
    app.quit();
  }
});
