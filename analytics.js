'use strict';
// WattViz analytics - pure functions, no Electron / no side effects.
// Everything here is unit-testable with plain Node.
// All code identifiers and comments are ASCII-only.

// Integrate instantaneous watts over elapsed time into watt-hours.
// Two time bases are used in the app:
//   'ms' - live history uses epoch milliseconds
//   's'  - stress samples use elapsed seconds
// Both EXACT (battery gauge) and ESTIMATED (component-sum) samples are
// integrated, but tracked separately so the UI can state how much of the total
// is measured vs estimated. Anything 'unavailable' contributes zero.
function integrateEnergy(samples, unit) {
  const list = Array.isArray(samples) ? samples : [];
  const ms = unit !== 's';
  let lastT = null;
  let wh = 0, lowWh = 0, highWh = 0, gpuWh = 0;
  let whExact = 0, whEstimated = 0;
  let intervals = 0, seconds = 0;

  for (const s of list) {
    if (!s || typeof s !== 'object') continue;
    const t = Number(s.t);
    // BUGFIX: t=0 is a valid first stress sample (elapsed seconds). Rejecting
    // it discarded the first interval and under-reported energy.
    if (!Number.isFinite(t) || t < 0) continue;
    if (lastT !== null) {
      const dt = ms ? (t - lastT) / 1000 : t - lastT;
      // Ignore clock jumps / paused sessions. A 1.5s live interval or a 1s
      // stress interval should never be minutes long.
      if (dt > 0 && dt <= 30) {
        const h = dt / 3600;
        intervals++;
        seconds += dt;
        // Exact (battery gauge) and estimated (component-sum) both count, but
        // are accumulated separately. 'unavailable' rows contribute zero.
        // wholeLow/wholeHigh carry the estimate band; exact rows mirror value.
        const tier = s.wholeTier;
        const mid = Number(s.whole);
        const isExact = tier === 'exact';
        const isEst = tier === 'estimated';
        if ((isExact || isEst) && Number.isFinite(mid) && mid > 0) {
          wh += mid * h;
          const lo = isEst && Number.isFinite(Number(s.wholeLow)) && Number(s.wholeLow) > 0
            ? Number(s.wholeLow) : mid;
          const hi = isEst && Number.isFinite(Number(s.wholeHigh)) && Number(s.wholeHigh) > 0
            ? Number(s.wholeHigh) : mid;
          lowWh += lo * h;
          highWh += hi * h;
          if (isExact) whExact += mid * h; else whEstimated += mid * h;
        }
        const gpuW = Number(s.gpuW);
        if (Number.isFinite(gpuW) && gpuW > 0) gpuWh += gpuW * h;
      }
    }
    lastT = t;
  }
  return {
    wh: +wh.toFixed(3),
    lowWh: +lowWh.toFixed(3),
    highWh: +highWh.toFixed(3),
    gpuWh: +gpuWh.toFixed(3),
    whExact: +whExact.toFixed(3),
    whEstimated: +whEstimated.toFixed(3),
    intervals,
    seconds: +seconds.toFixed(1)
  };
}

// Performance-release score (0..100) from a stress report.
// Deliberately explains every point so the number is auditable, not magic.
function scoreStress(report) {
  if (!report || report.error || !report.power || !report.thermal || !report.clock) {
    return { score: null, grade: 'no data', parts: [] };
  }
  const p = report.power, t = report.thermal, c = report.clock;
  const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
  const parts = [];

  // 40 pts: how much of the observed GPU peak is sustained.
  const peak = Number(p.gpuPeak) || 0;
  const steady = Number(p.gpuSteady) || 0;
  const sustain = peak > 0 ? clamp(steady / peak, 0, 1) : 0;
  parts.push({
    label: 'GPU 功率维持', max: 40,
    score: +(40 * sustain).toFixed(1),
    detail: peak > 0 ? steady.toFixed(1) + ' / ' + peak.toFixed(1) + ' W' : '无 GPU 读数'
  });

  // 30 pts: clock stability under load.
  const drop = clamp(Number(c.dropPct) || 0, 0, 100);
  parts.push({
    label: '频率稳定性', max: 30,
    score: +(30 * (1 - drop / 100)).toFixed(1),
    detail: '回落 ' + drop.toFixed(1) + '%'
  });

  // 20 pts: thermal headroom against the configured ceiling.
  // BUGFIX: a 20 C safety margin counts as full marks. The old linear-to-
  // ceiling formula penalised a healthy 70 C run on an 88 C limit.
  const ceiling = Number(report.tempCeiling) || 88;
  const temp = Number(t.steady) || 0;
  const headroom = temp > 0 ? clamp((ceiling - temp) / 20, 0, 1) : 0.5;
  parts.push({
    label: '温度余量', max: 20,
    score: +(20 * headroom).toFixed(1),
    detail: temp > 0 ? '稳态 ' + temp.toFixed(0) + ' / 上限 ' + ceiling + ' C' : '无温度读数'
  });

  // 10 pts: power-delivery confidence. Three tiers: exact battery-gauge (1.0),
  // component-sum estimate (0.7), no whole-system data at all (0.45).
  // Sample count also matters: a 2-point run under heavy load is not as
  // trustworthy as a full dataset, so scale confidence by sample sufficiency.
  const tier = p.wholeTier;
  const baseConf = tier === 'exact' ? 1 : (tier === 'estimated' ? 0.7 : 0.45);
  // 8+ samples = full confidence; 2 samples = half. Under full load the
  // collector may only yield a couple of points, so don't overstate the score.
  const n = Number(report.samples);
  const sampleFactor = Number.isFinite(n) && n > 0 ? clamp(n / 8, 0.5, 1) : 0.5;
  const conf = clamp(baseConf * sampleFactor, 0, 1);
  parts.push({
    label: '数据可信度', max: 10,
    score: +(10 * conf).toFixed(1),
    detail: (tier === 'exact' ? '电池计实测' : tier === 'estimated' ? '组合估算' : '无整机数据')
      + ' · ' + (Number.isFinite(n) ? n + ' 点采样' : '样本未知')
  });

  const score = +clamp(parts.reduce((a, b) => a + b.score, 0), 0, 100).toFixed(1);
  const grade = score >= 85 ? '优秀' : score >= 70 ? '良好' : score >= 50 ? '一般' : '受限';
  return { score, grade, parts };
}

// Threshold rules. Returns at most one alert per rule; the UI owns cooldown.
function checkThresholds(sample, cfg) {
  const c = cfg || {};
  const s = sample || {};
  const out = [];
  const temp = Number(s.gpuTemp);
  const tempLimit = Number(c.temp);
  if (tempLimit > 0 && Number.isFinite(temp) && temp >= tempLimit) {
    out.push({ kind: 'temp', level: 'warn', text: 'GPU 温度 ' + temp.toFixed(0) + ' C 达到阈值 ' + tempLimit + ' C' });
  }
  const whole = Number(s.whole);
  const wholeLimit = Number(c.whole);
  if (wholeLimit > 0 && Number.isFinite(whole) && whole >= wholeLimit) {
    out.push({ kind: 'whole', level: 'warn', text: '整机功耗 ' + whole.toFixed(0) + ' W 达到阈值 ' + wholeLimit + ' W' });
  }
  return out;
}

// Pick the highest *real* temperature from the available sensors for thermal
// safety. Only values from a known hardware source count; a missing / zero
// reading never produces a fabricated number. Returns { c, source } where
// source is '' when no sensor is available.
function effectiveTemp(sample) {
  const s = sample || {};
  let best = 0, source = '';
  const gpu = Number(s.gpuTemp);
  if (Number.isFinite(gpu) && gpu >= 20 && gpu <= 125) { best = gpu; source = 'GPU'; }
  const cpu = Number(s.cpuTemp);
  const cpuSrc = String(s.cpuTempSrc || '');
  // A CPU reading is trusted only when the collector reported a real sensor
  // source - a bare number with no source is treated as unavailable.
  if (cpuSrc && Number.isFinite(cpu) && cpu >= 20 && cpu <= 125 && cpu > best) {
    best = cpu; source = 'CPU (' + cpuSrc + ')';
  }
  return { c: best, source };
}

// Median runtime across recent battery samples, ignoring AC / invalid rows.
function batteryRuntimeTrend(samples, windowSize) {
  const list = Array.isArray(samples) ? samples : [];
  const n = windowSize || 6;
  const vals = list.slice(-n)
    .map((s) => Number(s && s.runtimeMin))
    .filter((v) => Number.isFinite(v) && v > 0)
    .sort((a, b) => a - b);
  if (!vals.length) return null;
  const mid = Math.floor(vals.length / 2);
  return vals.length % 2 ? vals[mid] : +((vals[mid - 1] + vals[mid]) / 2).toFixed(1);
}

function compareReports(a, b) {
  // A corrupted or partial archive must never crash the compare view.
  if (!a || !b || a.error || b.error || !a.power || !b.power ||
      !a.thermal || !b.thermal || !a.clock || !b.clock) return null;
  const num = (v) => (v == null || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
  const sa = scoreStress(a), sb = scoreStress(b);
  const rows = [
    { label: '性能释放评分', a: sa.score, b: sb.score, unit: '', higherBetter: true },
    { label: 'GPU 稳态功耗', a: num(a.power.gpuSteady), b: num(b.power.gpuSteady), unit: 'W', higherBetter: true },
    { label: 'GPU 峰值功耗', a: num(a.power.gpuPeak), b: num(b.power.gpuPeak), unit: 'W', higherBetter: true },
    { label: '整机稳态', a: num(a.power.wholeSteady), b: num(b.power.wholeSteady), unit: 'W', higherBetter: false },
    { label: '温度峰值', a: num(a.thermal.peak), b: num(b.thermal.peak), unit: 'C', higherBetter: false },
    { label: '温度稳态', a: num(a.thermal.steady), b: num(b.thermal.steady), unit: 'C', higherBetter: false },
    { label: '频率峰值', a: num(a.clock.peak), b: num(b.clock.peak), unit: 'MHz', higherBetter: true },
    { label: '频率稳态', a: num(a.clock.steady), b: num(b.clock.steady), unit: 'MHz', higherBetter: true },
    { label: '频率回落', a: num(a.clock.dropPct), b: num(b.clock.dropPct), unit: '%', higherBetter: false },
    { label: '测试能耗', a: num(a.energy && a.energy.wh), b: num(b.energy && b.energy.wh), unit: 'Wh', higherBetter: false }
  ];
  return rows.map((r) => {
    const delta = r.a != null && r.b != null ? +(r.b - r.a).toFixed(1) : null;
    let better = null;
    if (delta != null && Math.abs(delta) > 0.05) better = r.higherBetter ? delta > 0 : delta < 0;
    return { ...r, delta, better };
  });
}

// Cost of measured/estimated energy at a given CNY-per-kWh tariff.
// Returns null for non-positive / non-finite input or an excessive tariff.
// Pure: never mutates its arguments.
function costEstimate(energyWh, pricePerKwh) {
  const wh = Number(energyWh);
  const price = Number(pricePerKwh);
  if (!Number.isFinite(wh) || wh <= 0) return null;
  if (!Number.isFinite(price) || price <= 0 || price > 100) return null;
  const kwh = +(wh / 1000).toFixed(4);
  return {
    kwh,
    cost: +(kwh * price).toFixed(2),
    currency: 'CNY',
    pricePerKwh: price
  };
}

// Align wall-meter readings with estimated-tier software samples.
// Only 'estimated' samples count: battery-gauge ('exact') readings use a
// different measurement basis and must never be compared to AC wall power.
// Each external point maps to its closest estimated sample within 5 s; each
// sample is paired at most once, with its closest external point (dedupe).
// delta = software - external, so a positive value means software overstated
// the draw. Returns null statistics when fewer than 3 pairs survive.
function calibrate(samples, external) {
  const sl = Array.isArray(samples) ? samples : [];
  const el = Array.isArray(external) ? external : [];
  const maxDt = 5000;
  const insufficient = {
    valid: 0, reason: 'insufficient-pairs', meanDeltaW: null, meanAbsW: null,
    rmsW: null, meanSoftwareW: null, meanExternalW: null,
    sampleTiers: 'estimated-only'
  };

  const est = [];
  for (const s of sl) {
    if (!s || typeof s !== 'object') continue;
    if (s.wholeTier !== 'estimated') continue;
    const t = Number(s.t);
    const w = Number(s.whole);
    if (!Number.isFinite(t) || !Number.isFinite(w)) continue;
    est.push({ t, w });
  }
  if (!est.length) return insufficient;

  // One pass over external points: nearest sample within the time window,
  // then keep only the closest external point per sample index.
  const best = new Map();
  for (const e of el) {
    if (!e || typeof e !== 'object') continue;
    const t = Number(e.t);
    const watts = Number(e.watts);
    if (!Number.isFinite(t) || !Number.isFinite(watts)) continue;
    let idx = -1, dist = Infinity;
    for (let i = 0; i < est.length; i++) {
      const d = Math.abs(t - est[i].t);
      if (d < dist) { dist = d; idx = i; }
    }
    if (idx < 0 || dist > maxDt) continue;
    const prev = best.get(idx);
    if (!prev || dist < prev.dist) best.set(idx, { dist, extW: watts, sw: est[idx].w });
  }

  const deltas = [], softs = [], exts = [];
  for (const p of best.values()) {
    deltas.push(p.sw - p.extW);
    softs.push(p.sw);
    exts.push(p.extW);
  }
  const valid = deltas.length;
  const round1 = (v) => +v.toFixed(1);
  if (valid < 3) return { ...insufficient, valid };
  const sum = (arr) => arr.reduce((a, b) => a + b, 0);
  return {
    valid,
    meanDeltaW: round1(sum(deltas) / valid),
    meanAbsW: round1(sum(deltas.map(Math.abs)) / valid),
    rmsW: round1(Math.sqrt(sum(deltas.map((d) => d * d)) / valid)),
    meanSoftwareW: round1(sum(softs) / valid),
    meanExternalW: round1(sum(exts) / valid),
    sampleTiers: 'estimated-only'
  };
}

// QUICK DIAG v1: translate a stress report into one plain-language conclusion.
// Pure: never mutates the report, never fabricates a sensor reading.
// Measured vs estimated whole-system power is always labelled explicitly.
function explainReport(report) {
  const insufficient = (evidence) => ({
    cause: 'insufficient',
    headline: '样本太少，这次测不出瓶颈，建议重跑 3 分钟一键诊断',
    evidence: evidence || [],
    advice: ['确保散热口无遮挡，跑满 3 分钟再看结论。'],
    wholeConfidence: '数据不足'
  });
  if (!report || report.error || !report.power || !report.thermal || !report.clock) {
    return insufficient([]);
  }
  const p = report.power, t = report.thermal, c = report.clock;
  const n = Number(report.samples) || 0;
  const gpuSteady = Number(p.gpuSteady) || 0;
  const tempSteady = Number(t.steady) || 0;
  const ceiling = Number(report.tempCeiling) || 88;
  const drop = Number(c.dropPct) || 0;
  if (n < 4 || gpuSteady <= 0) {
    return insufficient(['有效采样 ' + n + ' 点，GPU 稳态 ' + p.gpuSteady + ' W']);
  }
  const f1 = (v) => Number(v).toFixed(1);
  const wholeLabel = p.wholeTier === 'exact' ? '电池计实测'
    : p.wholeTier === 'estimated' ? '组合估算（非电池计实测）' : '无整机读数';
  const wholeText = p.wholeSteady != null
    ? '整机稳态 ' + (p.wholeTier === 'estimated'
        ? f1(p.wholeLow) + '-' + f1(p.wholeHigh) : f1(p.wholeSteady)) + ' W（' + wholeLabel + '）'
    : '整机功耗：' + wholeLabel;
  const evidence = [
    'GPU 稳态 ' + f1(gpuSteady) + ' W / 峰值 ' + f1(p.gpuPeak) + ' W',
    '频率 ' + Math.round(c.peak) + ' -> ' + Math.round(c.steady) + ' MHz（回落 ' + f1(drop) + '%）',
    'GPU 稳态 ' + f1(tempSteady) + ' C / 峰值 ' + f1(t.peak) + ' C · 上限 ' + ceiling + ' C',
    wholeText,
    t.cpuSteady != null ? 'CPU 稳态 ' + f1(t.cpuSteady) + ' C（' + (t.cpuSource || '传感器') + '）' : 'CPU 温度：无传感器',
    '基于 ' + n + ' 点采样' + (report.dataQuality && report.dataQuality.note ? ' · ' + report.dataQuality.note : '')
  ];
  if (report.reason) evidence.push('结束原因：' + report.reason);
  const wholeConfidence = p.wholeTier === 'exact' ? '实测'
    : p.wholeTier === 'estimated' ? '估算' : '部分实测';

  let cause, headline, advice;
  if (tempSteady >= ceiling - 2) {
    cause = 'temperature';
    headline = '温度到顶了：GPU 稳态 ' + f1(tempSteady) + ' C，逼近 ' + ceiling + ' C 上限，频率回落 ' + f1(drop) + '%';
    advice = [
      '先解决散热：清灰、抬高机身、保证进/出风口不被挡。',
      '温度没降下来之前，提高功耗墙只会更热、更容易降频。'
    ];
  } else if (drop > 12 && tempSteady < ceiling - 8) {
    cause = 'power';
    headline = '卡在功率墙：温度只有 ' + f1(tempSteady) + ' C，但频率回落 ' + f1(drop) + '%，GPU 稳态 ' + f1(gpuSteady) + ' W';
    advice = [
      '插电并切到高性能电源模式再测一次。',
      'N 卡若机型与驱动支持，可在 WattViz 里适度提高 GPU 功率上限（需管理员），改前确认散热余量。'
    ];
  } else if (drop > 12) {
    cause = 'mixed';
    headline = '温度和功率一起压着：' + f1(tempSteady) + ' C、频率回落 ' + f1(drop) + '%';
    advice = [
      '先改善散热，再考虑提高功率上限。',
      '插电 + 高性能电源模式，复测一次看是否改善。'
    ];
  } else if (drop > 4) {
    cause = 'mild';
    headline = '基本稳，接近上限：频率小幅回落 ' + f1(drop) + '%，温度 ' + f1(tempSteady) + ' C';
    advice = [
      '日常创作、本地推理这个状态正常，不必折腾。',
      '想要更稳可插电 + 高性能电源模式，再跑一次对比。'
    ];
  } else {
    cause = 'stable';
    headline = '性能释放稳定：频率回落仅 ' + f1(drop) + '%，GPU 稳态 ' + f1(gpuSteady) + ' W，温度 ' + f1(tempSteady) + ' C';
    advice = [
      '当前散热和供电都跟得上，无需调参。',
      '可把这份报告存进历史对比，以后复查是否退化。'
    ];
  }
  return { cause, headline, evidence, advice, wholeConfidence };
}

const API = {
  integrateEnergy, scoreStress, checkThresholds, batteryRuntimeTrend, compareReports,
  effectiveTemp, costEstimate, calibrate, explainReport
};
if (typeof module !== 'undefined' && module.exports) module.exports = API;
// Renderer uses the same file via a plain script tag (contextIsolation on).
if (typeof window !== 'undefined') window.WattAnalytics = API;
