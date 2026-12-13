'use strict';
// CDP-driven integration test against a running dev build.
// Run with electron started with --remote-debugging-port=<port>, pass the page ws URL.
// Usage: node tests/integration.js <wsUrl>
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
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + method)); } }, 12000);
  });
}
function ev(expr) {
  return cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true })
    .then((r) => { if (r.result && r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails)); return r.result.result.value; });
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

ws.onopen = async () => {
  try {
    // 1. Baseline: sampling active, status shows live.
    await sleep(1800);
    let status = await ev("document.getElementById('statusText').textContent");
    check('startup status is live', /实时采样/.test(status), status);
    let dotLive = await ev("document.getElementById('statusDot').classList.contains('live')");
    check('status dot live at startup', dotLive === true, String(dotLive));

    // 2. Pause button freezes sampling.
    await ev("document.getElementById('btnPause').click()");
    await sleep(300);
    status = await ev("document.getElementById('statusText').textContent");
    check('pause button shows paused status', /暂停/.test(status), status);
    let btnText = await ev("document.getElementById('btnPause').textContent");
    check('pause button icon switched to play', btnText === '▶', btnText);
    // history should stop growing while paused
    const before = await ev("document.getElementById('histCount').textContent");
    await sleep(3500);
    const after = await ev("document.getElementById('histCount').textContent");
    check('history frozen while paused', before === after, before + ' -> ' + after);

    // 3. Resume.
    await ev("document.getElementById('btnPause').click()");
    await sleep(200);
    status = await ev("document.getElementById('statusText').textContent");
    check('resume button restores live status', /实时采样/.test(status), status);
    btnText = await ev("document.getElementById('btnPause').textContent");
    check('pause button icon restored', btnText === '⏸', btnText);
    const before2 = await ev("document.getElementById('histCount').textContent");
    await sleep(3500);
    const after2 = await ev("document.getElementById('histCount').textContent");
    check('history grows after resume', before2 !== after2, before2 + ' -> ' + after2);

    // 4. BUG1 regression: stress start pauses sampling; stop must resume it.
    // Pick CPU-only to avoid needing CUDA worker / iGPU window side effects.
    await ev("document.getElementById('optDgpu').checked=false; document.getElementById('optIgpu').checked=false; document.getElementById('optCpu').checked=true;");
    await ev("document.querySelector('[data-view=stress]').click()");
    await sleep(200);
    await ev("document.getElementById('btnStressStart').click()");
    await sleep(2000);
    status = await ev("document.getElementById('statusText').textContent");
    check('status shows stress running', /满载测试/.test(status), status);
    // Stop it.
    await ev("document.getElementById('btnStressStop').click()");
    // Under full load a collector call may be in flight; stop() waits up to
    // 5s for it. Poll for the live status instead of a fixed short sleep.
    status = '';
    for (let i = 0; i < 16; i++) {
      await sleep(500);
      status = await ev("document.getElementById('statusText').textContent");
      if (/实时采样/.test(status)) break;
    }
    check('BUG1: sampling resumes after stress stop', /实时采样/.test(status), status);
    dotLive = await ev("document.getElementById('statusDot').classList.contains('live')");
    check('BUG1: status dot live after stress stop', dotLive === true, String(dotLive));
    const reportVisible = await ev("!document.getElementById('reportPanel').classList.contains('hide')");
    check('report panel shown after stop', reportVisible === true, String(reportVisible));

    // 5. Export buttons exist and are wired.
    const histBtn = await ev("!!document.getElementById('btnExportHistory')");
    check('history export button present', histBtn === true, String(histBtn));

    // 6. Dark mode still works after all changes. Force a known starting state
    // (prefs persist across runs) before asserting the toggle direction.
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
    console.log('\nINTEGRATION PASS ' + pass + ' / FAIL ' + fail);
    ws.close();
    setTimeout(() => process.exit(fail ? 1 : 0), 200);
  }
};
ws.onerror = (e) => { console.error('ws error', e.message || e); process.exit(2); };
