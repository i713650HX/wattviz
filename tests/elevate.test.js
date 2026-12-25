'use strict';
// ELEVATE BUGFIX v1.2.0. Run: node tests/elevate.test.js
const assert = require('assert');
const { buildElevateCommand, friendlyElevateError } = require('../elevate');

let pass = 0, fail = 0;
function test(name, fn) {
  try { fn(); console.log('  PASS  ' + name); pass++; }
  catch (e) { console.error('  FAIL  ' + name + '\n        ' + e.message); fail++; }
}

console.log('\n=== ELEVATE command + error normalization ===');

test('packaged build omits -ArgumentList entirely', () => {
  const cmd = buildElevateCommand('C:\\Users\\YouHa\\AppData\\Local\\Programs\\WattViz\\WattViz.exe', '');
  assert(cmd.includes('Start-Process -FilePath "C:\\Users\\YouHa\\AppData\\Local\\Programs\\WattViz\\WattViz.exe" -Verb RunAs -ErrorAction Stop'));
  assert(!cmd.includes('-ArgumentList'), 'empty -ArgumentList must not be emitted: ' + cmd);
});

test('dev build passes quoted app directory', () => {
  const cmd = buildElevateCommand('C:\\Program Files\\electron\\electron.exe', '"C:\\Users\\YouHa\\my app"');
  assert(cmd.includes('-ArgumentList "C:\\Users\\YouHa\\my app"'), cmd);
  assert(cmd.includes('"C:\\Program Files\\electron\\electron.exe"'), cmd);
});

test('empty exe yields empty command', () => {
  assert.strictEqual(buildElevateCommand('', ''), '');
});

test('UAC cancellation maps to short Chinese message', () => {
  const r = friendlyElevateError(new Error('Command failed: powershell.exe ... The operation was canceled by the user'));
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.msg, '已取消管理员授权');
  assert.strictEqual(r.detail, '');
});

test('access denied maps to UAC hint', () => {
  const r = friendlyElevateError(new Error('Access is denied'));
  assert(r.msg.indexOf('UAC') >= 0, r.msg);
});

test('generic error does not leak raw PowerShell command line', () => {
  const r = friendlyElevateError(new Error('Command failed: C:\\WINDOWS\\System32\\WindowsPowerShell\\v1.0\\powershell.exe -NoProfile -Command Start-Process ...'));
  assert(r.msg.indexOf('powershell.exe') < 0, r.msg);
  assert(r.msg.indexOf('Start-Process') < 0, r.msg);
  assert(r.msg.indexOf('提权失败') >= 0, r.msg);
});

console.log('ELEVATE: PASS ' + pass + ' / FAIL ' + fail + '\n');
process.exit(fail ? 1 : 0);
