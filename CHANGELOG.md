# Changelog

All notable changes to WattViz are documented in this file.

Version scheme: everything before `1.0.0` was an **alpha** pre-release. `1.0.0` is the first stable release.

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
