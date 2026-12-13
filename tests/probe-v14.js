'use strict';
const wsUrl = process.argv[2];
const ws = new WebSocket(wsUrl);
let id = 0; const pending = new Map();
function ev(expression) {
  return new Promise((res, rej) => {
    const i = ++id; pending.set(i, { res, rej });
    ws.send(JSON.stringify({ id: i, method: 'Runtime.evaluate', params: { expression, returnByValue: true, awaitPromise: true } }));
    setTimeout(() => { if (pending.has(i)) { pending.delete(i); rej(new Error('timeout ' + expression)); } }, 8000);
  }).then(r => {
    if (r.result.exceptionDetails) return 'EXC: ' + JSON.stringify(r.result.exceptionDetails.exception);
    return r.result.result.value;
  });
}
ws.onmessage = e => { const m = JSON.parse(e.data); if (m.id && pending.has(m.id)) { pending.get(m.id).res(m); pending.delete(m.id); } };
ws.onopen = async () => {
  const exprs = [
    "[...document.scripts].map(s=>s.src).join(',')",
    "typeof window.WattAnalytics",
    "typeof A",
    "typeof history",
    "history.length",
    "document.getElementById('sessionEnergy').textContent",
    "typeof renderReport",
    "typeof loadReports",
    "JSON.stringify(stressReport && stressReport.score)",
    "PS.reportList().then(r=>JSON.stringify(r.slice(0,2)))",
    "PS.reportList().then(r=>PS.reportGet(r[0].id).then(x=>JSON.stringify(x && x.id)))"
  ];
  for (const x of exprs) {
    try { console.log(x, '=>', await ev(x)); } catch (e) { console.log(x, '=> ERR', e.message); }
  }
  ws.close(); process.exit(0);
};
