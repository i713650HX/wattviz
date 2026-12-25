#!/usr/bin/env python3
"""One-shot local delivery for WattViz: build -> verify -> copy -> silent install -> verify installed.

Usage:
  python install_local.py                       # full pipeline with default markers
  python install_local.py --skip-build          # reuse existing dist installer
  python install_local.py --marker "main.js:foo" # extra asar marker check (repeatable)

Hard requirement from Yo: every code change must end with a working, installed
build. No half-finished features, no manual follow-up steps.
"""
import argparse
import ctypes
import hashlib
import json
import os
import shutil
import subprocess
import sys
import time
from ctypes import wintypes

ROOT = os.path.dirname(os.path.abspath(__file__))
E_DIR = r"E:\软件工具\安装版\WattViz"
INSTALLED_ASAR = os.path.join(
    os.environ.get("LOCALAPPDATA", os.path.expanduser("~\\AppData\\Local")),
    "Programs", "WattViz", "resources", "app.asar")
DIST_ASAR = os.path.join(ROOT, "dist", "win-unpacked", "resources", "app.asar")

DEFAULT_MARKERS = [
    "main.js:buildElevateCommand(exe, args)",
    "main.js:friendlyElevateError(e)",
    "elevate.js:-ArgumentList",
    "analytics.js:function explainReport",
    "renderer/index.html:id=\"btnQuickDiag\"",
    "renderer/stress-ui.js:QUICK DIAG v1.1",
    "renderer/stress-ui.js:if (qd) qd.disabled = on;",
]

u = ctypes.windll.user32
WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)


def window_text(h):
    n = u.GetWindowTextLengthW(h)
    buf = ctypes.create_unicode_buffer(n + 1)
    u.GetWindowTextW(h, buf, n + 1)
    return buf.value


def class_name(h):
    buf = ctypes.create_unicode_buffer(256)
    u.GetClassNameW(h, buf, 256)
    return buf.value


def window_pid(h):
    p = wintypes.DWORD()
    u.GetWindowThreadProcessId(h, ctypes.byref(p))
    return p.value


def list_windows():
    out = []
    def cb(h, _):
        if u.IsWindowVisible(h):
            out.append((h, window_pid(h), window_text(h)))
        return True
    u.EnumWindows(WNDENUMPROC(cb), 0)
    return out


def close_running_app():
    """Gracefully close WattViz so NSIS can replace app.asar."""
    closed = False
    for h, pid, title in list_windows():
        if title.startswith("WattViz") and "安装" not in title:
            u.PostMessageW(h, 0x0010, 0, 0)  # WM_CLOSE
            closed = True
    if not closed:
        return
    for _ in range(20):
        time.sleep(0.4)
        if not [1 for h, pid, t in list_windows() if t.startswith("WattViz") and "安装" not in t]:
            return
    # Fallback: kill lingering child processes holding files.
    subprocess.run(["taskkill", "/IM", "WattViz.exe", "/F"],
                   stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    time.sleep(1)


def click_installer_finish(clicked):
    """NSIS assisted installer can sit on the Finish page even with /S.
    PostMessage (async) + per-button once-only guard avoids re-entering a
    closing wizard."""
    for h, pid, title in list_windows():
        if "WattViz" not in title or "安装" not in title:
            continue
        def cb(c, _):
            if class_name(c) == "Button" and "完成" in window_text(c) and c not in clicked:
                u.PostMessageW(c, 0x00F5, 0, 0)  # BM_CLICK
                clicked.add(c)
                print("  clicked Finish on NSIS wizard")
            return True
        u.EnumChildWindows(h, WNDENUMPROC(cb), 0)


def sha256(path):
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1 << 20), b""):
            h.update(chunk)
    return h.hexdigest()


def verify_asar(asar_path, expected_version, markers):
    js = r"""
const asar=require('@electron/asar');
const p=process.argv[1];
const marks=JSON.parse(process.argv[2]);
const pkg=JSON.parse(asar.extractFile(p,'package.json').toString());
if(pkg.version!==process.argv[3]){console.error('VERSION MISMATCH '+pkg.version+' != '+process.argv[3]);process.exit(2)}
for(const m of marks){const [f,s]=m.split(':');let txt;try{txt=asar.extractFile(p,f).toString()}catch(e){console.error('MISS FILE '+f);process.exit(3)}
if(!txt.includes(s)){console.error('MISS MARK '+f+' -> '+s);process.exit(4)}}
console.log('ASAR OK '+pkg.version+' ('+marks.length+' markers)');
"""
    r = subprocess.run(["node", "-e", js, asar_path, json.dumps(markers), expected_version],
                       cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        raise RuntimeError("asar verify failed: " + (r.stderr or r.stdout).strip())
    print("  " + r.stdout.strip())


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--skip-build", action="store_true")
    ap.add_argument("--marker", action="append", default=[])
    args = ap.parse_args()

    version = json.load(open(os.path.join(ROOT, "package.json"), encoding="utf-8"))["version"]
    installer = os.path.join(ROOT, "dist", "WattViz Setup %s.exe" % version)
    markers = DEFAULT_MARKERS + args.marker

    print("[1/6] Close running WattViz")
    close_running_app()

    if not args.skip_build:
        print("[2/6] Build installer")
        builder = os.path.join(ROOT, "node_modules", ".bin", "electron-builder.cmd")
        r = subprocess.run([builder, "--win", "--x64", "--publish", "never"],
                           cwd=ROOT, capture_output=True, text=True)
        if r.returncode != 0:
            print(r.stdout[-1500:], r.stderr[-1500:])
            raise RuntimeError("electron-builder failed")
        print("  build OK")
    else:
        print("[2/6] Skip build")

    print("[3/6] Verify dist asar")
    verify_asar(DIST_ASAR, version, markers)

    print("[4/6] Copy installer to E drive")
    os.makedirs(E_DIR, exist_ok=True)
    dst = os.path.join(E_DIR, os.path.basename(installer))
    shutil.copy2(installer, dst)
    digest = sha256(installer)
    assert sha256(dst) == digest, "E drive copy hash mismatch"
    print("  %s  SHA256 %s" % (os.path.basename(installer), digest))

    print("[5/6] Silent install")
    proc = subprocess.Popen([dst, "/S"])
    deadline = time.time() + 180
    expected_asar_hash = sha256(DIST_ASAR)
    clicked = set()
    done = False
    while time.time() < deadline:
        click_installer_finish(clicked)
        if proc.poll() is not None:
            done = True
            break
        # Real success signal: installed app.asar byte-identical to dist and
        # no installer wizard window left open.
        try:
            installed_ok = sha256(INSTALLED_ASAR) == expected_asar_hash
        except OSError:
            installed_ok = False
        wizard_open = any("WattViz" in t and "安装" in t for _, _, t in list_windows())
        if installed_ok and not wizard_open:
            done = True
            break
        time.sleep(0.5)
    if proc.poll() is None:
        proc.terminate()
    if not done:
        raise RuntimeError("installer timed out")

    print("[6/6] Verify installed asar")
    time.sleep(1)
    verify_asar(INSTALLED_ASAR, version, markers)
    assert sha256(INSTALLED_ASAR) == expected_asar_hash, "installed asar differs from dist"
    print("  installed asar matches dist byte-for-byte")
    print("DELIVERY OK: v%s installed, hash matches E drive." % version)


if __name__ == "__main__":
    try:
        main()
    except Exception as e:
        print("DELIVERY FAILED: " + str(e), file=sys.stderr)
        sys.exit(1)
