'use strict';
// WattViz history view - renders long-term energy + attribution.
// Whole-system Wh accepts exact (battery gauge) and estimated (component-sum)
// buckets; the estimated share is shown explicitly so it is never mistaken
// for a hardware reading. GPU Wh is always a real nvidia-smi reading.
(function () {
  const $ = (id) => document.getElementById(id);
  let gran = 'day';
  let cache = null;

  function fmtDt(ts, granularity) {
    const d = new Date(ts);
    if (granularity === 'month') return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    return (d.getMonth() + 1) + '/' + d.getDate();
  }

  function renderBars(rows, field) {
    const box = $('histBars');
    if (!box) return;
    const data = (rows || []).filter((r) => r.wholeWh > 0 || r.gpuWh > 0).slice(-30);
    if (!data.length) {
      box.innerHTML = '<div style="color:var(--ink-3);font-size:13px;padding:18px 0">' +
        '暂无能耗记录。让软件运行一会儿即可按估算累计；拔电使用可记录电池计实测功耗。</div>';
      return;
    }
    const max = Math.max(0.0001, ...data.map((r) => r[field] || 0));
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    box.innerHTML = data.map((r) => {
      const v = r[field] || 0;
      const pct = Math.max(2, v / max * 100);
      const wh = v >= 1 ? v.toFixed(1) : v.toFixed(3);
      return '<div class="hist-row">' +
        '<span class="hist-label">' + esc(fmtDt(r.key, gran)) + '</span>' +
        '<div class="hist-track"><div class="hist-fill" style="width:' + pct.toFixed(1) + '%"></div></div>' +
        '<span class="hist-val">' + wh + ' Wh</span></div>';
    }).join('');
  }

  function renderAttribution(attr) {
    const box = $('histAttribution');
    if (!box) return;
    if (!attr || !attr.parts || !attr.parts.length) {
      box.textContent = '功耗变化不足 1 W，或尚未取得两次实测样本。';
      return;
    }
    const esc = (s) => String(s).replace(/[&<>"]/g, (c) =>
      ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' }[c]));
    box.innerHTML = attr.parts.map((p) => {
      const up = p.delta > 0;
      const sign = up ? '+' : '';
      const color = up ? 'var(--text-orange)' : 'var(--text-green)';
      return '<div class="attr-row"><span>' + esc(p.label) + '</span>' +
        '<span style="color:' + color + '">' + sign + p.delta.toFixed(1) + ' ' + esc(p.unit) + '</span>' +
        '<span class="attr-detail">' + p.before.toFixed(1) + ' → ' + p.after.toFixed(1) + '</span></div>';
    }).join('') + '<div class="attr-foot">' +
      (attr.honest === 'measured'
        ? '基于电池计实测整机 + GPU 实测分量对比。'
        : attr.honest === 'estimated'
          ? '整机分量为组合估算（GPU 实测 + CPU/平台模型），非电池计实测。'
          : '插电状态无整机实测，仅对比 GPU 实测分量。') + '</div>';
  }

  window.loadHistoryView = async function () {
    try {
      const d = await (window.PS && window.PS.getLongTerm ? window.PS.getLongTerm() : Promise.resolve(null));
      if (!d) return;
      cache = d;
      const rows = gran === 'month' ? d.months : d.days;
      const field = 'wholeWh';
      // Today = last day whole bucket (exact + estimated). If 0, show GPU.
      const lastDay = d.days.length ? d.days[d.days.length - 1] : null;
      const todayWhole = lastDay ? lastDay.wholeWh : 0;
      const todayEst = lastDay ? (lastDay.wholeWhEstimated || 0) : 0;
      const todayExact = Math.max(0, todayWhole - todayEst);
      const todayGpu = lastDay ? lastDay.gpuWh : 0;
      if ($('histTodayWh')) {
        $('histTodayWh').textContent = todayWhole > 0
          ? (todayWhole >= 1 ? todayWhole.toFixed(1) : todayWhole.toFixed(3))
          : (todayGpu >= 1 ? todayGpu.toFixed(1) : todayGpu.toFixed(3));
      }
      if ($('histSource')) {
        if (todayWhole > 0 && todayEst > 0 && todayExact > 0.001) {
          $('histSource').textContent = '今日整机累计（实测 ' + todayExact.toFixed(2) +
            ' + 估算 ' + todayEst.toFixed(2) + ' Wh）';
        } else if (todayWhole > 0 && todayEst > 0) {
          $('histSource').textContent = '今日整机累计（估算值，非实测）';
        } else if (todayWhole > 0) {
          $('histSource').textContent = '今日整机累计（电池计实测）';
        } else {
          $('histSource').textContent = '今日 GPU 累计（实测）';
        }
      }
      if ($('histDelta') && d.attribution && d.attribution.parts.length) {
        const top = d.attribution.parts[0];
        $('histDelta').textContent = top.label + ' ' + (top.delta > 0 ? '+' : '') + top.delta.toFixed(1) + ' ' + top.unit;
      } else if ($('histDelta')) {
        $('histDelta').textContent = '--';
      }
      if ($('histRange')) $('histRange').textContent = gran === 'month' ? '最近 12 个月' : '最近 30 天';
      renderBars(rows, field);
      renderAttribution(d.attribution);
    } catch (e) {
      if ($('histBars')) $('histBars').textContent = '读取历史失败：' + (e && e.message || e);
    }
  };

  document.addEventListener('DOMContentLoaded', () => {
    const seg = $('histSeg');
    if (seg) seg.querySelectorAll('button').forEach((b) => {
      b.addEventListener('click', () => {
        gran = b.dataset.v || 'day';
        seg.querySelectorAll('button').forEach((x) => x.classList.toggle('on', x === b));
        window.loadHistoryView && window.loadHistoryView();
      });
    });
    const btnMini = $('btnMini');
    if (btnMini) btnMini.addEventListener('click', () => {
      window.PS && window.PS.miniToggle && window.PS.miniToggle();
    });
  });
})();
