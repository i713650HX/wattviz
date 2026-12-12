# Changelog

All notable changes to WattViz are documented in this file.

## [1.3.0] - 2026-12-12

### Changed
- **Renamed from PowerScope to WattViz.** All branding, installer name, app ID, GitHub repository (`i713650HX/wattviz`) and download links updated.

### Added
- Dark / light theme toggle (☾ / ☀ in titlebar); charts follow the active theme. Theme choice persists across restarts (key `wattviz.prefs`).
- Persisted stress-test settings: duration, temperature ceiling, and load selection are remembered.
- Admin elevation guidance: when a GPU power-limit change needs administrator rights, the diagnostic action offers a one-click "restart as admin" flow instead of failing silently.

### Fixed
- Danger-button background stayed white in dark mode (now theme-aware).

## [1.2.0] - 2026-12-12

### Changed
- Whole-system power on AC is now shown as a **conservative estimate range** with an orange "estimated" badge, instead of a misleading single precise-looking number (e.g. the old `172 W` = measured GPU + fixed CPU multiplier + baseline). Example: `145–204 W`.
- CPU estimate formula moved to a single shared function (`collector.estimateWhole`) used by both the monitor and the stress test, so the two can't drift apart.
- On battery, whole-system power remains an exact hardware reading with a green "measured" badge.
- Stress-test live readouts, report, and CSV export now carry the estimate low/high bounds.

### Reason
A user questioned a displayed `172 W` reading. Only the GPU's 92 W was a hardware reading; the CPU's 76 W came from a fixed multiplier unrelated to the machine's real state. The number happened to be plausible, but presenting an estimate as an exact reading was misleading.

## [1.1.1] - 2026-12-12

### Fixed
- Standalone WebGL GPU-load page (`GPU负载画面.html`): canvas and shader had hard-coded 1920x1080, so the fractal only filled the top-left with black borders when the window was resized. Now the canvas buffer follows `innerWidth/innerHeight × min(DPR, 2)` and the shader uses a `uRes` uniform; verified at multiple sizes and high DPI.

### Changed
- Removed the in-app visible WebGL window (two concurrent WebGL render processes crashed the GPU process with exit code 5 when the GPU was already saturated). The load view is delivered as a standalone single-window HTML page instead.

## [1.1.0] - 2026-12-12

### Added
- Full-load stress test with three selectable, simultaneously runnable loads:
  - NVIDIA dGPU via CUDA Driver API + embedded PTX JIT kernel (no CUDA Toolkit needed).
  - Integrated GPU via WebGL compute-style shader (both GPUs load together on hybrid systems).
  - CPU via worker_threads integer math (one logical core reserved for the collector).
- Configurable duration (10/30/60/120 s) and temperature ceiling (80/88/95 C) with automatic stop.
- Live readouts, post-test report, and CSV export of per-second samples.
- Compiled `cuda-worker.exe` (PyInstaller onefile, ~8.3 MB) shipped as an extraResource.

### Fixed
- Child processes spawned from Electron failed when `ELECTRON_*` / `NODE_OPTIONS` were inherited; these are now stripped.
- PyInstaller onefile left an orphan child process after testing; the worker is now killed by name and self-exits after `duration + 3` seconds as a fallback.
- Collector sampling under full load overlapped and starved; switched to recursive `setTimeout` so the next sample waits for the previous to finish.

## [1.0.0] - 2026-12-12

### Added
- Initial release: real-time GPU/CPU/battery/power-plan monitoring, performance-release diagnostics, and live power chart.
- Honest data tiers: exact readings from hardware, explicit estimates, and `--` with an explanation when no sensor exists.
- `collect.ps1` (PowerShell WMI) plus nvidia-smi and powercfg as data sources.
- macOS-inspired light theme, Electron 28 single-page UI with no external assets.
