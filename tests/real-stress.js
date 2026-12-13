'use strict';
// Real stress-run smoke test via CDP. Triggers a 10s dGPU + iGPU + CPU load,
// checks live readouts, report, energy/score, sampling recovery and worker
// cleanup. Usage: node tests/real-stress.js <wsUrl>
const { execSync } = require('child_process');
const wsUrl = process.argv[2];
const ws = new WebSocket(wsUrl);
let id = 0; const p = new Map();
function cmd(method, params) {
  return new Promise((res, rej) => {
    const i = ++id; p.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method, params }));
    setTimeout(() => { if (p.has(i)) { p.delete(i); rej(new Error('timeout ' + method)); } }, 15000);
  });
}
async function ev(expr) {
  const r = await cmd('Runtime.evaluate', { expression: expr, returnByValue: true, awaitPromise: true });
  if (r.result.exceptionDetails) throw new Error(JSON.stringify(r.result.exceptionDetails));
  return r.result.result.value;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { console.log('  PASS  ' + name); pass++; }
  else { console.error('  FAIL  ' + name + (detail ? ' -> ' + detail : '')); fail++; }
}
async function igpuPages() {
  const r = await fetch('http://127.0.0.1:9222/json');
  const all = await r.json();
  return all.filter((x) => /igpu-load\.html/.test(x.url || '')).length;
}
function workerCount() {
  try {
    const out = execSync('tasklist /FI "IMAGENAME eq cuda-worker.exe" /NH', { encoding: 'utf8' });
    return (out.match(/cuda-worker\.exe/g) || []).length;
  } catch (e) { return 0; }
}

ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id && p.has(m.id)) { p.get(m.id).res(m); p.delete(m.id); } };
ws.onopen = async () => {
  try {
    await ev("document.querySelector('[data-view=monitor]').click()");
    await sleep(300);
    const igpuBefore = await igpuPages();

    // Configure 10s, all three loads.
    await ev("document.querySelector('[data-view=stress]').click()");
    await sleep(200);
    await ev("document.querySelectorAll('#durSeg button')[0].click()"); // 10s
    await ev("document.getElementById('optDgpu').checked=true; document.getElementById('optIgpu').checked=true; document.getElementById('optCpu').checked=true;");
    await ev("document.getElementById('btnStressStart').click()");

    // Poll live GPU readouts; under a 3-way load the collector is slow, so
    // take the peak over several seconds instead of one early snapshot.
    let peakW = 0, peakUtil = 0, sawWorker = false, sawIgpu = false;
    for (let i = 0; i < 8; i++) {
      await sleep(1200);
      const w = parseFloat(await ev("document.getElementById('sGpuW').textContent")) || 0;
      const u = parseFloat(await ev("document.getElementById('sGpuUtil').textContent")) || 0;
      if (w > peakW) peakW = w;
      if (u > peakUtil) peakUtil = u;
      if (workerCount() > 0) sawWorker = true;
      if ((await igpuPages()) > igpuBefore) sawIgpu = true;
    }
    console.log('  live peak: GPU ' + peakW + 'W / util ' + peakUtil + '%');
    check('GPU real load > 20W', peakW > 20, 'peak=' + peakW);
    check('GPU util > 50%', peakUtil > 50, 'peak=' + peakUtil);
    check('CUDA worker running', sawWorker, 'saw=' + sawWorker);
    check('iGPU WebGL window opened', sawIgpu, 'saw=' + sawIgpu);

    // Wait for auto-finish + report (poll up to 90s: 3-way load is slow).
    let reportVisible = false;
    for (let i = 0; i < 45; i++) {
      reportVisible = await ev("!document.getElementById('reportPanel').classList.contains('hide')");
      if (reportVisible) break;
      await sleep(2000);
    }
    check('report auto-generated', reportVisible === true, String(reportVisible));
    const verdict = await ev("document.getElementById('reportVerdict').textContent");
    const steady = await ev("document.getElementById('rGpuSteady').textContent");
    const peak = await ev("document.getElementById('rGpuPeak').textContent");
    const score = await ev("document.getElementById('rScore').textContent");
    const energy = await ev("document.getElementById('rEnergy').textContent");
    console.log('  report: steady ' + steady + 'W / peak ' + peak + 'W / score ' + score + ' / energy ' + energy + ' / ' + verdict);
    check('report score present', /^[\d.]+$/.test(score) && score !== '--', score);
    check('report energy present', /[\d.]/.test(energy) && energy !== '--', energy);

    const status = await ev("document.getElementById('statusText').textContent");
    check('sampling resumed after run', /实时采样/.test(status), status);
    const igpuAfter = await igpuPages();
    check('iGPU window closed after run', igpuAfter <= igpuBefore, 'before=' + igpuBefore + ' after=' + igpuAfter);
    check('CUDA worker cleaned up', workerCount() === 0, 'count=' + workerCount());

    console.log('\nPASS ' + pass + ' / FAIL ' + fail);
    ws.close(); setTimeout(() => process.exit(fail ? 1 : 0), 200);
  } catch (e) {
    console.error('TEST ERROR', e.message);
    ws.close(); setTimeout(() => process.exit(2), 200);
  }
};
