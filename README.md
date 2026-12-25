# WattViz 功耗罗盘

[![Version](https://img.shields.io/badge/version-1.2.0-blue.svg)](https://github.com/i713650HX/wattviz/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](https://github.com/i713650HX/wattviz/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

一台 Windows 笔记本/台式机的**整机功耗监测 + 性能释放诊断 + 真实满载压力测试**工具。图形界面，零外部运行时依赖，不联网、不上传、不落盘。

**WattViz** is a Windows desktop app for whole-system power monitoring, performance diagnostics and real full-load stress testing. It measures GPU/CPU/battery power from hardware sensors and clearly labels every reading as measured, estimated or unavailable — estimates are never passed off as measurements. Zero external runtime dependencies, no telemetry.

核心原则：**实测优先；测不到就自动切换为估算，并且始终标注数据等级——实测与估算绝不混淆。**

## 功能

### 实时监测
- **GPU 功耗 / 温度 / 频率 / 利用率**（nvidia-smi 硬件实测，需 NVIDIA 驱动）
- **CPU 负载 / 频率**（WMI 实测）
- **电池电量 / 充放电功率 / 交流-电池状态**（WMI 电池计实测）
- **功耗曲线**：最近约 4 分钟，整机 / GPU / CPU 三条线
- **性能释放诊断**：自动提示 GPU 功率墙还有多少空间、电源计划是否限制性能、温度是否过高、电池是否低电等

### 整机功耗：实测优先，测不到自动估算
| 状态 | 数据等级 | 整机功耗来源 | 界面呈现 |
| --- | --- | --- | --- |
| 电池供电（放电） | `exact` 硬件实测 | 电池电量计放电率 | 绿色「硬件实测」角标 + 精确值 |
| 交流供电 / 充电 | `estimated` 估算 | GPU 实测功耗 + CPU 封装模型 + 平台基础功耗 | 橙色「估算值」角标 + 区间 + 分项构成 |
| 无任何传感器/信号 | `unavailable` | 无数据 | `--` 并说明原因 |

Windows 在插电状态下不向应用提供系统级功率计。此时 WattViz **自动回退到估算**：用 nvidia-smi 读到的真实 GPU 功耗，加上按 CPU 核心数/负载/频率建模的 CPU 封装功耗，再加平台基础功耗（主板/内存/硬盘/屏幕），合成一个带上下限区间的值。估算值在界面、报告、CSV、托盘、迷你窗里**全部明确标注「估算 / `~`」**，绝不冒充硬件实测。想知道真实整机功耗：**拔掉电源适配器**，软件会直接读电池计放电功率（Windows 笔记本唯一可信的整机瓦数来源），此时自动切回「硬件实测」。注意充电功率是充入电池的功率，**不等于**整机消耗，估算模型也不使用它。

### 满载功耗测试（真实计算，不是空转）
| 负载 | 实现方式 | 说明 |
| --- | --- | --- |
| NVIDIA 独显 | CUDA Driver API + 内嵌 PTX 计算核心（FMA 循环） | 占满独显全部流处理器，无需安装 CUDA 工具包 |
| 集成显卡 | WebGL 重计算着色器 | 压满核显；**双显卡机器两个 GPU 同时满载** |
| CPU 全核 | worker_threads 多线程整数运算 | 占满逻辑核心（留一个给采集，避免自饿死） |

- 可选时长（10/30/60/120/180 秒）、温度上限（80/88/95°C），**达到温度上限自动停止**
- 实时显示 GPU 功耗/利用率/温度/频率、CPU 负载、整机功耗曲线
- 结束生成报告：GPU 稳态/峰值功耗、整机稳态/峰值、最高温度、频率回落幅度、结论
- 可导出 CSV（含逐秒原始数据、整机功耗 `whole_tier` 等级与估算上下限；末尾附一句话结论、证据与建议）

### 其他
- **深色 / 浅色主题**一键切换，图表颜色跟随主题，选择自动保存
- **设置持久化**：时长、温度上限、负载勾选均记住
- **管理员提权引导**：调整 GPU 功率墙需要管理员权限时，一键以管理员身份重启
- 电源计划切换、GPU 功率墙调整（需管理员）均可从诊断卡片直接操作

### 诊断增强（实测优先）
- **一键诊断 · 3 分钟**：点一下自动选独显 + CPU 全核、跑 180 秒、88°C 上限，结束后给一句人话结论（温度到顶 / 卡在功率墙 / 温度和功率一起压着 / 接近上限 / 稳定），附实测证据、建议动作和「复制结论」按钮；导出的 CSV 末尾也带完整结论。样本不足时只提示重测，不硬猜瓶颈；整机功耗与 CPU 温度按实测/估算/无传感器如实标注。
- **固件级 CPU 功耗**：装有 LibreHardwareMonitor / OpenHardwareMonitor 时，读取其 RAPL/MSR 的 CPU 封装功耗实测值，替换估算模型中的 CPU 项（标注「固件实测」）；未安装则继续用模型并标注「模型估算」，绝不编造。
- **唤醒源诊断**：基于 `powercfg` 真实计数器，显示最近唤醒来源与允许唤醒的设备，排查待机掉电。
- **进程耗电分摊**：按各进程 CPU 时间占比分摊整机功耗，定位耗电大户；明确标注为分摊估算（非独立实测）。
- **数据来源面板**：逐项标注每个数值的来源与等级，一键复制诊断信息。
- **电费 / 续航**：会话能耗 × 电价 = 电费；剩余电量 ÷ 放电功率 = 续航，均标注为派生估算。
- **功率计校准**：导入墙插功率计 CSV（`时间戳,瓦数`），与估算档按时间对齐，给出偏差统计（仅对照估算档，实测电池计口径不同不参与）。
- **本地数据接口**：可选开启、仅监听 `127.0.0.1` 的只读 JSON 接口（`/api/snapshot` 等），供脚本接入自动化；默认关闭，不上传、不写文件。
- **压力测试分项**：在独显/集显/CPU 之外新增 FPU 浮点、内存带宽、缓存三种负载，可自由组合（多组 CPU 负载共享核心预算，避免采集器被饿死）。

## 下载与安装

到 [Releases](https://github.com/i713650HX/wattviz/releases/latest) 下载最新的 `WattViz.Setup.<版本>.exe`，双击安装即可（Windows x64）。安装后可创建桌面快捷方式。

本软件**未做代码签名**（个人开发者，无商业证书）。SmartScreen / 浏览器 / 杀毒软件可能提示「未知发布者」，属正常现象。请对照下方 SHA256 校验：一致即文件未被篡改。

### 当前版本校验值（v1.2.0，正式发布）

> 已发布到 GitHub Releases：[v1.2.0](https://github.com/i713650HX/wattviz/releases/tag/v1.2.0)。v1.0.0 为首个稳定版，1.0.0 之前均为 alpha。

| 文件 | 大小（字节） | SHA256 |
| --- | --- | --- |
| `WattViz.Setup.1.2.0.exe` | 84,335,939 | `c1e3ccfcddaa1093f2aacff94930fb27b9bbab709bfabe8709e39a32de6544a8` |

校验方法（PowerShell）：
```powershell
Get-FileHash "WattViz.Setup.1.2.0.exe" -Algorithm SHA256
```

## 从源码构建

需要 Node.js 18+ 与 npm。

```bash
npm install
# 开发运行
npm start
# 打包 Windows x64 安装包
npx electron-builder --win --x64
```

独显负载组件 `cuda-worker.exe` 由 `cuda-stress.py` 用 PyInstaller 编译而来（随仓库附带已编译产物，放在 `build-worker/`），打包时通过 `extraResources` 放到安装包 resource 目录。若需重新编译：

```bash
py -3.13 -m PyInstaller --onefile --name cuda-worker --distpath build-worker --workpath build-worker-tmp --specpath build-worker-spec cuda-stress.py
```

## 技术栈

- **界面**：Electron 28 + 原生 HTML / CSS / Canvas，浅色 + 深色双主题，无外部资源依赖
- **采集**：PowerShell WMI（`collect.ps1`）读系统/电池信息，nvidia-smi 读 GPU，powercfg 读/切电源计划
- **满载**：CUDA Driver API（PTX JIT）压独显、WebGL 着色器压集显、Worker 线程压 CPU，全部本地计算
- **打包**：electron-builder 24（NSIS 安装包）

## 数据隐私

所有数据仅在本机读取与显示，不联网、不上传、不落盘。

## 已知限制

- 无 NVIDIA 显卡的机器：GPU 卡片显示「未检测到」，满载测试的独显项提示组件不可用，其余功能正常
- 台式机无电池 / 插电状态：整机功耗为**估算值**（GPU 实测 + CPU/平台模型，明确标注，非电池计实测）
- CPU 封装功耗：Windows 需内核驱动（MSR/EMON）才能读，本软件不装驱动，因此 CPU 瓦数在估算模型中按核心数/负载/频率推算，不假冒实测读数
- 风扇转速：多数笔记本不通过标准接口暴露，显示 0 或 `--` 属正常
- 调整 GPU 功率墙、以管理员重启：需要 UAC 授权

完整使用说明见 [使用说明.md](使用说明.md)，版本历史见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)
