# Changelog

All notable changes to WattViz are documented in this file.

Version scheme: everything before `1.0.0` was an **alpha** pre-release. `1.0.0` is the first stable release.

## [1.2.0] - 2026-12-25 — one-click 3-minute diagnosis (published)

> Released to GitHub Releases as v1.2.0. Focus: turn WattViz into a bottleneck-recognition tool — one click, three minutes, one plain-language conclusion.

### Added
- **One-click diagnose · 3 minutes** — a single button configures dGPU + all-core CPU, 180 s, 88 °C ceiling and runs the existing stress pipeline. Produces a Chinese one-line conclusion (`temperature` / `power` / `mixed` / `mild` / `stable` / `insufficient`) with measured evidence and concrete advice. Insufficient samples (<4) prompt a re-run instead of guessing.
- **Honest confidence labels** — whole-system power explicitly distinguished as `exact` (battery fuel gauge), `estimated` (component sum with low..high range), or `unavailable`; missing CPU temperature sensor reported as `无传感器`.
- **Conclusion in CSV export** — the exported CSV now appends the full conclusion (cause, headline, confidence, evidence, advice) after raw samples, with formula-injection protection.
- **Copy conclusion button** and disabled state for the quick-diagnose button while a run is active.
- **Local one-shot delivery script** `install_local.py` (build → asar verification → E-drive copy → silent install → installed verification).

### Fixed
- **UAC elevation failure on packaged builds** — `restart-admin` used to emit `-ArgumentList ""`, which PowerShell rejects; empty arguments are now omitted entirely and errors are normalized to short Chinese messages instead of dumping the raw command line.
- **Packaging whitelist** — added the new `elevate.js` root module to `package.json` `build.files`.
- Removed stale README/usage claims about a `GPU负载画面.html` file that is no longer shipped.

## [1.1.0] - 2026-12-14 — competitor-gap features (published)

> Released to GitHub Releases as v1.1.0. Adds the features selected from the competitor research. All estimates stay explicitly labelled.

### Added
- **Firmware CPU package power** — when LibreHardwareMonitor/OpenHardwareMonitor runs, their WMI bridge exposes the RAPL/MSR CPU package watt reading; it replaces the modelled CPU term in the estimate (`breakdown.cpuMeasured`, `cpuSource`). No sensor → keeps the model, never fabricates.
- **Wake-source diagnostics** — `powercfg /lastwake` + `/devicequery wake_armed` via a real-counters panel; shows what woke the machine and which devices may wake it.
- **Per-process power share** — two process CPU-time snapshots distributed against whole-system watts, explicitly labelled as a share estimate (not independent measurement).
- **Cost & runtime** — session Wh × tariff → cost; remaining Wh ÷ discharge rate → runtime, both labelled as derived/estimated.
- **Source transparency** — per-field source badge (measured/firmware/estimate) plus one-click copy diagnostics.
- **External power-meter calibration** — import a wall-plug meter CSV (`timestamp, watts`), pair against estimated-tier samples within 5 s, report mean/absolute/RMS deviation. Exact battery rows excluded (different measurement basis).
- **Local read-only API** — opt-in loopback-only JSON endpoints (`/api/snapshot`, `/api/history`, `/api/health`), no upload, no files, no UI.
- **Stress-test loads** — FPU (floating point), memory (bounded 64 MB/worker pointer chasing) and cache (L1/L2 hot array) loads added alongside the existing dGPU/iGPU/CPU loads.

### Fixed
- CPU-side loads now **share one core budget** instead of each spawning `n-2` workers. Four checked groups on a 20-thread machine used to spawn ~72 workers, starving the collector and stalling sampling; the spare cores are now divided across enabled groups.

## [1.1.0] - 2026-12-14 — background recording, history & estimated whole-system fallback

> 本次在其上追加「实测优先、测不到自动估算」的数据等级改动（已随 v1.1.0 发布）。

### 1.1.0 追加修订：整机功耗实测优先，测不到自动估算（明确标注）

Requirement change: keep exact measurement as the priority, but when no whole-system sensor is available (any AC / desktop state), automatically fall back to a transparent estimate instead of showing nothing.

### Changed
- Three data-confidence tiers now flow end-to-end: `exact` (battery-gauge reading), `estimated` (component sum), `unavailable` (no basis at all).
- `wholePower()` reads the battery gauge first; on AC it builds an estimate from **GPU measured draw (nvidia-smi) + CPU package model (cores/load/frequency) + platform baseline**, returned with a `low..high` range and a `breakdown`. The model uses a sustained CPU package ceiling (not cores x per-core watts) so figures stay realistic (e.g. a 14-core laptop at full load ≈ GPU + 55 W CPU + 18 W platform).
- Every consumer labels estimates explicitly and never presents them as measured: main hero badge (orange `估算值` + range), stress live/report/CSV, long-term history, tray title (`~W`), mini window (`~` + `估算` badge), and diagnostics.
- Energy integration and history now accept both `exact` and `estimated`, but track them in separate fields (`whExact` / `whEstimated`, `wholeWhEstimated`) so the measured vs modelled share is always stated.
- Performance-release score confidence ranks exact > estimated > unavailable.

### Data integrity (unchanged)
- Charging power is still never used as consumption; the estimate never reads the charge rate.
- `unavailable` rows contribute zero energy. `1.0.0` archives with no `estimated` rows remain valid.

## [1.1.0] - 2026-12-14 — background recording & long-term measured history

Feature pass informed by surveying competing power monitors (PCWattVault, HWiNFO, LibreHardwareMonitor, BatteryBar). Only features that fit the measured-only rule were adopted; estimation/model/billing features were deliberately rejected.

### Added
- **System tray with live watt title.** Closing the window now hides to tray and recording continues in the background, so the history has no holes. Tray title shows the real whole-system watt on battery, or the real GPU draw labelled `GPU` on AC (never an estimated number). Right-click menu: show, mini window, pause/resume, quit (stop recording).
- **Always-on-top mini window** (titlebar `▣` button or tray) showing the current measured wattage with an explicit source label — `整机 · 电池计实测` on battery, `GPU 实测（插电无整机读数）` on AC.
- **Long-term history** persisted to `history.json` outside app.asar: hourly/daily/monthly energy rollups, viewable in the new `能耗历史` tab. Whole-system Wh is counted only from exact battery-gauge readings; on AC only real GPU energy accumulates, clearly labelled.
- **Garbage-sensor guard**: physically impossible readings (GPU >1500 W, temps >125 C, load >100%) are discarded before chart/CSV/storage.
- **Power-change attribution**: when the power moves >1 W, the UI names which measured component moved most (whole-system from the battery gauge, or GPU from nvidia-smi). On AC it states it is GPU-only — no invented attribution.

### Data integrity
- Sleep / app-closed gaps are never bridged with fake flat energy; only intervals <=30 s (real sampling cadence) are integrated.

---

## [1.0.0] - 2026-12-13 — first stable release

This is the first stable build. It consolidates every alpha into one audited, self-tested release.

### Data integrity (breaking change)
- **No estimates, ever.** Whole-system power is shown ONLY when a real battery-gauge reading exists (on battery discharge). On AC there is no system wattmeter on Windows, so the app shows `--` / "no measured data" with an explanation — it never fabricates a single number or an "estimate range".
- Removed all legacy `estimated` tiers from energy integration, stress reports, CSV export and the UI. Old archived reports with `estimated` rows are ignored for energy, never counted as real.
- CSV headers now use explicit `*_measured` names; formula-injection guarded (leading `= + - @` cells are escaped so spreadsheet apps cannot execute them).

### Added
- **CPU temperature reading** from real sensors when available (LibreHardwareMonitor / OpenHardwareMonitor / ACPI thermal zone / Win32_TemperatureProbe), with the source shown and a clear "no sensor" state otherwise. Never fabricated.
- **Thermal safety now uses the highest trusted sensor** (GPU or CPU) during the stress test. Reports record which sensors guarded the run.
- CPU temperature surfaced in the hardware panel, live stress readouts, diagnostics and CSV export.

### Fixed / hardened
- iGPU load window had Chromium background throttling enabled, starving the WebGL shader to ~1 fps and failing to actually load the integrated GPU. Throttling disabled so both GPUs are now genuinely saturated.
- CUDA worker output buffer was unbounded and leaked memory on long runs; now capped to a bounded tail.
- `compareReports` no longer crashes the compare view on a corrupted/partial archived report.
- GPU power-limit input bounds-checked (5–1000 W).
- Alert banner no longer blinks off mid-cooldown while a warning is still active.
- Hardware strings (model / manufacturer / driver) escaped before injection into the DOM.
- Guaranteed cleanup of CUDA/CPU workers and the iGPU window on **every** exit path via `before-quit`.
- Verified: 20 unit assertions, 15 CDP integration checks, 10 real three-way full-load smoke checks — all passing; no leftover processes after test runs.

---

## Alpha pre-releases (superseded by 1.0.0)

These builds are kept for history only. They are not the stable release.

## [0.4.0-alpha] - 2026-12-12 (was 1.3.0)
### Added
- Dark / light theme toggle; charts follow the theme; choice persists.
- Persisted stress settings (duration, temperature ceiling, load selection).
- One-click "restart as admin" when a GPU power-limit change needs elevation.
### Fixed
- Danger-button background stayed white in dark mode.
- Renamed from PowerScope to WattViz across branding, installer, app ID and repository.

## [0.3.0-alpha] - 2026-12-12 (was 1.2.0)
### Changed
- Replaced the old single precise-looking whole-power number (e.g. a fabricated `172 W`) with a conservative estimate range, as an interim step before estimates were removed entirely in 1.0.0.

## [0.2.1-alpha] - 2026-12-12 (was 1.1.1)
### Fixed
- Standalone WebGL GPU-load page had a hard-coded 1920x1080 buffer, leaving black borders when resized. Now follows the viewport with a `uRes` uniform.
- Removed the in-app visible WebGL window (two render processes crashed the GPU process under full load).

## [0.2.0-alpha] - 2026-12-12 (was 1.1.0)
### Added
- Full-load stress test with three simultaneous loads: NVIDIA dGPU (CUDA PTX kernel), integrated GPU (WebGL shader), CPU (worker_threads).
- Configurable duration and temperature ceiling with auto-stop.
- Live readouts, report and CSV export; compiled `cuda-worker.exe` shipped as an extraResource.
### Fixed
- Stripped `ELECTRON_*` / `NODE_OPTIONS` from spawned child processes.
- Killed PyInstaller orphan children; recursive sampling to avoid overlap under load.

## [0.1.0-alpha] - 2026-12-12 (was 1.0.0)
### Added
- Initial alpha: real-time GPU/CPU/battery/power-plan monitoring, release diagnostics, live power chart.
- `collect.ps1` (PowerShell WMI) + nvidia-smi + powercfg as data sources.
- macOS-inspired light theme, Electron 28 single-page UI.
