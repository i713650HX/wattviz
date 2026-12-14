#!/usr/bin/env python3
# Publish WattViz to GitHub in one shot.
# Creates repo, uploads source files (from git), creates a release, uploads installer.
# Python 3 standard library only. All output English (Windows console safe).
#
# Usage:
#   set GH_TOKEN=ghp_yourtokenhere
#   python publish_github.py

import base64
import hashlib
import json
import os
import re
import subprocess
import sys
import time
import urllib.request
import urllib.error
import urllib.parse

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_NAME = "wattviz"
VERSION = "1.1.0"
TAG = "v" + VERSION
INSTALLER = "WattViz Setup " + VERSION + ".exe"          # local build artifact (spaces)
# GitHub normalizes spaces to dots in release asset names. Use the normalized
# name for the release body / checksum lookup so users can verify the file they
# actually download.
ASSET_NAME = INSTALLER.replace(" ", ".")
API = "https://api.github.com"
INSTALLER_SEARCH = [
    os.environ.get("INSTALLER_PATH", ""),
    os.path.join(HERE, "dist", "WattViz Setup " + VERSION + ".exe"),
    os.path.join(HERE, "dist", INSTALLER),
    os.path.join("E:\\", "软件工具", "安装版", "WattViz", INSTALLER),
]
REPO_DESC = "WattViz - whole-machine power monitor, performance diagnostics and real full-load stress test for Windows"

RELEASE_BODY = """WattViz v{VERSION} - honest whole-machine power monitoring and real full-load stress testing
（WattViz v{VERSION} — 诚实的整机功耗监测与真实满载压力测试）

## Download（下载）
- {INSTALLER} — Windows x64, NSIS installer

## Verify before installing（安装前校验）
```
Get-FileHash "{INSTALLER}" -Algorithm SHA256
```
- Expected SHA256: `{SHA256}`
- Expected size: {SIZE} bytes

## Security warning?（安全提示）
This app is not code-signed (individual developer, no commercial certificate). SmartScreen / browsers / antivirus may warn - this is expected. Check the SHA256 above: if it matches, the file is unmodified.
（本软件未做代码签名（个人开发者，无商业证书）。SmartScreen / 浏览器 / 杀毒软件可能提示「未知发布者」，这是正常的。核对上面的 SHA256——一致即未被篡改。）

## About this release（关于此版本）
WattViz reads what the hardware actually exposes and labels everything else honestly. Every number carries a confidence tier — **exact** (measured), **estimated** (modelled, clearly marked `估算值`), or **unavailable** (`--`). Estimates are never passed off as measurements.

- **Three-tier whole-system power**: exact from the battery fuel gauge when unplugged; on AC (no Windows system wattmeter) it auto-falls back to a transparent component-sum estimate with a low..high range, labelled everywhere; no basis at all shows `--`.
- **Real-time monitoring**: GPU power/temp/clock/utilization via nvidia-smi, CPU load & package power from firmware sensors when present, battery charge/discharge, power plan.
- **CPU temperature from real sensors** when available (LibreHardwareMonitor / OpenHardwareMonitor / ACPI), with source shown and an honest "no sensor" state otherwise.
- **Real full-load stress test**: CUDA PTX kernel for the discrete GPU, WebGL shader for the integrated GPU (both load together on hybrid systems), plus CPU / FPU / memory / cache worker loads. Duration + temperature ceiling with auto-stop, live readouts, report and CSV export. CPU-side loads share one core budget so the collector never starves.
- **Background recording & long-term history**: hide to tray and keep sampling; hourly/daily/monthly energy rollups; always-on-top mini window; measured vs estimated energy tracked separately.
- **Diagnostics**: wake-source report (`powercfg`), per-process power share (labelled as share estimate), cost & runtime derived from session energy, source-transparency badges, and external power-meter CSV calibration.
- **Local read-only API**: opt-in loopback-only JSON endpoints (`/api/snapshot`, `/api/history`, `/api/health`) — no upload, no telemetry, no external assets.
- **Themes & persistence**: light/dark themes, saved stress-test settings.

v1.0.0 was the first stable release (all earlier builds were alpha); v1.1.0 adds the competitor-gap features above. Open source under MIT — name and logo reserved.

Full changelog: CHANGELOG.md. Usage guide: 使用说明.md.

## Features
- Three-tier power: exact / clearly-labelled estimate / unavailable — never fake a measurement
- GPU/CPU/battery/power-plan monitoring, firmware CPU package power when available
- Six-way stress test (dGPU + iGPU + CPU + FPU + MEM + CACHE) with thermal auto-stop
- Tray + mini window + long-term measured/estimated energy history
- Wake sources, process share, cost/runtime, power-meter calibration, local read-only API
- Exportable per-second CSV with data-tier columns
- Dark/light themes, no external assets, no telemetry, MIT licensed
"""


def _readme_checksums(filename):
    """Read advertised hash + size from README.md (single source of truth)."""
    try:
        readme = open(os.path.join(HERE, "README.md"), encoding="utf-8").read()
    except Exception:
        return None, None
    row = re.search(
        r"\|\s*`" + re.escape(filename) + r"`[^|]*\|\s*([\d,]+)\s*\|\s*`([0-9a-f]{64})`",
        readme,
    )
    if not row:
        return None, None
    return row.group(2), row.group(1)


def build_release_body():
    sha, size = _readme_checksums(ASSET_NAME)
    if not sha or not size:
        print("WARN: README checksum row not found; release body omits hash/size.")
    body = RELEASE_BODY
    body = body.replace("{VERSION}", VERSION)
    body = body.replace("{INSTALLER}", ASSET_NAME)
    body = body.replace("{SHA256}", sha or "(see README.md)")
    body = body.replace("{SIZE}", size or "(see README.md)")
    return body


def api_request(method, url, token, body=None, headers=None, raw=False, timeout=180):
    h = {
        "Accept": "application/vnd.github+json",
        "Authorization": "Bearer " + token,
        "User-Agent": "WattViz-Publisher/1.0",
        "X-GitHub-Api-Version": "2022-11-28",
    }
    if headers:
        h.update(headers)
    data = None
    if body is not None:
        if raw:
            data = body
        else:
            data = json.dumps(body).encode("utf-8")
            h["Content-Type"] = "application/json"
    last = (0, "")
    for attempt in range(4):
        req = urllib.request.Request(url, data=data, headers=h, method=method)
        try:
            with urllib.request.urlopen(req, timeout=timeout) as r:
                text = r.read().decode("utf-8", "replace")
                parsed = None
                if text.strip().startswith(("{", "[")):
                    try:
                        parsed = json.loads(text)
                    except Exception:
                        parsed = None
                return r.status, parsed if parsed is not None else text
        except urllib.error.HTTPError as e:
            err = e.read().decode("utf-8", "replace")
            last = (e.code, err)
            if e.code >= 500 and attempt < 3:
                time.sleep(2 * (attempt + 1))
                continue
            return e.code, err
        except Exception as e:
            last = (0, str(e))
            if attempt < 3:
                time.sleep(2 * (attempt + 1))
                continue
    return last


def read_b64(rel_path):
    full = os.path.join(HERE, rel_path.replace("/", os.sep))
    with open(full, "rb") as f:
        return base64.b64encode(f.read()).decode("ascii")


def source_files():
    """Use git's tracked file list so we never publish node_modules/dist."""
    try:
        out = subprocess.check_output(["git", "ls-files"], cwd=HERE).decode("utf-8", "replace")
        files = [f.strip() for f in out.splitlines() if f.strip()]
    except Exception as e:
        print("WARN git ls-files failed: " + str(e))
        files = []
    # Ensure the optional local guide is included even if named differently.
    for f in ["README.md", "CHANGELOG.md", "LICENSE", "使用说明.md", "package.json"]:
        if f not in files and os.path.exists(os.path.join(HERE, f)):
            files.append(f)
    return [f for f in files if os.path.exists(os.path.join(HERE, f.replace("/", os.sep)))]


def main():
    token = os.environ.get("GH_TOKEN", "").strip()
    if not token:
        token = input("Enter GitHub Personal Access Token: ").strip()
    if not token:
        print("ERROR: no token provided.")
        sys.exit(1)

    print("[1/5] Checking token...")
    code, me = api_request("GET", API + "/user", token)
    if code != 200:
        print("ERROR: token rejected (HTTP %s): %s" % (code, str(me)[:300]))
        sys.exit(1)
    login = me.get("login", "")
    print("  Authenticated as: " + login)

    print("[2/5] Preparing repository...")
    code, repo = api_request("GET", API + "/repos/" + login + "/" + REPO_NAME, token)
    if code == 200:
        print("  Repo exists, updating files.")
    elif code == 404:
        code, repo = api_request("POST", API + "/user/repos", token, {
            "name": REPO_NAME,
            "description": REPO_DESC,
            "private": False,
            "auto_init": True,
            "has_issues": True,
            "has_wiki": False,
        })
        if code not in (200, 201):
            print("ERROR: cannot create repo (HTTP %s): %s" % (code, str(repo)[:500]))
            sys.exit(1)
        print("  Repo created.")
        time.sleep(2)
    else:
        print("ERROR: cannot check repo (HTTP %s): %s" % (code, str(repo)[:300]))
        sys.exit(1)
    repo_full = login + "/" + REPO_NAME

    print("[3/5] Uploading source files...")
    files = source_files()
    ok = 0
    for remote in files:
        payload = {
            "message": "Add/Update " + remote + " (v" + VERSION + ")",
            "content": read_b64(remote),
            "branch": "main",
        }
        # Percent-encode non-ASCII path segments (e.g. Chinese doc filenames).
        url_path = urllib.parse.quote(remote)
        c, existing = api_request("GET", API + "/repos/" + repo_full + "/contents/" + url_path + "?ref=main", token)
        if c == 200 and isinstance(existing, dict) and existing.get("sha"):
            payload["sha"] = existing["sha"]
        code, res = api_request("PUT", API + "/repos/" + repo_full + "/contents/" + url_path, token, payload)
        if code in (200, 201):
            ok += 1
            print("  OK   " + remote)
        else:
            print("  FAIL " + remote + " (HTTP %s): %s" % (code, str(res)[:200]))
    print("  Uploaded %d/%d files." % (ok, len(files)))

    print("[4/5] Creating release " + TAG + " and uploading installer...")
    code, rel = api_request("POST", API + "/repos/" + repo_full + "/releases", token, {
        "tag_name": TAG,
        "name": "WattViz v" + VERSION,
        "body": build_release_body(),
        "draft": False,
        "prerelease": False,
    })
    if code == 422 and "already_exists" in str(rel):
        print("  Release exists, fetching it...")
        code, rel = api_request("GET", API + "/repos/" + repo_full + "/releases/tags/" + TAG, token)
    if code not in (200, 201):
        print("ERROR: cannot create release (HTTP %s): %s" % (code, str(rel)[:500]))
        sys.exit(1)
    upload_url = rel.get("upload_url", "").split("{")[0]
    release_id = rel.get("id")
    print("  Release ready.")

    installer_path = next((p for p in INSTALLER_SEARCH if p and os.path.exists(p)), None)
    if not installer_path:
        print("ERROR: installer not found (looked in " + "; ".join(p for p in INSTALLER_SEARCH if p) + ")")
        sys.exit(1)
    print("  Installer: " + installer_path)

    existing_assets = []
    if release_id:
        c, listing = api_request("GET", API + "/repos/" + repo_full + "/releases/" + str(release_id) + "/assets", token)
        if c == 200 and isinstance(listing, list):
            existing_assets = listing
    local_size = os.path.getsize(installer_path)
    same = next((a for a in existing_assets if a.get("name") == INSTALLER and a.get("size") == local_size), None)
    if same and str(same.get("digest", "")).lower().startswith("sha256:"):
        h = hashlib.sha256()
        with open(installer_path, "rb") as fh:
            for chunk in iter(lambda: fh.read(1024 * 1024), b""):
                h.update(chunk)
        if same["digest"].lower() == "sha256:" + h.hexdigest():
            print("  Kept unchanged asset: " + INSTALLER)
    else:
        for old in existing_assets:
            if old.get("name") == INSTALLER:
                api_request("DELETE", API + "/repos/" + repo_full + "/releases/assets/" + str(old.get("id")), token)
                print("  Removed old asset: " + INSTALLER)
        print("  Uploading %s (%.1f MB) - please wait..." % (INSTALLER, local_size / 1048576.0))
        with open(installer_path, "rb") as f:
            blob = f.read()
        # Asset name must be percent-encoded: spaces become %20, otherwise
        # GitHub rejects the URL ("URL can't contain control characters").
        code, res = api_request("POST", upload_url + "?name=" + urllib.parse.quote(INSTALLER), token, blob,
                                {"Content-Type": "application/octet-stream"}, raw=True, timeout=900)
        if code in (200, 201):
            print("  OK   " + INSTALLER)
        else:
            print("  WARN upload failed (HTTP %s): %s" % (code, str(res)[:300]))

    api_request("PATCH", API + "/repos/" + repo_full + "/releases/" + str(release_id), token, {
        "draft": False, "prerelease": False, "name": "WattViz v" + VERSION, "body": build_release_body(),
    })
    print("[5/5] Done.")
    print("Repository : https://github.com/" + repo_full)
    print("Releases   : https://github.com/" + repo_full + "/releases")
    print("Download   : https://github.com/" + repo_full + "/releases/latest")


if __name__ == "__main__":
    main()
