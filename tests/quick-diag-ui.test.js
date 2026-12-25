'use strict';
// QUICK DIAG v1 DOM-wiring simulation. Run: node tests/quick-diag-ui.test.js
// No Electron / no real GUI: mocks the DOM and IPC surface to verify the
// one-click button actually sets 180s + dgpu/cpu and renders the conclusion.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const analytics = require('../analytics');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}
async function atest(name, fn) {
  try { await fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

function makeEl(id, data) {
  const set = new Set();
  return {
    id, checked: false, disabled: false, textContent: '', innerHTML: '',
    className: '', title: '', value: '', style: {}, dataset: data || {},
    parentNode: { className: '' },
    classList: {
      add: (c) => set.add(c), remove: (c) => set.delete(c),
      toggle: (c, v) => (v === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (v ? set.add(c) : set.delete(c))),
      contains: (c) => set.has(c)
    },
    _handlers: {},
    addEventListener(ev, fn) { this._handlers[ev] = fn; },
    getBoundingClientRect() { return { width: 400, height: 200 }; },
    getContext() {
      return { setTransform() {}, clearRect() {}, beginPath() {}, moveTo() {}, lineTo() {},
        stroke() {}, fillText() {}, fillStyle: '', strokeStyle: '', lineWidth: 1, font: '', textAlign: '' };
    }
  };
}

const nodes = {};
const $ = (id) => (nodes[id] || (nodes[id] = makeEl(id)));
const segButtons = {
  durSeg: [10, 30, 60, 120, 180].map((v) => makeEl('dur' + v, { v: String(v) })),
  tempSeg: [80, 88, 95].map((v) => makeEl('temp' + v, { v: String(v) })),
  btn: [makeEl('tab0', { view: 'monitor' }), makeEl('tab1', { view: 'stress' })]
};
let stressStartOpts = null;
let stateHandler = null;
let toasts = [];
let prefs = {};
let lastCsv = '';
const document = {
  readyState: 'complete',
  querySelectorAll(sel) {
    if (sel === '.view-tab') return segButtons.btn;
    const m = /^#(durSeg|tempSeg) button$/.exec(sel);
    return m ? segButtons[m[1]] : [];
  },
  createElement() { return { click() {}, set href(v) {}, set download(v) {} }; },
  addEventListener() {}
};
class Blob {
  constructor(parts) { lastCsv = parts.join(''); }
}
const URL = { createObjectURL: () => 'blob:mock', revokeObjectURL() {} };
const PS = {
  stressStart: async (opts) => { stressStartOpts = opts; return { ok: true }; },
  stressWorkerReady: async () => true,
  onStressSample() {},
  onStressState(fn) { stateHandler = fn; }
};
const sandbox = {
  console, document, PS, Blob, URL,
  $,
  A: analytics,
  esc: (s) => String(s == null ? '' : s),
  fmt: (v, d) => (v == null ? '--' : Number(v).toFixed(d || 0)),
  cssVar: (k, d) => d || '#000',
  toast: (m) => toasts.push(m),
  loadPrefs: () => prefs,
  savePref: (p) => { prefs = Object.assign(prefs, p); },
  navigator: {},
  window: { devicePixelRatio: 1, addEventListener() {} },
  setTimeout, clearTimeout
};
const code = fs.readFileSync(path.join(__dirname, '..', 'renderer', 'stress-ui.js'), 'utf8');
vm.runInNewContext(code, sandbox, { filename: 'stress-ui.js' });

(async () => {
  console.log('\n=== QUICK DIAG v1 UI wiring ===');

  await $('btnQuickDiag')._handlers.click();
  test('one-click passes 180s / 88C / dgpu+cpu only', () => {
    assert(stressStartOpts, 'PS.stressStart was not called');
    assert.strictEqual(stressStartOpts.duration, 180);
    assert.strictEqual(stressStartOpts.tempCeiling, 88);
    assert.strictEqual(JSON.stringify(stressStartOpts.mode),
      JSON.stringify({ dgpu: true, igpu: false, cpu: true, fpu: false, mem: false, cache: false }));
    assert.strictEqual($('btnStressStart').disabled, true);
    assert.strictEqual($('btnQuickDiag').disabled, true, 'quick-diag button should be disabled while running');
  });

  let sampleReport;
  test('report event renders Chinese one-line conclusion and evidence', () => {
    sampleReport = {
      seconds: 180, samples: 18, reason: 'duration reached',
      mode: { dgpu: true, igpu: false, cpu: true, fpu: false, mem: false, cache: false },
      power: { gpuPeak: 115, gpuSteady: 105, gpuAvg: 108, wholePeak: 175, wholeSteady: 168,
        wholeLow: 145, wholeHigh: 198, wholeTier: 'estimated' },
      thermal: { peak: 78, steady: 76, min: 62, cpuPeak: 91, cpuSteady: 88, cpuSource: 'WMI', guard: 'GPU+CPU' },
      clock: { peak: 2500, steady: 2490, dropPct: 0.4 },
      verdict: 'Stable - sustainably holding boost clocks', tempCeiling: 88,
      dataQuality: { level: 'good', note: '' },
      energy: { wh: 8.4, whExact: 0, whEstimated: 8.4 }
    };
    assert(stateHandler, 'stress state handler not registered');
    stateHandler({ running: false, report: sampleReport });
    assert($('diagConclusion').classList.contains('hide') === false, 'conclusion card stayed hidden');
    assert($('diagConclLine').textContent.indexOf('性能释放稳定') >= 0, $('diagConclLine').textContent);
    assert($('diagConclEvidence').innerHTML.indexOf('组合估算') >= 0, 'estimated tier not labelled');
    assert($('diagConclAdvice').innerHTML.indexOf('无需调参') >= 0, 'advice not rendered');
    assert.strictEqual($('btnQuickDiag').disabled, false, 'quick-diag button should re-enable after run');
  });

  test('exported CSV includes plain-language conclusion and advice', () => {
    lastCsv = '';
    $('btnExportReport')._handlers.click();
    assert(lastCsv.indexOf('conclusion,value') >= 0, 'conclusion section missing');
    assert(lastCsv.indexOf('cause,stable') >= 0, 'cause missing');
    assert(lastCsv.indexOf('headline,性能释放稳定') >= 0, 'headline missing: ' + lastCsv.slice(-400));
    assert(lastCsv.indexOf('evidence_1,') >= 0, 'evidence missing');
    assert(lastCsv.indexOf('advice_1,') >= 0, 'advice missing');
    assert(lastCsv.indexOf('whole_confidence,估算') >= 0, 'confidence tier missing');
  });

  await atest('starting a new run hides stale conclusion', async () => {
    $('diagConclusion').classList.remove('hide');
    await $('btnQuickDiag')._handlers.click();
    assert($('diagConclusion').classList.contains('hide'));
  });

  console.log('QUICK DIAG UI: PASS ' + pass + ' / FAIL ' + fail + '\n');
  process.exit(fail ? 1 : 0);
})();
