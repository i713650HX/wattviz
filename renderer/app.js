'use strict';
// WattViz renderer. All UI text is Chinese for the user; code text ASCII.

const $ = (id) => document.getElementById(id);
const A = window.WattAnalytics || {};
let latest = null;
let history = [];
let chartDrawn = false;
let samplingPaused = false;
let stressActive = false;
let alertTemp = 0;
let alertWhole = 0;
const alertCooldown = {};

function fmt(v, digits = 1) {
  if (v == null || !isFinite(v)) return '--';
  return Number(v).toFixed(digits);
}

// Read a CSS custom property so canvas charts follow the active theme.
function cssVar(name, fallback) {
  const v = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  return v || fallback;
}

// Persist UI preferences in localStorage (theme, stress test settings).
const PREFS_KEY = 'wattviz.prefs';
function loadPrefs() {
  try { return JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; }
  catch (_) { return {}; }
}
function savePref(patch) {
  const p = loadPrefs();
  Object.assign(p, patch);
  try { localStorage.setItem(PREFS_KEY, JSON.stringify(p)); } catch (_) {}
}
function applyTheme(theme) {
  document.documentElement.setAttribute('data-theme', theme === 'dark' ? 'dark' : 'light');
  const btn = $('btnTheme');
  if (btn) btn.textContent = theme === 'dark' ? '☀' : '☾';
}

function toast(msg) {
  const t = $('toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toast._t);
  toast._t = setTimeout(() => t.classList.remove('show'), 2600);
}

// ---------- render sample ----------
function render(d) {
  latest = d;
  const s = d.sys || {};
  const g = d.gpu;
  const diag = d.diag || {};
  const whole = diag.whole || {};

  // BUGFIX: an in-flight sample frame used to overwrite the "stress running"
  // / "paused" status set by the controls. Respect those states here.
  if (!stressActive && !samplingPaused) {
    $('statusDot').classList.add('live');
    $('statusText').textContent = '实时采样中 · 每 1.5 秒';
  }

  // Whole-machine power: REAL readings only. Never show an estimate.
  // On AC there is no whole-system sensor, so show no number and say why.
  const tier = whole.tier || 'unavailable';
  const wholeEl = $('wholeValue');
  if (tier === 'exact' && whole.value != null) {
    wholeEl.textContent = fmt(whole.value, 1);
    wholeEl.classList.remove('range');
  } else {
    wholeEl.textContent = '--';
    wholeEl.classList.remove('range');
  }
  const tierBadge = $('wholeTierDot');
  tierBadge.className = 'tier-badge ' + tier;
  tierBadge.textContent = tier === 'exact' ? '硬件实测' : '无实测数据';
  tierBadge.title = whole.source || '';
  $('wholeSource').textContent = whole.source || '--';
  $('wholeNote').textContent = whole.note || '';

  // badges
  const ac = s.ac_online === true;
  const bp = $('badgePower');
  bp.textContent = ac ? '◉ 电源适配' : '▯ 电池供电';
  bp.className = 'badge' + (ac ? '' : ' dc');
  $('badgePlan').textContent = '◈ ' + (s.scheme_name || '--');

  // cards
  if (g) {
    $('gpuValue').textContent = fmt(g.powerDrawW, 1);
    const parts = [];
    if (g.utilGpu != null) parts.push('负载 ' + fmt(g.utilGpu, 0) + '%');
    if (g.clockSmMHz != null) parts.push(fmt(g.clockSmMHz, 0) + ' MHz');
    $('gpuFoot').textContent = parts.join(' · ') || (g.name || '--');
    $('gpuTier').textContent = '实测';
  } else {
    $('gpuValue').textContent = '--';
    $('gpuFoot').textContent = '未检测到 NVIDIA GPU';
  }
  $('cpuValue').textContent = fmt(s.cpu_load, 0);
  $('cpuFoot').textContent = (s.cpu_name || '--').replace('13th Gen Intel(R) Core(TM) ', 'i-') + (s.cpu_cores ? ' · ' + s.cpu_cores + '核/' + s.cpu_threads + '线程' : '');
  $('battValue').textContent = s.batt_present ? fmt(s.batt_pct, 0) : '--';
  if (!s.batt_present) {
    $('battFoot').textContent = '台式机 / 无电池';
  } else if (s.charging) {
    $('battFoot').textContent = '充电中 · ' + fmt((s.charge_rate_mw || 0) / 1000, 1) + ' W';
  } else if (s.discharging) {
    $('battFoot').textContent = '放电中 · ' + fmt((s.discharge_rate_mw || 0) / 1000, 1) + ' W';
  } else {
    $('battFoot').textContent = ac ? '已接电源 · 未充放电' : '--';
  }
  $('tempValue').textContent = g ? fmt(g.tempC, 0) : '--';
  $('tempFoot').textContent = g ? (g.fanPct > 0 ? '风扇 ' + fmt(g.fanPct, 0) + '%' : 'GPU ' + (g.name || '').replace('NVIDIA GeForce ', '')) : '--';

  // diagnostics
  renderDiag(diag.items || []);
  // gpu wall
  renderWall(g);
  // raw measured hardware readings
  renderHw(s, g);
  // v1.4: energy integral, battery health, threshold alerts
  updateEnergy();
  renderBattery(d, s);
  renderAlerts(s, whole, g);
}

// Raw hardware readings already gathered by the collector. Everything shown
// here is a direct sensor/driver reading - no derived or estimated values.
function renderHw(s, g) {
  const box = $('hwBox');
  if (!box) return;
  // Hardware strings (model / manufacturer / driver) come from WMI and the
  // GPU driver; escape them before injecting into innerHTML.
  const cell = (label, val, sub) => `<div class="hw-cell"><div class="hw-cell-label">${esc(label)}</div>` +
    `<div class="hw-cell-val">${esc(val)}${sub ? ' <small>' + esc(sub) + '</small>' : ''}</div></div>`;
  const group = (title, cells) => `<div class="hw-group"><div class="hw-group-title">${esc(title)}</div>` +
    `<div class="hw-grid">${cells.join('')}</div></div>`;

  // CPU group: name/cores are static; frequency and load are live readings.
  const cpuTempOk = s.cpu_temp_src && Number(s.cpu_temp_c) >= 20 && Number(s.cpu_temp_c) <= 125;
  const cpuCells = [
    cell('CPU 实时频率', s.cpu_cur_mhz > 0 ? fmt(s.cpu_cur_mhz, 0) : '--', 'MHz'),
    cell('CPU 最大频率', s.cpu_max_mhz > 0 ? fmt(s.cpu_max_mhz, 0) : '--', 'MHz'),
    cell('负载 / 线程', s.cpu_load > 0 ? fmt(s.cpu_load, 0) : '--', '% · ' + (s.cpu_threads || '--') + ' 线程'),
    cell('物理核心', s.cpu_cores > 0 ? fmt(s.cpu_cores, 0) : '--', '核'),
    cell('CPU 温度', cpuTempOk ? fmt(s.cpu_temp_c, 0) : '--', cpuTempOk ? '°C · ' + s.cpu_temp_src : '无传感器')
  ];
  let html = group('CPU · 实时读数', cpuCells);

  // GPU group: all fields come from nvidia-smi -q / query-gpu.
  if (g) {
    const gpuCells = [
      cell('显存占用', g.memUsedMb > 0 ? fmt(g.memUsedMb, 0) : '--', '/ ' + (g.memTotalMb || '--') + ' MB'),
      cell('显存频率', g.clockMemMHz > 0 ? fmt(g.clockMemMHz, 0) : '--', 'MHz'),
      cell('SM 频率', g.clockSmMHz > 0 ? fmt(g.clockSmMHz, 0) : '--', 'MHz'),
      cell('显存负载', g.utilMem > 0 ? fmt(g.utilMem, 0) : '--', '%'),
      cell('功耗上限', g.limitCurrentW > 0 ? fmt(g.limitCurrentW, 0) : '--', 'W (当前)'),
      cell('默认 / 硬件最大', (g.limitDefaultW || g.limitMaxW)
        ? fmt(g.limitDefaultW, 0) + ' / ' + fmt(g.limitMaxW, 0) : '--', 'W'),
      cell('风扇转速', g.fanPct > 0 ? fmt(g.fanPct, 0) : '--', '%'),
      cell('驱动版本', g.driver || '--', '')
    ];
    html += group('GPU · ' + (g.name || 'nvidia-smi'), gpuCells);
  } else {
    html += '<div class="hw-none">未检测到 NVIDIA GPU，无 GPU 传感器读数。</div>';
  }

  // System group: machine identity and memory from WMI.
  const sysCells = [
    cell('机型', s.model || '--', ''),
    cell('制造商', s.manufacturer || '--', ''),
    cell('内存', s.ram_gb > 0 ? fmt(s.ram_gb, 1) : '--', 'GB'),
    cell('电源计划', s.scheme_name || '--', '')
  ];
  html += group('系统 · 硬件信息', sysCells);
  box.innerHTML = html;
}

function updateEnergy() {
  const el = $('sessionEnergy');
  if (!el || !A.integrateEnergy) return;
  const e = A.integrateEnergy(history, 'ms');
  if (!e.intervals) { el.textContent = '--'; $('energyHint').textContent = ''; return; }
  // Only real (battery-gauge) samples are integrated; no estimates exist.
  el.textContent = e.wh.toFixed(2);
  $('energyHint').textContent = '（仅电池计实测积分，拔电时累计）';
}

function renderBattery(d, s) {
  const box = $('batteryBox');
  if (!box) return;
  if (!s.batt_present) {
    box.innerHTML = '<div class="batt-note">本机未检测到电池（台式机），无电池健康数据。</div>';
    return;
  }
  const h = d.battery;
  const authoritative = h && h.available && h.healthPct != null;
  const pct = authoritative ? h.healthPct : Number(s.health_pct_est) || 0;
  const designed = authoritative ? h.designedMwh : Number(s.designed_mwh) || 0;
  const full = authoritative ? h.fullMwh : Number(s.full_mwh_est) || 0;
  const cycles = authoritative ? h.cycleCount : null;
  const cls = pct >= 80 ? 'good' : pct >= 60 ? 'warn' : 'bad';
  const source = authoritative ? 'powercfg 电池报告' : '实时电量推算';
  const rt = Number(d.runtimeMin);
  const runtime = Number.isFinite(rt) && rt > 0
    ? '<span class="runtime-pill">按当前放电功率，剩余约 ' + Math.floor(rt / 60) + ' 小时 ' + Math.round(rt % 60) + ' 分钟</span>'
    : '<span>未放电（插电或电量读数不可用）</span>';
  box.innerHTML = `
    <div class="batt-head">
      <span class="batt-pct ${cls}">${pct > 0 ? pct.toFixed(1) + '%' : '--'}</span>
      <span class="batt-track"><span class="batt-fill ${cls}" style="width:${Math.max(0, Math.min(100, pct))}%"></span></span>
    </div>
    <div class="batt-grid">
      <div class="batt-cell"><div class="batt-cell-label">设计容量</div><div class="batt-cell-val">${designed ? (designed / 1000).toFixed(1) + ' Wh' : '--'}</div></div>
      <div class="batt-cell"><div class="batt-cell-label">满充容量</div><div class="batt-cell-val">${full ? (full / 1000).toFixed(1) + ' Wh' : '--'}</div></div>
      <div class="batt-cell"><div class="batt-cell-label">循环次数</div><div class="batt-cell-val">${cycles != null ? cycles : '--'}</div></div>
      <div class="batt-cell"><div class="batt-cell-label">数据来源</div><div class="batt-cell-val" style="font-size:12px">${source}</div></div>
    </div>
    <div class="batt-note">${runtime}。健康度 = 满充容量 / 设计容量；低于 80% 通常建议关注电池损耗。</div>`;
}

function renderAlerts(s, whole, g) {
  const bar = $('alertBar');
  if (!bar || !A.checkThresholds) return;
  const alerts = A.checkThresholds({
    gpuTemp: g ? g.tempC : null,
    whole: whole && whole.tier === 'exact' ? whole.value : null
  }, { temp: alertTemp, whole: alertWhole });
  const now = Date.now();
  const fresh = alerts.filter((a) => {
    const last = alertCooldown[a.kind] || 0;
    if (now - last < 20000) return false;
    alertCooldown[a.kind] = now;
    return true;
  });
  window.__wattAlerts = alerts;
  // Inside the cooldown window, leave any visible banner alone and let its
  // own 12s timer hide it. Actively hiding here made a still-valid alert
  // blink off for the remainder of the cooldown.
  if (!fresh.length) return;
  bar.textContent = '⚠ ' + fresh.map((a) => a.text).join(' · ');
  bar.classList.remove('hide');
  clearTimeout(renderAlerts._t);
  renderAlerts._t = setTimeout(() => bar.classList.add('hide'), 12000);
}

function renderDiag(items) {
  const box = $('diagList');
  if (!items.length) { box.innerHTML = '<div class="diag-loading">暂无诊断项</div>'; return; }
  const ico = { ok: '✓', warn: '!', info: 'i' };
  box.innerHTML = items.map((it, i) => {
    let btn = '';
    if (it.action) {
      const label = (it.action.admin ? '管理员权限 · ' + it.action.label : it.action.label).replace(/"/g, '&quot;');
      btn = `<button class="diag-action${it.action.admin ? ' need-admin' : ''}" data-i="${i}">${label}</button>`;
    }
    return `<div class="diag-item ${it.level}">
      <span class="diag-ico">${ico[it.level] || 'i'}</span>
      <div class="diag-body">
        <div class="diag-title">${esc(it.title)}</div>
        <div class="diag-detail">${esc(it.detail)}</div>
        ${btn}
      </div>
    </div>`;
  }).join('');
  box.querySelectorAll('.diag-action').forEach((b) => {
    b.addEventListener('click', () => {
      const it = items[Number(b.dataset.i)];
      if (it.action) applyAction(it.action, b);
    });
  });
}

function esc(s) {
  return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
}

async function applyAction(action, btn) {
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '处理中…';
  try {
    if (action.kind === 'scheme') {
      const r = await PS.setScheme(action.value);
      toast(r && r.ok ? '电源计划已切换' : '切换失败（可能需要权限）');
      if (r && r.ok) setTimeout(refreshNow, 800);
    } else if (action.kind === 'gpu-limit') {
      if (action.admin) {
        btn.disabled = false;
        btn.textContent = old;
        if (window.confirm('调整 GPU 功率上限需要管理员权限。\n是否以管理员身份重启本程序？\n（重启后需重新点击该按钮）')) {
          const r = await PS.restartAdmin();
          toast(r && r.ok ? '正在以管理员身份重启…' : '提权失败：' + (r && r.msg || '未知'));
        }
        return;
      }
      const r = await PS.setGpuLimit(action.value);
      toast(r && r.ok ? 'GPU 功率上限已调整' : '调整失败（需管理员运行）');
      if (r && r.ok) setTimeout(refreshNow, 800);
    }
  } catch (e) {
    toast('操作失败: ' + (e && e.message || 'unknown'));
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

function renderWall(g) {
  const box = $('gpuWall');
  if (!g) { box.textContent = '等待 GPU 数据…'; return; }
  $('gpuName').textContent = g.name || '--';
  const cur = g.limitCurrentW || g.limitRequestedW || g.powerLimitW || 0;
  const def = g.limitDefaultW || 0;
  const max = g.limitMaxW || 0;
  const scale = Math.max(max, cur, def, 1);
  const row = (label, val, cls) => `<div class="wall-row">
    <span class="wall-label">${label}</span>
    <span class="wall-track"><span class="wall-fill ${cls || ''}" style="width:${Math.min(100, val / scale * 100)}%"></span></span>
    <span class="wall-val">${val > 0 ? fmt(val, 1) + ' W' : '--'}</span>
  </div>`;
  box.innerHTML =
    row('当前上限', cur) +
    row('默认上限', def) +
    row('硬件最大', max, 'max') +
    `<div style="color:var(--ink-3);font-size:11px;margin-top:4px">实时 ${fmt(g.powerDrawW, 1)} W · 驱动 ${g.driver || '--'} · 显存 ${g.memUsedMb || 0}/${g.memTotalMb || 0} MB</div>`;
}

// ---------- chart ----------
function renderChart() {
  const cv = $('chart');
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = cv.getBoundingClientRect();
  if (rect.width === 0) return;
  cv.width = rect.width * dpr;
  cv.height = rect.height * dpr;
  const ctx = cv.getContext('2d');
  ctx.scale(dpr, dpr);
  const W = rect.width, H = rect.height;
  const padL = 34, padR = 8, padT = 12, padB = 18;
  const iw = W - padL - padR, ih = H - padT - padB;

  ctx.clearRect(0, 0, W, H);
  // grid (theme-aware)
  ctx.strokeStyle = cssVar('--card-border', '#eceef1'); ctx.lineWidth = 1;
  ctx.fillStyle = cssVar('--ink-3', '#a1a1a6'); ctx.font = '10px ' + getComputedStyle(document.body).fontFamily;
  ctx.textAlign = 'right'; ctx.textBaseline = 'middle';
  const yMax = Math.max(20, ...history.map((h) => Math.max(h.whole || 0, h.gpuW || 0)));
  const yTop = Math.ceil(yMax / 20) * 20 || 20;
  for (let i = 0; i <= 4; i++) {
    const y = padT + ih * i / 4;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText(String(Math.round(yTop * (4 - i) / 4)), padL - 6, y);
  }

  if (history.length < 2) {
    $('chartEmpty').classList.remove('hide');
    return;
  }
  chartDrawn = true;
  $('chartEmpty').classList.add('hide');

  const n = history.length;
  const xAt = (i) => padL + iw * i / (n - 1);
  const yAt = (v) => padT + ih * (1 - Math.max(0, Math.min(yTop, v || 0)) / yTop);

  const series = [
    { key: 'whole', color: cssVar('--accent', '#0071e3'), fill: cssVar('--chart-fill', 'rgba(0,113,227,.10)') },
    { key: 'gpuW', color: cssVar('--purple', '#8e5cf7'), fill: null },
    { key: 'cpuLoad', color: cssVar('--orange', '#ff9f0a'), fill: null, scale: yTop / 100 }
  ];
  for (const s of series) {
    ctx.beginPath();
    let started = false;
    history.forEach((h, i) => {
      let v = h[s.key];
      // BUGFIX: a missing sensor sample must break the line. Drawing across a
      // null gap produced a false diagonal that looked like a power spike.
      if (v == null || !isFinite(v)) { started = false; return; }
      if (s.scale) v = v * s.scale;
      const x = xAt(i), y = yAt(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    if (!started) continue;
    ctx.strokeStyle = s.color; ctx.lineWidth = 2;
    ctx.lineJoin = 'round'; ctx.stroke();
    if (s.fill) {
      // Fill each continuous valid run separately; never drop to zero for a
      // missing sample (that used to draw a fake cliff under the curve).
      let seg = [];
      const flush = () => {
        if (seg.length >= 2) {
          ctx.beginPath(); ctx.moveTo(seg[0][0], padT + ih);
          seg.forEach((p) => ctx.lineTo(p[0], p[1]));
          ctx.lineTo(seg[seg.length - 1][0], padT + ih); ctx.closePath();
          ctx.fillStyle = s.fill; ctx.fill();
        }
        seg = [];
      };
      history.forEach((h, i) => {
        const v = h[s.key];
        if (v == null || !isFinite(v)) { flush(); return; }
        seg.push([xAt(i), yAt(s.scale ? v * s.scale : v)]);
      });
      flush();
    }
  }
}

// ---------- history CSV export ----------
// CSV formula injection guard: spreadsheet apps execute cells beginning with
// = + - @ (and leading whitespace). Prefix a single quote so such strings are
// treated as text. Numeric cells are passed through unchanged.
function csvCell(v) {
  if (v == null) return '';
  const s = String(v);
  return /^[\s]*[=+\-@]/.test(s) ? "'" + s : s;
}
function csvRow(row) {
  return row.map((c) => {
    const v = csvCell(c);
    return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
  }).join(',');
}

function updateHistCount() {
  const el = $('histCount');
  if (el) el.textContent = history.length + ' 条';
}

function exportHistoryCsv() {
  if (!history.length) { toast('暂无采样数据'); return; }
  const rows = [['time', 'gpu_W', 'gpu_temp_C', 'gpu_util_pct', 'gpu_clock_MHz',
    'cpu_load_pct', 'cpu_temp_C', 'cpu_temp_source', 'batt_pct', 'whole_W_measured', 'whole_tier', 'runtime_min']];
  history.forEach((h) => {
    const iso = new Date(h.t).toISOString();
    rows.push([
      iso,
      h.gpuW == null ? '' : h.gpuW,
      h.gpuTemp == null ? '' : h.gpuTemp,
      h.gpuUtil == null ? '' : h.gpuUtil,
      h.gpuClock == null ? '' : h.gpuClock,
      h.cpuLoad == null ? '' : h.cpuLoad,
      h.cpuTempSrc ? (h.cpuTemp == null ? '' : h.cpuTemp) : '',
      h.cpuTempSrc || '',
      h.battPct == null ? '' : h.battPct,
      h.whole == null ? '' : h.whole,
      h.wholeTier || '',
      h.runtimeMin == null ? '' : h.runtimeMin
    ]);
  });
  const csv = '\ufeff' + rows.map(csvRow).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'WattViz-history-' + Date.now() + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('采样历史已导出（' + history.length + ' 条）');
}

// ---------- wiring ----------
async function refreshNow() {
  try {
    const snap = await PS.getSnapshot();
    render(snap);
    toast('已刷新');
  } catch (e) { toast('刷新失败'); }
}

function setAlertSeg(id, value) {
  document.querySelectorAll('#' + id + ' button').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.v) === Number(value));
  });
}

function init() {
  // Restore persisted theme and alert thresholds before first paint.
  const prefs0 = loadPrefs();
  applyTheme(prefs0.theme || 'light');
  alertTemp = Number(prefs0.alertTemp) || 0;
  alertWhole = Number(prefs0.alertWhole) || 0;
  setAlertSeg('alertTempSeg', alertTemp);
  setAlertSeg('alertWholeSeg', alertWhole);
  document.querySelectorAll('#alertTempSeg button').forEach((b) => b.addEventListener('click', () => {
    alertTemp = Number(b.dataset.v) || 0;
    setAlertSeg('alertTempSeg', alertTemp);
    savePref({ alertTemp });
    if (latest) render(latest);
  }));
  document.querySelectorAll('#alertWholeSeg button').forEach((b) => b.addEventListener('click', () => {
    alertWhole = Number(b.dataset.v) || 0;
    setAlertSeg('alertWholeSeg', alertWhole);
    savePref({ alertWhole });
    if (latest) render(latest);
  }));
  $('btnBatteryRefresh').addEventListener('click', async (e) => {
    e.target.disabled = true;
    const h = await PS.batteryHealth();
    toast(h && h.available ? '电池报告已更新' : '无法读取电池报告');
    e.target.disabled = false;
    if (latest) render(latest);
  });
  $('btnTheme').addEventListener('click', () => {
    const next = document.documentElement.getAttribute('data-theme') === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    savePref({ theme: next });
    renderChart();
    if (typeof stressCanvas === 'function') stressCanvas();
  });
  $('btnMin').addEventListener('click', () => PS.winMin());
  $('btnMax').addEventListener('click', () => PS.winMax());
  $('btnClose').addEventListener('click', () => PS.winClose());
  $('btnReload').addEventListener('click', refreshNow);
  $('btnDiag').addEventListener('click', refreshNow);
  // A stress run pauses/resumes sampling on its own; keep the pause button in
  // sync so it never shows a stale state after a test.
  PS.onStressState((state) => {
    if (!state || typeof state.running !== 'boolean') return;
    stressActive = state.running === true;
    samplingPaused = false; // stress run owns sampling from here
    $('statusText').textContent = state.running ? '满载测试中' : '实时采样中 · 每 1.5 秒';
    $('statusDot').classList.toggle('live', !state.running);
    $('btnPause').textContent = '⏸';
    $('btnPause').title = state.running ? '满载测试中，暂停不可用' : '暂停采样';
  });
  $('btnPause').addEventListener('click', () => {
    if ($('btnPause').title.indexOf('满载测试') === 0) return; // disabled during stress
    samplingPaused = !samplingPaused;
    if (samplingPaused) {
      PS.pauseSampling();
      $('statusText').textContent = '已暂停采样';
      $('statusDot').classList.remove('live');
      $('btnPause').textContent = '▶';
      $('btnPause').title = '恢复采样';
    } else {
      PS.resumeSampling();
      $('statusText').textContent = '实时采样中 · 每 1.5 秒';
      $('statusDot').classList.add('live');
      $('btnPause').textContent = '⏸';
      $('btnPause').title = '暂停采样';
    }
  });

  PS.onSample((d) => {
    render(d);
    const whole = d.diag && d.diag.whole ? d.diag.whole : {};
    history.push({ t: d.t, gpuW: d.gpu ? d.gpu.powerDrawW : 0, gpuTemp: d.gpu ? d.gpu.tempC : 0,
      gpuUtil: d.gpu ? d.gpu.utilGpu : 0, gpuClock: d.gpu ? d.gpu.clockSmMHz : 0,
      cpuLoad: d.sys ? d.sys.cpu_load : 0,
      cpuTemp: d.sys ? d.sys.cpu_temp_c : 0, cpuTempSrc: d.sys ? d.sys.cpu_temp_src : '',
      battPct: d.sys ? d.sys.batt_pct : 0,
      runtimeMin: d.runtimeMin != null ? d.runtimeMin : null,
      whole: whole.value != null ? whole.value : null,
      wholeLow: whole.low != null ? whole.low : null,
      wholeHigh: whole.high != null ? whole.high : null,
      wholeTier: whole.tier || 'unknown' });
    if (history.length > 180) history.shift();
    updateHistCount();
    renderChart();
  });

  $('btnExportHistory').addEventListener('click', exportHistoryCsv);
  PS.getHistory().then((h) => { history = h || []; updateHistCount(); renderChart(); });
  PS.start();

  let rz;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(renderChart, 120); });
}

document.addEventListener('DOMContentLoaded', init);
