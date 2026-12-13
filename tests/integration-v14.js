'use strict';
// CDP integration test for WattViz v1.4 features.
// Usage: node tests/integration-v14.js <wsUrl>
const wsUrl = process.argv[2];
if (!wsUrl) { console.error('need ws url'); process.exit(2); }

const ws = new WebSocket(wsUrl);
let id = 0;
const pending = new Map();
function cmd(method, params) {
  return new Promise((res, rej) => {
    const i = ++id;
    pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + method)); } }, 15000);
  });
}
function ev(expression) {
  return cmd('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true })
    .then((r) => {
      if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
      return r.result.result.value;
    });
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS  ' + name); pass++; }
  else { console.error('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); fail++; }
}
ws.onmessage = (e) => {
  const m = JSON.parse(e.data);
  if (m.id && pending.has(m.id)) { pending.get(m.id).res(m); pending.delete(m.id); }
};
ws.onerror = (e) => { console.error('ws error', e.message || e); process.exit(2); };

ws.onopen = async () => {
  try {
    await sleep(2000);

    // --- new UI surfaces -------------------------------------------------
    const tabs = await ev("document.querySelectorAll('.view-tab').length");
    check('three view tabs present', tabs === 3, String(tabs));
    const batt = await ev("document.getElementById('batteryBox').textContent");
    check('battery health panel populated', /%/.test(batt) && /Wh/.test(batt), batt.slice(0, 120));
    const authoritative = await ev("document.getElementById('batteryBox').textContent.includes('powercfg')");
    check('authoritative battery report source', authoritative === true, String(authoritative));
    // Energy needs at least two samples; wait for the integration instead of
    // assuming a fixed number of 1.5 s ticks have elapsed since startup.
    let energy = '--';
    for (let i = 0; i < 12 && energy === '--'; i++) {
      energy = await ev("document.getElementById('sessionEnergy').textContent");
      if (energy === '--') await sleep(500);
    }
    check('session energy integrated', /[\d.]/.test(energy) && energy !== '--', energy);
    const rt = await ev("typeof PS.batteryHealth === 'function' && typeof PS.reportList === 'function'");
    check('new IPC bridge exposed', rt === true, String(rt));

    // --- threshold preferences -------------------------------------------
    await ev("document.querySelector('#alertTempSeg button[data-v=\"80\"]').click()");
    const p = await ev("JSON.parse(localStorage.getItem('wattviz.prefs')).alertTemp");
    check('alert threshold persisted', p === 80, String(p));
    await ev("document.querySelector('#alertTempSeg button[data-v=\"0\"]').click()");

    // --- two short stress runs -> archive --------------------------------
    const before = await ev("PS.reportList().then(r=>r.length)");
    for (let run = 0; run < 2; run++) {
      await ev("document.getElementById('optDgpu').checked=false; document.getElementById('optIgpu').checked=false; document.getElementById('optCpu').checked=true;");
      await ev("document.querySelector('[data-view=stress]').click()");
      await sleep(150);
      await ev("document.getElementById('btnStressStart').click()");
      await sleep(6000);
      // Await the IPC (stop now waits for an in-flight sample to land) so the
      // second run never starts while the first manager is still finishing.
      await ev("PS.stressStop()");
      await sleep(800);
    }
    const after = await ev("PS.reportList().then(r=>r.length)");
    check('two stress reports archived', after >= before + 2, before + ' -> ' + after);

    const score = await ev("document.getElementById('rScore').textContent");
    check('report shows performance score', /^\d+$/.test(score), score);
    const energyReport = await ev("document.getElementById('rEnergy').textContent");
    check('report shows energy consumed', /[\d.]/.test(energyReport) && energyReport !== '--', energyReport);
    const parts = await ev("document.querySelectorAll('#rScoreParts .score-part').length");
    check('score breakdown has four parts', parts === 4, String(parts));

    // sampling must come back after both runs
    const status = await ev("document.getElementById('statusText').textContent");
    check('sampling resumes after stress runs', /实时采样/.test(status), status);

    // --- A/B comparison ---------------------------------------------------
    await ev("document.querySelector('[data-view=compare]').click()");
    await sleep(700);
    const compareVisible = await ev("!document.getElementById('view-compare').classList.contains('hide')");
    check('compare view visible', compareVisible === true, String(compareVisible));
    const optCount = await ev("document.getElementById('selReportA').options.length");
    check('report selectors populated', optCount >= 2, String(optCount));
    const cmp = await ev("document.getElementById('compareRows').textContent");
    check('A/B table rendered', /性能释放评分/.test(cmp) && /B/.test(cmp), cmp.slice(0, 120));
    const deltaCells = await ev("document.querySelectorAll('#compareRows .compare-row-delta').length");
    check('A/B delta column present', deltaCells >= 10, String(deltaCells));

    // --- dark mode regression --------------------------------------------
    await ev("localStorage.setItem('wattviz.prefs', JSON.stringify({theme:'light'})); document.documentElement.setAttribute('data-theme','light'); document.getElementById('btnTheme').textContent='☾';");
    await sleep(150);
    await ev("document.getElementById('btnTheme').click()");
    await sleep(200);
    const theme = await ev("document.documentElement.getAttribute('data-theme')");
    check('dark theme toggles', theme === 'dark', String(theme));
    const whiteEls = await ev("[...document.querySelectorAll('*')].filter(e=>getComputedStyle(e).backgroundColor==='rgb(255, 255, 255)').length");
    check('no pure-white elements in dark mode', whiteEls === 0, String(whiteEls));
  } catch (e) {
    console.error('  ERROR  ' + (e && e.stack || e));
    fail++;
  } finally {
    console.log('\nINTEGRATION v1.4 PASS ' + pass + ' / FAIL ' + fail);
    ws.close();
    setTimeout(() => process.exit(fail ? 1 : 0), 200);
  }
};
