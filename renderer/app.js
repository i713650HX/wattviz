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

  // Whole-machine power: exact reading first, else a clearly-labelled estimate.
  // The estimate shows a range and an "估算" badge - never passed off as measured.
  const tier = whole.tier || 'unavailable';
  const wholeEl = $('wholeValue');
  if (tier === 'exact' && whole.value != null) {
    wholeEl.textContent = fmt(whole.value, 1);
    wholeEl.classList.remove('range');
  } else if (tier === 'estimated' && whole.value != null) {
    const lo = whole.low != null ? fmt(whole.low, 0) : '?';
    const hi = whole.high != null ? fmt(whole.high, 0) : '?';
    wholeEl.textContent = lo + '–' + hi;
    wholeEl.classList.add('range');
  } else {
    wholeEl.textContent = '--';
    wholeEl.classList.remove('range');
  }
  const tierBadge = $('wholeTierDot');
  tierBadge.className = 'tier-badge ' + tier;
  tierBadge.textContent = tier === 'exact' ? '硬件实测'
    : tier === 'estimated' ? '估算值' : '无数据';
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
  updateCost();
  renderBattery(d, s);
  updateSources(d);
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
  el.textContent = e.wh.toFixed(2);
  // Be explicit about how much of the total is modelled vs measured.
  const est = e.whEstimated || 0;
  const exact = e.whExact || 0;
  if (est > 0 && exact > 0) {
    $('energyHint').textContent = '（实测 ' + exact.toFixed(2) + ' + 估算 ' + est.toFixed(2) + ' Wh）';
  } else if (est > 0) {
    $('energyHint').textContent = '（整机为估算值积分，非实测）';
  } else {
    $('energyHint').textContent = '（电池计实测积分）';
  }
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
    'cpu_load_pct', 'cpu_temp_C', 'cpu_temp_source', 'batt_pct', 'whole_W',
    'whole_low_W', 'whole_high_W', 'whole_tier', 'runtime_min']];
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
      h.wholeLow == null ? '' : h.wholeLow,
      h.wholeHigh == null ? '' : h.wholeHigh,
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

// ---------- cost estimate (measured Wh x tariff) ----------
let pricePerKwh = 0.6;
function updateCost() {
  const el = $('costValue');
  if (!el || !A.costEstimate) return;
  const e = A.integrateEnergy(history, 'ms');
  const c = A.costEstimate(e.wh, pricePerKwh);
  el.textContent = c ? c.cost.toFixed(2) : '--';
}

// ---------- source transparency ----------
function updateSources(d) {
  const box = $('sourceBox');
  if (!box) return;
  const s = (d && d.sys) || {};
  const g = d && d.gpu;
  const diag = (d && d.diag) || {};
  const whole = diag.whole || {};
  const b = whole.breakdown || {};
  const row = (name, val, tier) => '<div class="src-row"><span class="src-name">' + esc(name) +
    '</span><span class="src-val">' + esc(val) + '</span>' +
    (tier ? '<span class="src-tier ' + (tier.cls || '') + '">' + esc(tier.label) + '</span>' : '') + '</div>';
  let html = '';
  html += row('整机功耗', whole.value != null ? fmt(whole.value, 1) + ' W (' + (whole.tier || '--') + ')' : '--',
    whole.tier === 'exact' ? { label: '硬件实测', cls: 'measured' }
      : whole.tier === 'estimated' ? { label: '组合估算', cls: 'estimate' } : null);
  html += row('GPU 功耗', g ? fmt(g.powerDrawW, 1) + ' W · nvidia-smi' : '--',
    g ? { label: '硬件实测', cls: 'measured' } : null);
  if (b.cpuMeasured) {
    html += row('CPU 功耗', fmt(b.cpuW, 1) + ' W · ' + (b.cpuSource || 'firmware'),
      { label: '固件实测', cls: 'firmware' });
  } else {
    html += row('CPU 功耗', (b.cpuW != null ? fmt(b.cpuW, 1) + ' W' : '--') + ' · 核心数/负载/频率模型',
      { label: '模型估算', cls: 'estimate' });
  }
  html += row('CPU 温度', (s.cpu_temp_src && s.cpu_temp_c >= 20)
    ? fmt(s.cpu_temp_c, 0) + ' °C · ' + s.cpu_temp_src : '无传感器',
    (s.cpu_temp_src && s.cpu_temp_c >= 20) ? { label: '硬件实测', cls: 'measured' } : null);
  html += row('电池放电率', s.batt_present ? fmt((s.discharge_rate_mw || 0) / 1000, 1) + ' W · 电池计' : '无电池',
    s.batt_present ? { label: '硬件实测', cls: 'measured' } : null);
  html += row('电量 / 健康', s.batt_present ? fmt(s.batt_pct, 0) + '% · ' + ((d.battery && d.battery.healthPct) ? fmt(d.battery.healthPct, 1) + '%' : '--') : '--',
    s.batt_present ? { label: '电池计', cls: 'measured' } : null);
  box.innerHTML = html;
  window.__wattSources = {
    whole: whole.tier, gpu: g ? 'nvidia-smi' : null,
    cpu: b.cpuMeasured ? b.cpuSource : 'model',
    cpuTemp: s.cpu_temp_src || null, notes: whole.note || ''
  };
}

async function copyDiagnostics() {
  const s = (latest && latest.sys) || {};
  const g = latest && latest.gpu;
  const diag = (latest && latest.diag) || {};
  const whole = diag.whole || {};
  const lines = [
    'WattViz diagnostics',
    'time: ' + new Date().toISOString(),
    'OS: ' + (s.os_name || '--') + ' | ' + (s.manufacturer || '') + ' ' + (s.model || ''),
    'CPU: ' + (s.cpu_name || '--') + ' | ' + (s.cpu_cores || 0) + 'C/' + (s.cpu_threads || 0) + 'T',
    'GPU: ' + (g ? g.name + ' | driver ' + (g.driver || '--') : 'none'),
    'whole: ' + (whole.value != null ? whole.value + ' W [' + whole.tier + ']' : '--'),
    'whole source: ' + (whole.source || '--'),
    'whole note: ' + (whole.note || '--'),
    'breakdown: ' + JSON.stringify(whole.breakdown || {}),
    'cpu temp: ' + (s.cpu_temp_c || 0) + ' C via ' + (s.cpu_temp_src || 'none'),
    'battery: ' + (s.batt_pct || 0) + '% | AC=' + !!s.ac_online + ' | health=' + ((latest && latest.battery && latest.battery.healthPct) || '--')
  ];
  const text = lines.join('\n');
  try { await navigator.clipboard.writeText(text); toast('诊断信息已复制'); }
  catch (_) {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    try { document.execCommand('copy'); toast('诊断信息已复制'); } catch (_) { toast('复制失败'); }
    document.body.removeChild(ta);
  }
}

// ---------- wake source diagnostics ----------
async function refreshWake() {
  const btn = $('btnWakeRefresh');
  if (btn) btn.disabled = true;
  try {
    const w = await PS.wakeSources();
    const box = $('wakeBox');
    if (!w || !w.available) {
      box.innerHTML = '<div class="wake-empty">未获取到唤醒源信息（本机 powercfg 可能不支持或权限不足）。</div>';
      return;
    }
    let html = '';
    if (w.lastWake) html += '<div class="wake-line"><b>最近一次唤醒：</b>' + esc(w.lastWake) + '</div>';
    if (w.wakeArmedCount != null) html += '<div class="wake-line"><b>历史唤醒次数：</b>' + esc(String(w.wakeArmedCount)) + '</div>';
    if (w.devices && w.devices.length) {
      html += '<div class="wake-line" style="margin-top:6px"><b>允许唤醒的设备（' + w.devices.length + '）：</b></div>';
      html += w.devices.map((d) => '<div class="wake-line">· ' + esc(d) + '</div>').join('');
    }
    box.innerHTML = html;
  } catch (e) { $('wakeBox').textContent = '读取失败：' + (e && e.message || 'unknown'); }
  finally { if (btn) btn.disabled = false; }
}

// ---------- per-process power share ----------
async function refreshProcessShare() {
  const btn = $('btnProcRefresh');
  if (btn) btn.disabled = true;
  try {
    const r = await PS.processShare({ topN: 10 });
    const box = $('procBox');
    if (!r || !r.rows || !r.rows.length) {
      box.innerHTML = '<div class="wake-empty">' + esc((r && r.note) || '暂无进程 CPU 时间变化，稍后再试。') + '</div>';
      return;
    }
    const maxW = Math.max(...r.rows.map((x) => x.shareW), 1);
    let html = '<div class="tier-pill">估算 · 按 CPU 时间占比分摊整机 ' + fmt(r.totalW, 0) + ' W</div>';
    html += r.rows.map((x) => '<div class="proc-row"><span class="proc-name" title="' + esc(x.name) + '">' + esc(x.name) +
      '</span><span class="proc-track"><span class="proc-fill" style="width:' + (x.shareW / maxW * 100).toFixed(0) + '%"></span></span>' +
      '<span class="proc-w">' + fmt(x.shareW, 1) + ' W</span></div>').join('');
    html += '<div class="cal-note" style="margin-top:8px">' + esc(r.note || '') + '</div>';
    box.innerHTML = html;
  } catch (e) { $('procBox').textContent = '读取失败：' + (e && e.message || 'unknown'); }
  finally { if (btn) btn.disabled = false; }
}

// ---------- external power meter calibration ----------
function parseCalCsv(text) {
  const out = [];
  const lines = String(text).split(/\r?\n/);
  for (const line of lines) {
    if (!line.trim()) continue;
    const cols = line.split(',');
    if (cols.length < 2) continue;
    const raw = cols[0].trim().replace(/^"|"$/g, '');
    let t = Number(raw);
    if (!Number.isFinite(t)) { const p = Date.parse(raw); t = Number.isFinite(p) ? p : NaN; }
    const watts = Number(String(cols[1]).trim().replace(/^"|"$/g, ''));
    if (Number.isFinite(t) && Number.isFinite(watts) && watts > 0) out.push({ t, watts });
  }
  return out;
}
async function onCalFile(file) {
  const box = $('calBox');
  try {
    const text = await file.text();
    const external = parseCalCsv(text);
    if (!external.length) { box.textContent = 'CSV 无有效数据（需两列：时间戳,瓦数）。'; return; }
    const r = A.calibrate(history, external);
    if (!r || !r.valid) { box.textContent = '没有可与估算档对齐的样本（需在插电/估算状态下采样，且时间相近）。'; return; }
    if (r.reason === 'insufficient-pairs') {
      box.innerHTML = '<div class="cal-note">有效配对仅 ' + r.valid + ' 组，至少需要 3 组才能统计。</div>';
      return;
    }
    const sign = r.meanDeltaW > 0 ? '高估' : r.meanDeltaW < 0 ? '低估' : '一致';
    box.innerHTML = '<div class="cal-stat">' +
      '<div>有效配对 <b>' + r.valid + '</b></div>' +
      '<div>软件均值 <b>' + fmt(r.meanSoftwareW, 1) + '</b> W</div>' +
      '<div>功率计均值 <b>' + fmt(r.meanExternalW, 1) + '</b> W</div>' +
      '<div>平均偏差 <b>' + fmt(r.meanDeltaW, 1) + '</b> W（' + sign + '）</div>' +
      '<div>平均绝对偏差 <b>' + fmt(r.meanAbsW, 1) + '</b> W</div>' +
      '<div>RMS 偏差 <b>' + fmt(r.rmsW, 1) + '</b> W</div></div>' +
      '<div class="cal-note">仅对照估算档（estimated）；正值=软件高估，负值=软件低估。电池计实测读数为另一口径，不参与校准。</div>';
  } catch (e) { box.textContent = '解析失败：' + (e && e.message || 'unknown'); }
}

// ---------- local read-only API ----------
async function toggleLocalApi() {
  const btn = $('btnLocalApi');
  const hint = $('apiHint');
  btn.disabled = true;
  try {
    const st = await PS.localApiStatus();
    if (st && st.running) {
      await PS.localApiStop();
      btn.textContent = '启动';
      hint.innerHTML = '本地接口已停止。开启后可用脚本读取 <code>http://127.0.0.1:18760/api/snapshot</code>';
      toast('本地接口已停止');
    } else {
      const r = await PS.localApiStart(18760);
      if (r && r.ok) {
        btn.textContent = '停止';
        hint.innerHTML = '运行中：<code>http://127.0.0.1:' + r.port + '/api/snapshot</code> · /api/history · /api/health。仅本机只读。';
        toast('本地接口已启动');
      } else toast('启动失败：' + (r && r.msg || 'unknown'));
    }
  } catch (e) { toast('操作失败：' + (e && e.message || 'unknown')); }
  finally { btn.disabled = false; }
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
  // Added features wiring.
  pricePerKwh = Number(prefs0.pricePerKwh) || 0.6;
  const priceEl = $('priceInput');
  if (priceEl) {
    priceEl.value = String(pricePerKwh);
    priceEl.addEventListener('input', () => {
      const v = Number(priceEl.value);
      pricePerKwh = Number.isFinite(v) && v > 0 && v <= 100 ? v : 0;
      savePref({ pricePerKwh });
      updateCost();
    });
  }
  $('btnCopyDiag').addEventListener('click', copyDiagnostics);
  $('btnWakeRefresh').addEventListener('click', refreshWake);
  $('btnProcRefresh').addEventListener('click', refreshProcessShare);
  $('btnLocalApi').addEventListener('click', toggleLocalApi);
  if (PS.localApiStatus) PS.localApiStatus().then((st) => {
    if (st && st.running) {
      $('btnLocalApi').textContent = '停止';
      $('apiHint').innerHTML = '运行中：<code>http://127.0.0.1:' + st.port + '/api/snapshot</code> · /api/history · /api/health。仅本机只读。';
    }
  }).catch(() => {});
  if ($('btnCalPick') && $('calFile')) {
    $('btnCalPick').addEventListener('click', () => $('calFile').click());
    $('calFile').addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      if (f) onCalFile(f);
      e.target.value = '';
    });
  }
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
      wholeTier: whole.tier || 'unknown',
      wholeBreakdown: whole.breakdown || null });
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
