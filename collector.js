'use strict';
// PowerScope collector - gathers GPU / system / power data.
// All log text is ASCII-only on purpose (Windows console safe).

const { execFile } = require('child_process');
const path = require('path');
const fs = require('fs');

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
  const builtins = ['powershell.exe', 'where.exe', 'where', 'powercfg.exe', 'powercfg', 'taskkill.exe'];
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
  if (/^ELECTRON_/i.test(k) || k === 'NODE_OPTIONS') delete CHILD_ENV[k];
});

function run(cmd, args, timeout = 8000) {
  return new Promise((resolve) => {
    execFile(sysCmd(cmd), args, { timeout, windowsHide: true, maxBuffer: 4 * 1024 * 1024, env: CHILD_ENV },
      (err, stdout, stderr) => resolve({ ok: !err, code: err && err.code, stdout: stdout || '', stderr: stderr || '' }));
  });
}

function num(v) {
  const n = parseFloat(String(v).replace(/,/g, ''));
  return Number.isFinite(n) ? n : 0;
}

const NV_QUERY = 'name,power.draw,power.limit,temperature.gpu,utilization.gpu,utilization.memory,clocks.sm,clocks.mem,fan.speed,memory.total,memory.used,driver_version';

// Find nvidia-smi across common install locations (generic machines).
async function findNvidiaSmi() {
  const candidates = [
    'nvidia-smi.exe', // PATH
    'C:\\Windows\\System32\\nvidia-smi.exe',
    'C:\\Program Files\\NVIDIA Corporation\\NVSMI\\nvidia-smi.exe',
    process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32', 'nvidia-smi.exe') : ''
  ].filter(Boolean);
  for (const c of candidates) {
    const ok = await new Promise((res) => {
      if (c === 'nvidia-smi.exe') {
        run('where', ['nvidia-smi'], 4000).then((r) => res(r.ok && r.stdout.trim().length > 0));
      } else {
        fs.access(c, fs.constants.F_OK, (e) => res(!e));
      }
    });
    if (ok) return c;
  }
  return null;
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
  const r = await run('powershell.exe', [
    '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', `"${PS_SCRIPT}"`
  ], 15000);
  // execFile does not use a shell; drop the quotes we added for cmd-style safety.
  if (!r.ok) {
    const r2 = await run('powershell.exe', [
      '-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', PS_SCRIPT
    ], 15000);
    if (!r2.ok) return { error: 'powershell failed', stderr: ((r.stderr || '') + ' | ' + (r2.stderr || '') + ' | code=' + r.code + '/' + r2.code).slice(0, 400) };
    return safeParse(r2.stdout);
  }
  return safeParse(r.stdout);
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
  if (!Number.isFinite(watts) || watts < 5) return { ok: false, msg: 'invalid watts' };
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

async function collectAll() {
  const [sys, gpuData] = await Promise.all([system(), gpu()]);
  return { ts: Date.now(), sys, gpu: gpuData };
}

// Whole-machine power. Never fabricate an exact number on AC.
//   - On battery: read the fuel-gauge discharge rate (real hardware reading).
//   - On AC: Windows exposes no system wattmeter, so return a conservative
//     RANGE (low/high) built from the measured GPU draw + a CPU envelope +
//     platform baseline. `value` is only the midpoint, for chart plotting.
// The CPU envelope is deliberately wide and conservative: laptop HX-class
// sustained package power varies hugely with the OEM power limit, so a single
// multiplier would present a false-precision number.
function estimateWhole(sys, gpuData) {
  const sys2 = sys || {};
  const ac = sys2.ac_online === true;
  const batt = sys2.batt_present === true;
  const dischargeMw = Number(sys2.discharge_rate_mw) || 0;

  if (!ac && batt && dischargeMw > 0) {
    const w = +(dischargeMw / 1000).toFixed(1);
    return {
      value: w, low: w, high: w, tier: 'exact',
      source: 'Battery discharge rate (hardware)',
      note: 'Whole-system draw read directly from the battery fuel gauge.'
    };
  }

  const gpuW = gpuData ? (Number(gpuData.powerDrawW) || 0) : 0;
  if (gpuW > 0) {
    const load = Math.max(0, Math.min(100, Number(sys2.cpu_load) || 0)) / 100;
    // Conservative CPU package envelope for laptop HX-class at this load.
    // Idle ~5-12 W; full load spans ~45-90 W depending on OEM power limit.
    const cpuLow = Math.round(5 + 40 * load);   // ~45 W at full load
    const cpuHigh = Math.round(12 + 78 * load); // ~90 W at full load
    // Platform baseline: chipset, RAM, SSD, screen, fans.
    const platLow = 8, platHigh = 22;
    const low = Math.round(gpuW + cpuLow + platLow);
    const high = Math.round(gpuW + cpuHigh + platHigh);
    return {
      value: Math.round((low + high) / 2), low, high, tier: 'estimated',
      source: 'GPU measured + CPU estimated + platform baseline',
      gpuW: Math.round(gpuW), cpuLow, cpuHigh, platLow, platHigh,
      note: 'No system wattmeter on AC. This is a conservative estimate range; unplug for an exact battery reading.'
    };
  }

  return {
    value: null, low: null, high: null, tier: 'unknown',
    source: ac ? 'No whole-system power sensor on AC' : 'No power source data',
    note: 'Windows exposes no system-wide wattmeter on AC. Unplug to read the battery gauge.'
  };
}

module.exports = { gpu, system, collectAll, estimateWhole, setGpuPowerLimit, setPowerScheme, powerSchemes };
