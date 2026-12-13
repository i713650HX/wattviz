'use strict';
// WattViz report archive / A-B comparison controller.
// Loaded after app.js and stress-ui.js; reuses $ / toast / fmt / esc.

let archivedReports = [];

function fmtCmp(v, unit) {
  if (v == null || !isFinite(Number(v))) return '--';
  return Number(v).toFixed(1) + (unit ? ' ' + unit : '');
}

function modeLabel(mode) {
  if (!mode) return '';
  const parts = [];
  if (mode.dgpu) parts.push('独显');
  if (mode.igpu) parts.push('核显');
  if (mode.cpu) parts.push('CPU');
  return parts.join('+') || '无负载';
}

async function loadReports() {
  const list = await PS.reportList();
  archivedReports = Array.isArray(list) ? list : [];
  const sa = $('selReportA'), sb = $('selReportB');
  const prevA = sa.value, prevB = sb.value;
  const opts = archivedReports.map((r) => {
    const t = new Date(r.savedAt);
    const when = t.toLocaleString('zh-CN', { hour12: false });
    const score = r.score != null ? Math.round(r.score) + '分' : '--';
    return '<option value="' + esc(r.id) + '">' + esc(when) + ' · ' + esc(modeLabel(r.mode)) +
      ' · ' + Math.round(r.seconds || 0) + 's · ' + score + '</option>';
  }).join('');
  sa.innerHTML = opts;
  sb.innerHTML = opts;
  if (archivedReports.length > 1) {
    const ids = archivedReports.map((r) => r.id);
    let nextA = ids.includes(prevA) ? prevA : ids[1];
    let nextB = ids.includes(prevB) ? prevB : ids[0];
    // BUGFIX: after a report is added/removed, the remembered A and B can
    // converge onto the SAME still-valid id, leaving the compare table blank
    // ("select two different reports"). If they collide, keep B and move A
    // to another report so the A/B view always shows a real comparison.
    if (nextA === nextB) {
      nextA = ids.find((id) => id !== nextB) || nextA;
    }
    sa.value = nextA;
    sb.value = nextB;
  }
  $('reportCount').textContent = archivedReports.length + ' 份';
  $('reportList').innerHTML = archivedReports.length
    ? archivedReports.map((r) => '<div class="report-item">' +
        '<span class="report-item-time">' + new Date(r.savedAt).toLocaleString('zh-CN', { hour12: false }) + '</span>' +
        '<span class="report-item-main">' + esc(modeLabel(r.mode)) + ' · ' + Math.round(r.seconds || 0) + 's · ' +
        (r.verdict ? esc(r.verdict) : '') + '</span>' +
        '<span class="report-item-score">' + (r.score != null ? Math.round(r.score) : '--') + '</span></div>').join('')
    : '暂无存档，先去跑一次满载测试。';
  await renderCompare();
}

async function renderCompare() {
  const a = $('selReportA').value, b = $('selReportB').value;
  const box = $('compareRows');
  if (!a || !b || a === b) {
    $('compareSub').textContent = '请选择两份不同的报告';
    box.textContent = '请选择两份不同的报告后显示逐项对比。';
    return;
  }
  const rows = await PS.reportCompare(a, b);
  if (!rows) {
    $('compareSub').textContent = '读取失败';
    box.textContent = '报告读取失败。';
    return;
  }
  const ra = archivedReports.find((x) => x.id === a);
  const rb = archivedReports.find((x) => x.id === b);
  $('compareSub').textContent = (ra ? modeLabel(ra.mode) : 'A') + ' → ' + (rb ? modeLabel(rb.mode) : 'B');
  const unitOf = (r) => r.unit || '';
  box.innerHTML = '<div class="compare-row compare-row-head">' +
      '<span>指标</span><span class="compare-row-num">A</span><span class="compare-row-num">B</span>' +
      '<span class="compare-row-delta">B − A</span></div>' +
    rows.map((r) => {
      const cls = r.better === true ? 'better' : r.better === false ? 'worse' : '';
      const sign = r.delta != null && r.delta > 0 ? '+' : '';
      const delta = r.delta == null ? '--' : sign + r.delta.toFixed(1) + (unitOf(r) ? ' ' + unitOf(r) : '');
      return '<div class="compare-row">' +
        '<span class="compare-row-label">' + esc(r.label) + '</span>' +
        '<span class="compare-row-num">' + fmtCmp(r.a, unitOf(r)) + '</span>' +
        '<span class="compare-row-num">' + fmtCmp(r.b, unitOf(r)) + '</span>' +
        '<span class="compare-row-delta ' + cls + '">' + delta + '</span></div>';
    }).join('');
}

function initCompare() {
  $('selReportA').addEventListener('change', renderCompare);
  $('selReportB').addEventListener('change', renderCompare);
  $('btnRefreshReports').addEventListener('click', loadReports);
  $('btnDelReport').addEventListener('click', async () => {
    const b = $('selReportB').value;
    if (!b) { toast('没有可删除的报告'); return; }
    const r = await PS.reportDelete(b);
    toast(r && r.ok ? '报告已删除' : '删除失败');
    await loadReports();
  });
  loadReports();
}

if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', initCompare);
} else {
  initCompare();
}
