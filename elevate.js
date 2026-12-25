'use strict';
// Windows UAC elevation command builder + error normalization.
// Pure module so it can be unit-tested without launching Electron.

// BUGFIX v1.2.0: packaged builds have no extra arguments. Passing
// `-ArgumentList ""` makes PowerShell fail with "Cannot bind argument to
// parameter 'ArgumentList' because it is an empty string", so omit the flag
// entirely when there are no arguments.
function buildElevateCommand(exe, args) {
  const safeExe = String(exe || '').replace(/"/g, '');
  if (!safeExe) return '';
  let cmd = 'Start-Process -FilePath "' + safeExe + '" -Verb RunAs -ErrorAction Stop';
  const safeArgs = String(args || '').trim();
  if (safeArgs) cmd += ' -ArgumentList ' + safeArgs;
  return cmd;
}

// Never surface raw PowerShell command lines in a user-facing toast.
function friendlyElevateError(err) {
  const msg = String((err && (err.stderr || err.message)) || err || '');
  if (/canceled by the user|cancelled by the user/i.test(msg)) {
    return { ok: false, msg: '已取消管理员授权', detail: '' };
  }
  if (/access is denied|0x80070005|requires elevation/i.test(msg)) {
    return { ok: false, msg: '提权被系统拒绝，请检查 UAC 设置', detail: msg.slice(0, 200) };
  }
  return { ok: false, msg: '提权失败，请检查 UAC 或以管理员身份运行', detail: msg.slice(0, 200) };
}

module.exports = { buildElevateCommand, friendlyElevateError };
