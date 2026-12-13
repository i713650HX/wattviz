'use strict';
// WattViz collector - gathers GPU / system / power data.
// All log text is ASCII-only on purpose (Windows console safe).

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');
const os = require('os');

// In dev the script sits next to this file; in a packaged app external
// processes (PowerShell) cannot read inside app.asar, so extraResources puts
// it under process.resourcesPath.
const DEV_SCRIPT = path.join(__dirname, 'collect.ps1');
const PS_SCRIPT = fs.existsSync(DEV_SCRIPT)
  ? DEV_SCRIPT
  : path.join(process.resourcesPath || __dirname, 'collect.ps1');

// Windows built-ins by absolute System32 path, so execFile never depends on
// the inherited PATH (which differs between Explorer / shell / Electron).
const SYSTEM32 = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32') : 'C:\\Windows\\System32';
function sysCmd(name) {
  const lname = name.toLowerCase();
  // powershell.exe lives in System32\WindowsPowerShell\v1.0 on virtually all
  // Windows. System32\powershell.exe may not exist (WOW64 redirection / no
  // short alias), so fall back to PATH and get code=5 from a broken shim.
  // BUGFIX: resolve the real absolute path first.
  if (lname === 'powershell.exe' || lname === 'powershell') {
    const candidates = [
      path.join(SYSTEM32, 'WindowsPowerShell', 'v1.0', 'powershell.exe'),
      path.join(SYSTEM32, 'powershell.exe')
    ];
    for (const p of candidates) { try { if (fs.existsSync(p)) return p; } catch (_) {} }
    return name;
  }
  const builtins = ['where.exe', 'where', 'powercfg.exe', 'powercfg', 'taskkill.exe'];
  if (builtins.includes(lname)) {
    const p = path.join(SYSTEM32, lname.endsWith('.exe') ? name : name + '.exe');
    try { if (fs.existsSync(p)) return p; } catch (_) {}
  }
  return name;
}

// Strip Electron-injected variables from every child process. NODE_OPTIONS and
// ELECTRON_* can make spawned native tools (powershell, nvidia-smi) fail.
const CHILD_ENV = { ...process.env };
Object.keys(CHILD_ENV).forEach((k) => {
  // Electron injects IPC pipe variables (NODE_CHANNEL_FD, ELECTRON_RUN_AS_NODE,
  // etc.) that break spawned native tools. Strip all of them, not just two.
  // BUGFIX: NODE_CHANNEL_* + NODE_OPTIONS caused intermittent exit code 5.
  if (/^ELECTRON_/i.test(k) || /^NODE_/i.test(k)) delete CHILD_ENV[k];
});

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    const bin = sysCmd(cmd);
    execFile(bin, args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: CHILD_ENV },
      (err, stdout, stderr) => resolve({
        ok: !err,
        code: err && err.code,
        stdout: stdout || '', stderr: stderr || '',
        // Detailed spawn/exit diagnostics (kept internal, surfaced on failure).
        errInfo: err ? {
          code: err.code, errno: err.errno, syscall: err.syscall,
          path: err.path, cmd: err.cmd, message: err.message,
          killed: err.killed, signal: err.signal
        } : null,
        bin
      }));
  });
}

function num(v) {
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

const NV_QUERY = 'name,power.draw,power.limit,temperature.gpu,utilization.gpu,utilization.memory,clocks.sm,clocks.mem,fan.speed,memory.total,memory.used,driver_version';

// Find nvidia-smi across common install locations (generic machines).
// BUGFIX: this used to re-run `where nvidia-smi` (a process spawn) on EVERY
// sample. Measured ~340 ms per gpu() call and contributed to the 1.9 s
// collectAll, which under full load starved the stress sampler down to 2-4
// points per run. Resolve once and reuse; nvidia-smi does not move at runtime.
// A negative result is cached too, so machines without NVIDIA skip the probe.
let nvidiaSmiCache; // undefined = not resolved yet; string = path; null = absent
async function findNvidiaSmi() {
  if (nvidiaSmiCache !== undefined) return nvidiaSmiCache;
  const candidates = [
    'nvidia-smi.exe', // PATH
    'C:\\Windows\\System32\\nvidia-smi.exe',
    'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe') : ''
  ].filter(Boolean);
  let found = null;
  for (const c of candidates) {
    const ok = await new Promise((res) => {
      if (c === 'nvidia-smi.exe') {
        run('where', ['nvidia-smi'], 4000).then((r) => {
          if (r.ok && r.stdout.trim()) {
            // Use the first absolute path reported by `where`, not the bare name.
            const first = r.stdout.split(/\r?\n/).map((s) => s.trim()).find((s) => s);
            res(first || c);
          } else res(false);
        });
      } else {
        fs.access(c, fs.constants.F_OK, (e) => res(!e ? c : false));
      }
    });
    if (ok) { found = ok; break; }
  }
  nvidiaSmiCache = found;
  return found;
}

// GPU metrics via nvidia-smi. Returns null when no NVIDIA GPU / no nvidia-smi.
async function gpu() {
  const smi = await findNvidiaSmi();
  if (!smi) return null;
  const r = await run(smi, ['--query-gpu=' + NV_QUERY, '--format=csv,noheader,nounits'], 8000);
  if (!r.ok || !r.stdout.trim()) return null;
  const line = r.stdout.split(/\r?\n/).find((l) => l.trim());
  if (!line) return null;
  const p = line.split(',').map((s) => s.trim());
  // Some drivers return [N/A] for fan.speed / clocks.mem -> num() turns those into 0.
  const g = {
    name: p[0] || '',
    powerDrawW: num(p[1]),
    powerLimitW: num(p[2]),
    tempC: num(p[3]),
    utilGpu: num(p[4]),
    utilMem: num(p[5]),
    clockSmMHz: num(p[6]),
    clockMemMHz: num(p[7]),
    fanPct: num(p[8]),
    memTotalMb: num(p[9]),
    memUsedMb: num(p[10]),
    driver: p[11] || ''
  };
  // Detailed power ceiling / default / max (driver-dependent, may be N/A).
  const q = await run(smi, ['-q', '-d', 'POWER'], 8000);
  if (q.ok) {
    const t = q.stdout;
    let m;
    if ((m = t.match(/Current Power Limit\s*:\s*([\d.]+)/))) g.limitCurrentW = num(m[1]);
    if ((m = t.match(/Requested Power Limit\s*:\s*([\d.]+)/))) g.limitRequestedW = num(m[1]);
    if ((m = t.match(/Default Power Limit\s*:\s*([\d.]+)/))) g.limitDefaultW = num(m[1]);
    if ((m = t.match(/Min Power Limit\s*:\s*([\d.]+)/))) g.limitMinW = num(m[1]);
    if ((m = t.match(/Max Power Limit\s*:\s*([\d.]+)/))) g.limitMaxW = num(m[1]);
    if ((m = t.match(/GPU Ceiling Power Limit[\s\S]*?Current Power Limit\s*:\s*([\d.]+)/))) g.ceilingCurrentW = num(m[1]);
  }
  return g;
}

// System data via the PowerShell collector.
async function system() {
  // execFile passes args verbatim (no shell parsing) - never wrap the script
  // path in quotes, or PowerShell sees the quotes as part of the filename and
  // fails with "invalid path" (GBK-mojibake stderr, exit code 5 / 0x800...).
  // BUGFIX: WMI/PowerShell occasionally fails once under load. Retry exactly
  // one time with a short delay instead of dropping a whole sampling frame.
  let last = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const r = await run('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_SCRIPT
    ], 20000);
    if (r.ok) {
      const parsed = safeParse(r.stdout);
      if (!parsed.error || attempt === 1) return parsed;
      last = parsed;
    } else {
      last = { error: 'powershell failed',
        stderr: ((r.stderr || '') + ' | code=' + r.code).slice(0, 400),
        diag: { attempt: r.errInfo, bin: r.bin, script: PS_SCRIPT } };
      if (attempt === 1) return last;
    }
    await new Promise((res) => setTimeout(res, 200));
  }
  return last || { error: 'powershell failed' };
}

function safeParse(stdout) {
  try {
    const line = stdout.split(/\r?\n/).find((l) => l.trim().startsWith('{'));
    if (!line) return { error: 'no json' };
    const obj = JSON.parse(line);
    // Override locale-dependent scheme_name with GUID-mapped stable name.
    if (obj.scheme_guid) obj.scheme_name = schemeName(obj.scheme_guid);
    return obj;
  } catch (e) {
    return { error: 'bad json: ' + e.message };
  }
}

// NVIDIA power limit setter. Returns {ok,msg}. Requires admin; caller must ask.
async function setGpuPowerLimit(watts) {
  if (!Number.isFinite(watts) || watts < 5 || watts > 1000) return { ok: false, msg: 'invalid watts' };
  const smi = await findNvidiaSmi();
  if (!smi) return { ok: false, msg: 'nvidia-smi not found' };
  const r = await run(smi, ['-pl', String(Math.round(watts))], 8000);
  return { ok: r.ok, msg: (r.stdout || r.stderr || '').trim().slice(0, 300) };
}

// Windows power scheme switch (no admin needed for current user).
async function setPowerScheme(guid) {
  const r = await run('powercfg', ['/s', guid], 8000);
  return { ok: r.ok, msg: (r.stdout || r.stderr || '').trim().slice(0, 300) };
}

// Well-known Windows power scheme GUIDs -> stable English names.
// powercfg /l prints names in the OS locale (GBK on zh-CN) which Node decodes
// as mojibake, so we map by GUID and ignore the localized text entirely.
const SCHEME_NAMES = {
  '381b4222-f694-41f0-9685-ff5bb260df2e': 'Balanced',
  '8c5e7fda-e8bf-4a96-9a85-a6e23a8c635c': 'High performance',
  'a1841308-3541-4fab-bc81-f71556f20b4a': 'Power saver',
  'e9a42b02-d5df-448d-aa00-03f14749eb61': 'Ultimate performance'
};

function schemeName(guid) {
  return SCHEME_NAMES[String(guid).toLowerCase()] || 'Custom';
}

// List all power schemes with GUIDs. Names come from GUID map (locale-safe).
async function powerSchemes() {
  const r = await run('powercfg', ['/l'], 8000);
  const out = [];
  if (!r.ok) return out;
  const lines = r.stdout.split(/\r?\n/);
  for (const l of lines) {
    const m = l.match(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i);
    if (m) {
      const guid = m[1].toLowerCase();
      const known = SCHEME_NAMES[guid];
      if (known) out.push({ guid, name: known });
    }
  }
  // Fallback: ensure the four standard GUIDs are present even if detection failed.
  for (const [guid, name] of Object.entries(SCHEME_NAMES)) {
    if (!out.find((s) => s.guid === guid)) out.push({ guid, name });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Battery health (authoritative).
// powercfg /batteryreport /xml gives design capacity vs full-charge capacity.
// It is slow (several seconds) and refuses to overwrite an existing file, so
// we use a unique temp path, cache the result and share in-flight requests.
// ---------------------------------------------------------------------------
const BATTERY_TTL = 10 * 60 * 1000;
let batteryCache = null;
let batteryPending = null;
let batteryCacheAt = 0;

function xmlNum(text, tag) {
  const m = text.match(new RegExp('<' + tag + '[^>]*>\\s*([\\d.]+)', 'i'));
  return m ? num(m[1]) : 0;
}

async function batteryHealth(force) {
  if (!force && batteryCache && Date.now() - batteryCacheAt < BATTERY_TTL) return batteryCache;
  if (batteryPending) return batteryPending;
  batteryPending = (async () => {
    const tmp = path.join(os.tmpdir(), 'wattviz-batt-' + process.pid + '-' + Date.now() + '.xml');
    let text = '';
    try {
      const r = await run('powercfg', ['/batteryreport', '/xml', '/output', tmp], 30000);
      if (r.ok) {
        try { text = fs.readFileSync(tmp, 'utf8'); } catch (_) {}
      }
    } catch (_) {}
    try { fs.unlinkSync(tmp); } catch (_) {}
    const designed = xmlNum(text, 'DESIGNCAPACITY');
    const full = xmlNum(text, 'FULLCHARGECAPACITY');
    if (!(designed > 0) || !(full > 0)) {
      batteryCache = {
        available: false,
        reason: text ? 'capacity fields missing' : 'battery report unavailable (desktop or restricted)',
        designedMwh: 0, fullMwh: 0, healthPct: null, cycleCount: null
      };
    } else {
      batteryCache = {
        available: true,
        designedMwh: Math.round(designed),
        fullMwh: Math.round(full),
        healthPct: +Math.min(100, full / designed * 100).toFixed(1),
        cycleCount: xmlNum(text, 'CYCLECOUNT') || null,
        source: 'powercfg /batteryreport'
      };
    }
    batteryCacheAt = Date.now();
    return batteryCache;
  })();
  try { return await batteryPending; }
  finally { batteryPending = null; }
}

function batteryHealthCached() { return batteryCache; }

// Remaining runtime on battery, smoothed later by the renderer over history.
function batteryRuntime(sys) {
  const s = sys || {};
  const mwh = Number(s.remaining_mwh) || 0;
  const mw = Number(s.discharge_rate_mw) || 0;
  if (s.ac_online === true || mw <= 0 || mwh <= 0) return null;
  return +Math.min(24 * 60, mwh / mw * 60).toFixed(1);
}

// Single-flight: a live tick and an explicit refresh can overlap. Both then
// spawn their own PowerShell + nvidia-smi, doubling CPU pressure and causing
// intermittent failures under full load. Share one in-flight collection.
let collectPending = null;
async function collectAll() {
  if (collectPending) return collectPending;
  collectPending = (async () => {
    const [sys, gpuData] = await Promise.all([system(), gpu()]);
    return { ts: Date.now(), sys, gpu: gpuData };
  })();
  try { return await collectPending; }
  finally { collectPending = null; }
}

// Whole-machine power - REAL hardware readings ONLY. No estimates, ever.
//   - On battery (discharging): the battery fuel gauge discharge rate IS the
//     real whole-system draw. This is the one truthful whole-machine number
//     a Windows laptop exposes without external hardware.
//   - On AC (charging / plugged in): Windows has NO system wattmeter. The
//     charge rate is power going INTO the battery, NOT system consumption.
//     RAPL / OEM adapter-power sensors are absent on this machine. So there
//     is no honest whole-system number - return null and say so. Never
//     fabricate a value from GPU + CPU + platform constants.
function wholePower(sys, gpuData) {
  const sys2 = sys || {};
  const ac = sys2.ac_online === true;
  const batt = sys2.batt_present === true;
  const dischargeMw = Number(sys2.discharge_rate_mw) || 0;

  // Only source of a real whole-machine reading: battery discharging.
  if (!ac && batt && dischargeMw > 0) {
    const w = +(dischargeMw / 1000).toFixed(1);
    return {
      value: w, low: w, high: w, tier: 'exact',
      source: 'Battery discharge rate (hardware)',
      note: '整机真实功耗：直接读电池计放电功率。'
    };
  }

  // No truthful whole-system sensor available. Do not guess.
  return {
    value: null, low: null, high: null, tier: 'unavailable',
    source: ac ? '插电状态：无整机功率传感器' : '无电源数据',
    note: ac
      ? '本机插电时 Windows 不提供整机功耗实测。拔掉电源即可用电池计读到真实整机功耗；充电功率是充入电池的功率，不等于整机消耗。'
      : '未检测到电池放电数据，无法读取整机功耗。'
  };
}

// Backwards-compatible alias: the old name is used by callers and tests.
// It now returns real readings only (no estimated tier).
const estimateWhole = wholePower;

module.exports = {
  gpu, system, collectAll, wholePower, estimateWhole, setGpuPowerLimit, setPowerScheme,
  powerSchemes, batteryHealth, batteryHealthCached, batteryRuntime
};
