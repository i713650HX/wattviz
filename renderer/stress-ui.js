'use strict';
// WattViz stress-test UI controller. Loaded after app.js; reuses $ / toast.

let stressDuration = 30;
let stressTemp = 88;
let stressSamples = [];
let stressRunning = false;
let stressReport = null;

function setSeg(segId, value) {
  document.querySelectorAll('#' + segId + ' button').forEach((b) => {
    b.classList.toggle('on', Number(b.dataset.v) === Number(value));
  });
}

function stressCanvas() {
  const cv = $('stressChart');
  if (!cv) return;
  const dpr = window.devicePixelRatio || 1;
  const rect = cv.getBoundingClientRect();
  if (!rect.width) return;
  cv.width = rect.width * dpr;
  cv.height = rect.height * dpr;
  const ctx = cv.getContext('2d');
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  const W = rect.width, H = rect.height;
  const padL = 36, padR = 10, padT = 12, padB = 20;
  const iw = W - padL - padR, ih = H - padT - padB;
  ctx.clearRect(0, 0, W, H);
  ctx.font = '10px -apple-system, Segoe UI, sans-serif';
  const cInk3 = cssVar('--ink-3', '#a1a1a6');
  const cBorder = cssVar('--card-border', '#e6e8eb');
  const cAccent = cssVar('--accent', '#0071e3');
  const cPurple = cssVar('--purple', '#8e5cf7');
  ctx.fillStyle = cInk3;
  ctx.textAlign = 'right';
  const maxW = Math.max(60, ...stressSamples.map((s) => Math.max(s.gpuW || 0, s.whole || 0)));
  const yTop = Math.ceil(maxW / 20) * 20 || 60;
  // grid + axis
  for (let i = 0; i <= 4; i++) {
    const y = padT + (ih * i / 4);
    ctx.strokeStyle = cBorder;
    ctx.beginPath(); ctx.moveTo(padL, y); ctx.lineTo(W - padR, y); ctx.stroke();
    ctx.fillText(String(Math.round(yTop * (4 - i) / 4)), padL - 6, y + 3);
  }
  if (stressSamples.length < 2) return;
  const n = stressSamples.length;
  const xOf = (i) => padL + (iw * i / Math.max(1, n - 1));
  const yOf = (v) => padT + ih - (Math.min(v, yTop) / yTop) * ih;
  function line(key, color, width) {
    ctx.strokeStyle = color; ctx.lineWidth = width || 2;
    ctx.beginPath();
    // BUGFIX: track the first *drawn* point, not index 0. When early samples
    // have no value (e.g. whole power unavailable), using i===0 made the line
    // start from canvas origin and drew a false diagonal.
    let started = false;
    stressSamples.forEach((s, i) => {
      const v = s[key];
      if (v == null || !isFinite(v)) return;
      const x = xOf(i), y = yOf(v);
      if (!started) { ctx.moveTo(x, y); started = true; } else ctx.lineTo(x, y);
    });
    if (started) ctx.stroke();
  }
  line('whole', cPurple, 2);
  line('gpuW', cAccent, 2.2);
}

function renderStressSample(s) {
  stressSamples.push(s);
  if (stressSamples.length > 300) stressSamples.shift();
  $('sGpuW').textContent = fmt(s.gpuW, 1);
  $('sGpuUtil').textContent = fmt(s.gpuUtil, 0);
  $('sGpuTemp').textContent = fmt(s.gpuTemp, 0);
  const cpuTempEl = $('sCpuTemp');
  if (cpuTempEl) {
    const hasCpuTemp = s.cpuTempSrc && Number(s.cpuTemp) >= 20 && Number(s.cpuTemp) <= 125;
    cpuTempEl.textContent = hasCpuTemp ? fmt(s.cpuTemp, 0) : '--';
    const srcEl = $('sCpuTempSrc');
    if (srcEl) srcEl.textContent = hasCpuTemp ? '实测' : '无传感器';
  }
  $('sGpuClock').textContent = fmt(s.gpuClock, 0);
  $('sCpuLoad').textContent = fmt(s.cpuLoad, 0);
  $('sWhole').textContent = s.whole != null ? fmt(s.whole, 0) : '--';
  $('sWholeTier').textContent = s.wholeTier === 'exact' ? '实测'
    : s.wholeTier === 'estimated' ? '估算' : '无实测';
  $('stressClock').textContent = fmt(s.t, 0) + 's';
  const pct = stressDuration > 0 ? Math.min(100, (s.t / stressDuration) * 100) : 0;
  $('stressBar').style.width = pct.toFixed(1) + '%';
  stressCanvas();
}

function renderReport(r) {
  stressReport = r;
  if (!r || r.error) { toast('测试无有效数据'); return; }
  $('reportPanel').classList.remove('hide');
  $('reportReason').textContent = '持续 ' + r.seconds + 's · ' + (r.reason || '');
  const v = $('reportVerdict');
  v.textContent = r.verdict || '--';
  v.className = 'verdict' + (/Thermal|limited/i.test(r.verdict || '') ? ' warn' : '');
  $('rGpuSteady').textContent = fmt(r.power.gpuSteady, 1);
  $('rGpuPeak').textContent = fmt(r.power.gpuPeak, 1);
  const p = r.power;
  if (p.wholeSteady != null && p.wholeTier === 'estimated') {
    const lo = p.wholeLow != null ? fmt(p.wholeLow, 0) : '?';
    const hi = p.wholeHigh != null ? fmt(p.wholeHigh, 0) : '?';
    $('rWholeSteady').textContent = lo + '–' + hi;
    $('rWholeNote').textContent = '组合估算值（GPU 实测 + CPU/平台模型），非电池计实测 · 峰值 ' + fmt(p.wholePeak, 0) + ' W';
  } else if (p.wholeSteady != null) {
    $('rWholeSteady').textContent = fmt(p.wholeSteady, 0);
    $('rWholeNote').textContent = '峰值 ' + fmt(p.wholePeak, 0) + ' W · 电池计实测';
  } else {
    $('rWholeSteady').textContent = '--';
    $('rWholeNote').textContent = '无可用整机数据';
  }
  $('rTempPeak').textContent = fmt(r.thermal.peak, 0);
  $('rTempSteady').textContent = fmt(r.thermal.steady, 0);
  $('rClockDrop').textContent = fmt(r.clock.dropPct, 1);
  $('rClockPeak').textContent = fmt(r.clock.peak, 0);
  $('rClockSteady').textContent = fmt(r.clock.steady, 0);
  const sc = r.score || (A.scoreStress ? A.scoreStress(r) : null);
  if (sc && sc.score != null) {
    $('rScore').textContent = sc.score.toFixed(0);
    $('rScore').parentNode.className = 'score-num ' + (sc.score >= 85 ? 'good' : sc.score >= 70 ? '' : sc.score >= 50 ? 'warn' : 'bad');
    $('rScoreGrade').textContent = sc.grade + ' · 功率维持 / 频率稳定 / 温度余量 / 数据可信度';
    $('rScoreParts').innerHTML = sc.parts.map((p) =>
      '<span class="score-part">' + p.label + ' <b>' + p.score + '/' + p.max + '</b> · ' + p.detail + '</span>').join('');
  } else {
    $('rScore').textContent = '--';
    $('rScoreGrade').textContent = '--';
    $('rScoreParts').innerHTML = '';
  }
  const e = r.energy;
  $('rEnergy').textContent = e && e.wh != null
    ? (e.lowWh !== e.highWh ? e.lowWh.toFixed(2) + '–' + e.highWh.toFixed(2) : e.wh.toFixed(2))
    : '--';
  let hint = '基于 ' + r.samples + ' 次采样，稳态取后 60% 数据';
  if (r.thermal && r.thermal.guard) hint += ' · 温度保护：' + r.thermal.guard;
  if (r.dataQuality && r.dataQuality.note) hint += ' · ' + r.dataQuality.note;
  $('reportHint').textContent = hint;

  // QUICK DIAG v1: plain-language conclusion from measured data.
  const box = $('diagConclusion');
  if (box && typeof A.explainReport === 'function') {
    const d = A.explainReport(r);
    const tag = $('diagConclTag');
    tag.textContent = d.cause === 'insufficient' ? '样本不足'
      : d.cause === 'temperature' ? '温度限制'
      : d.cause === 'power' ? '功率限制'
      : d.cause === 'mixed' ? '温度 + 功率'
      : d.cause === 'mild' ? '接近上限' : '性能释放稳定';
    tag.className = 'diag-concl-tag ' + d.cause;
    $('diagConclConf').textContent = '整机数据：' + d.wholeConfidence;
    $('diagConclLine').textContent = d.headline;
    $('diagConclEvidence').innerHTML = d.evidence.map((x) =>
      '<div class="diag-concl-ev">' + esc(x) + '</div>').join('');
    $('diagConclAdvice').innerHTML = d.advice.map((x) =>
      '<div class="diag-concl-ad">' + esc(x) + '</div>').join('');
    box.classList.remove('hide');
  } else if (box) {
    box.classList.add('hide');
  }
}

function setStressRunning(on) {
  stressRunning = on;
  $('btnStressStart').disabled = on;
  $('btnStressStop').disabled = !on;
  const qd = $('btnQuickDiag');
  if (qd) qd.disabled = on;
  document.querySelectorAll('.load-opt input').forEach((i) => { i.disabled = on; });
  document.querySelectorAll('.seg button').forEach((b) => { b.disabled = on; });
}

async function startStress() {
  const mode = {
    dgpu: $('optDgpu').checked,
    igpu: $('optIgpu').checked,
    cpu: $('optCpu').checked,
    fpu: $('optFpu') ? $('optFpu').checked : false,
    mem: $('optMem') ? $('optMem').checked : false,
    cache: $('optCache') ? $('optCache').checked : false
  };
  if (!mode.dgpu && !mode.igpu && !mode.cpu && !mode.fpu && !mode.mem && !mode.cache) {
    toast('请至少选择一项负载'); return;
  }
  savePref({ loads: mode });
  if (mode.dgpu) {
    const ready = await PS.stressWorkerReady();
    if (!ready) { toast('独显负载组件缺失'); return; }
  }
  stressSamples = [];
  stressReport = null;
  $('reportPanel').classList.add('hide');
  const concl = $('diagConclusion');
  if (concl) concl.classList.add('hide');
  $('stressBar').style.width = '0%';
  const r = await PS.stressStart({ mode, duration: stressDuration, tempCeiling: stressTemp });
  if (!r || !r.ok) { toast('启动失败: ' + (r && r.error ? r.error : '未知错误')); return; }
  setStressRunning(true);
  toast('满载测试已开始');
}

async function stopStress() {
  await PS.stressStop();
  toast('正在停止并生成报告…');
}

// QUICK DIAG v1: one click = sensible loads, 180s, 88C, then the same stress
// pipeline produces a report with a plain-language conclusion.
async function startQuickDiag() {
  if (stressRunning) { toast('测试进行中，请先停止'); return; }
  stressDuration = 180;
  stressTemp = 88;
  setSeg('durSeg', stressDuration);
  setSeg('tempSeg', stressTemp);
  $('ceilingLabel').textContent = stressTemp;
  ['dgpu', 'igpu', 'cpu', 'fpu', 'mem', 'cache'].forEach((k) => {
    const el = $('opt' + k[0].toUpperCase() + k.slice(1));
    if (el) el.checked = (k === 'dgpu' || k === 'cpu');
  });
  savePref({ duration: stressDuration, temp: stressTemp,
    loads: { dgpu: true, igpu: false, cpu: true, fpu: false, mem: false, cache: false } });
  await startStress();
}

function copyConclusion() {
  if (!stressReport || typeof A.explainReport !== 'function') { toast('暂无结论'); return; }
  const d = A.explainReport(stressReport);
  const text = [d.headline, '', '证据：', ...d.evidence.map((x) => '- ' + x),
    '', '建议：', ...d.advice.map((x) => '- ' + x)].join('\n');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(text)
      .then(() => toast('结论已复制'))
      .catch(() => toast('复制失败'));
  } else {
    toast('当前环境不支持复制');
  }
}

function exportReport() {
  if (!stressReport || stressReport.error) { toast('暂无报告'); return; }
  const r = stressReport;
  const rows = [
    ['metric', 'value', 'unit'],
    ['duration_s', r.seconds, 's'],
    ['samples', r.samples, 'count'],
    ['reason', r.reason, ''],
    ['mode_dgpu', r.mode.dgpu ? 1 : 0, ''],
    ['mode_igpu', r.mode.igpu ? 1 : 0, ''],
    ['mode_cpu', r.mode.cpu ? 1 : 0, ''],
    ['mode_fpu', r.mode.fpu ? 1 : 0, ''],
    ['mode_mem', r.mode.mem ? 1 : 0, ''],
    ['mode_cache', r.mode.cache ? 1 : 0, ''],
    ['gpu_power_steady', r.power.gpuSteady, 'W'],
    ['gpu_power_peak', r.power.gpuPeak, 'W'],
    ['gpu_temp_peak', r.thermal.peak, 'C'],
    ['gpu_temp_steady', r.thermal.steady, 'C'],
    ['cpu_temp_peak', r.thermal.cpuPeak == null ? '' : r.thermal.cpuPeak, 'C'],
    ['cpu_temp_steady', r.thermal.cpuSteady == null ? '' : r.thermal.cpuSteady, 'C'],
    ['cpu_temp_source', r.thermal.cpuSource || '', ''],
    ['temp_guard', r.thermal.guard || '', ''],
    ['gpu_clock_peak', r.clock.peak, 'MHz'],
    ['gpu_clock_steady', r.clock.steady, 'MHz'],
    ['gpu_clock_drop', r.clock.dropPct, '%'],
    ['whole_steady', r.power.wholeSteady == null ? '' : r.power.wholeSteady, 'W'],
    ['whole_peak', r.power.wholePeak == null ? '' : r.power.wholePeak, 'W'],
    ['whole_low', r.power.wholeLow == null ? '' : r.power.wholeLow, 'W'],
    ['whole_high', r.power.wholeHigh == null ? '' : r.power.wholeHigh, 'W'],
    ['whole_source_tier', r.power.wholeTier || '', ''],
    ['score', r.score ? r.score.score : '', '/100'],
    ['energy_wh', r.energy ? r.energy.wh : '', 'Wh'],
    ['energy_wh_exact', r.energy ? (r.energy.whExact || 0) : '', 'Wh'],
    ['energy_wh_estimated', r.energy ? (r.energy.whEstimated || 0) : '', 'Wh'],
    ['temp_ceiling', r.tempCeiling || '', 'C'],
    ['verdict', r.verdict, '']
  ];
  // Raw samples
  rows.push([], ['t_s', 'gpu_W', 'gpu_temp_C', 'gpu_util_pct', 'gpu_clock_MHz', 'cpu_load_pct', 'cpu_temp_C', 'cpu_temp_source', 'whole_W', 'whole_low_W', 'whole_high_W', 'whole_tier']);
  stressSamples.forEach((s) => rows.push([s.t, s.gpuW, s.gpuTemp, s.gpuUtil, s.gpuClock, s.cpuLoad,
    s.cpuTempSrc ? s.cpuTemp : '', s.cpuTempSrc || '', s.whole == null ? '' : s.whole,
    s.wholeLow == null ? '' : s.wholeLow, s.wholeHigh == null ? '' : s.wholeHigh, s.wholeTier]));
  // QUICK DIAG v1.1: keep the plain-language conclusion with the exported data.
  if (typeof A !== 'undefined' && typeof A.explainReport === 'function') {
    const d = A.explainReport(r);
    rows.push([], ['conclusion', 'value'],
      ['cause', d.cause],
      ['headline', d.headline],
      ['whole_confidence', d.wholeConfidence]);
    d.evidence.forEach((x, i) => rows.push(['evidence_' + (i + 1), x]));
    d.advice.forEach((x, i) => rows.push(['advice_' + (i + 1), x]));
  }
  // Reuse csvRow from app.js when present (CSV formula-injection guard).
  const serialize = typeof csvRow === 'function' ? csvRow : (row) => row.map((c) => {
    const v = String(c == null ? '' : c);
    const safe = /^[\s]*[=+\-@]/.test(v) ? "'" + v : v;
    return /[",\n\r]/.test(safe) ? '"' + safe.replace(/"/g, '""') + '"' : safe;
  }).join(',');
  const csv = '\ufeff' + rows.map(serialize).join('\r\n');
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = 'WattViz-stress-' + Date.now() + '.csv';
  a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
  toast('报告已导出');
}

function initStress() {
  // Restore persisted stress-test settings.
  const prefs = loadPrefs();
  if ([10, 30, 60, 120, 180].includes(Number(prefs.duration))) {
    stressDuration = Number(prefs.duration);
  }
  if ([80, 88, 95].includes(Number(prefs.temp))) {
    stressTemp = Number(prefs.temp);
  }
  if (prefs.loads && typeof prefs.loads === 'object') {
    ['dgpu', 'igpu', 'cpu', 'fpu', 'mem', 'cache'].forEach((k) => {
      const el = $('opt' + k[0].toUpperCase() + k.slice(1));
      if (el && typeof prefs.loads[k] === 'boolean') el.checked = prefs.loads[k];
    });
  }
  setSeg('durSeg', stressDuration);
  setSeg('tempSeg', stressTemp);
  $('ceilingLabel').textContent = stressTemp;

  document.querySelectorAll('.view-tab').forEach((tab) => {
    tab.addEventListener('click', () => {
      document.querySelectorAll('.view-tab').forEach((t) => t.classList.toggle('active', t === tab));
      const v = tab.dataset.view;
      ['monitor', 'stress', 'compare', 'history'].forEach((name) => {
        const el = $('view-' + name);
        if (el) el.classList.toggle('hide', v !== name);
      });
      if (v === 'stress') setTimeout(stressCanvas, 60);
      if (v === 'compare' && typeof loadReports === 'function') loadReports();
      if (v === 'history' && typeof loadHistoryView === 'function') loadHistoryView();
    });
  });
  document.querySelectorAll('#durSeg button').forEach((b) => b.addEventListener('click', () => {
    stressDuration = Number(b.dataset.v); setSeg('durSeg', stressDuration);
    savePref({ duration: stressDuration });
  }));
  document.querySelectorAll('#tempSeg button').forEach((b) => b.addEventListener('click', () => {
    stressTemp = Number(b.dataset.v); setSeg('tempSeg', stressTemp);
    $('ceilingLabel').textContent = stressTemp;
    savePref({ temp: stressTemp });
  }));
  $('btnStressStart').addEventListener('click', startStress);
  $('btnStressStop').addEventListener('click', stopStress);
  $('btnExportReport').addEventListener('click', exportReport);
  // QUICK DIAG v1
  const qd = $('btnQuickDiag');
  if (qd) qd.addEventListener('click', startQuickDiag);
  const cc = $('btnCopyConclusion');
  if (cc) cc.addEventListener('click', copyConclusion);
  PS.onStressSample(renderStressSample);
  PS.onStressState((state) => {
    // Intermediate notes (collect warnings etc.) have no running/report field.
    // Only a terminal state (running:false with a report, or explicit reason)
    // should end the UI session.
    if (state.running === true) return;
    if (state.report) {
      setStressRunning(false);
      $('stressClock').textContent = '已停止';
      $('stressBar').style.width = '100%';
      renderReport(state.report);
    } else if (state.reason) {
      setStressRunning(false);
      $('stressClock').textContent = '已停止';
      toast(state.reason);
    }
    // state.note -> ignore (intermediate diagnostic)
  });
  let rz;
  window.addEventListener('resize', () => { clearTimeout(rz); rz = setTimeout(stressCanvas, 120); });
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initStress);
} else {
  initStress();
}
