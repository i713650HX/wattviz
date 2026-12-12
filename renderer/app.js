'use strict';
// PowerScope renderer. All UI text is Chinese for the user; code text ASCII.

const $ = (id) => document.getElementById(id);
let latest = null;
let history = [];
let chartDrawn = false;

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
const PREFS_KEY = 'powerscope.prefs';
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

  // status
  $('statusDot').classList.add('live');
  $('statusText').textContent = '实时采样中 · 每 1.5 秒';

  // whole machine power: exact number on battery, RANGE on AC (never false precision).
  const tier = whole.tier || 'unknown';
  const wholeEl = $('wholeValue');
  if (tier === 'exact' && whole.value != null) {
    wholeEl.textContent = fmt(whole.value, 1);
    wholeEl.classList.remove('range');
  } else if (tier === 'estimated' && whole.low != null && whole.high != null) {
    wholeEl.textContent = Math.round(whole.low) + '–' + Math.round(whole.high);
    wholeEl.classList.add('range');
  } else {
    wholeEl.textContent = '--';
    wholeEl.classList.remove('range');
  }
  const tierBadge = $('wholeTierDot');
  tierBadge.className = 'tier-badge ' + tier;
  tierBadge.textContent = tier === 'exact' ? '硬件实测' : tier === 'estimated' ? '估算区间' : '无数据';
  tierBadge.title = whole.source || '';
  $('wholeSource').textContent = whole.source || '--';
  $('wholeNote').textContent = (whole.note || '') +
    (tier === 'estimated' ? '　插电无系统功率计；拔掉电源即可读到电池计真实整机功耗。' : '');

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
      if (v == null || !isFinite(v)) return;
      if (s.scale) v = v * s.scale;
      const x = xAt(i), y = yAt(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    if (!started) continue;
    ctx.strokeStyle = s.color; ctx.lineWidth = 2;
    ctx.lineJoin = 'round'; ctx.stroke();
    if (s.fill) {
      const pts = history.map((h, i) => {
        let v = h[s.key]; if (v == null || !isFinite(v)) v = 0;
        return [xAt(i), yAt(s.scale ? v * s.scale : v)];
      });
      ctx.beginPath(); ctx.moveTo(pts[0][0], padT + ih);
      pts.forEach((p) => ctx.lineTo(p[0], p[1]));
      ctx.lineTo(pts[pts.length - 1][0], padT + ih); ctx.closePath();
      ctx.fillStyle = s.fill; ctx.fill();
    }
  }
}

// ---------- wiring ----------
async function refreshNow() {
  try {
    const snap = await PS.getSnapshot();
    render(snap);
    toast('已刷新');
  } catch (e) { toast('刷新失败'); }
}

function init() {
  // Restore persisted theme before first paint.
  applyTheme(loadPrefs().theme || 'light');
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

  PS.onSample((d) => {
    render(d);
    history.push({ t: d.t, gpuW: d.gpu ? d.gpu.powerDrawW : 0, gpuTemp: d.gpu ? d.gpu.tempC : 0,
      cpuLoad: d.sys ? d.sys.cpu_load : 0, battPct: d.sys ? d.sys.batt_pct : 0,
      whole: d.diag && d.diag.whole ? d.diag.whole.value : null });
    if (history.length > 180) history.shift();
    renderChart();
  });

  PS.getHistory().then((h) => { history = h || []; renderChart(); });
  PS.start();

  let rz;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(renderChart, 120); });
}

document.addEventListener('DOMContentLoaded', init);
