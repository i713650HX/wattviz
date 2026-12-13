# WattViz 功耗罗盘

[![Version](https://img.shields.io/badge/version-1.0.0-blue.svg)](https://github.com/i713650HX/wattviz/releases/latest)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64-lightgrey.svg)](https://github.com/i713650HX/wattviz/releases/latest)
[![License: MIT](https://img.shields.io/badge/license-MIT-green.svg)](LICENSE)

一台 Windows 笔记本/台式机的**整机功耗监测 + 性能释放诊断 + 真实满载压力测试**工具。图形界面，零外部运行时依赖，不联网、不上传、不落盘。

核心原则：**读得到的精确显示，读不到的诚实标注，绝不编造数字。**

## 功能

### 实时监测
- **GPU 功耗 / 温度 / 频率 / 利用率**（nvidia-smi 硬件实测，需 NVIDIA 驱动）
- **CPU 负载 / 频率**（WMI 实测）
- **电池电量 / 充放电功率 / 交流-电池状态**（WMI 电池计实测）
- **功耗曲线**：最近约 4 分钟，整机 / GPU / CPU 三条线
- **性能释放诊断**：自动提示 GPU 功率墙还有多少空间、电源计划是否限制性能、温度是否过高、电池是否低电等

### 整机功耗：只认实测，绝不估算
| 状态 | 整机功耗来源 | 界面呈现 |
| --- | --- | --- |
| 电池供电（放电） | 电池电量计放电率（硬件实测） | 绿色「硬件实测」角标 + 精确值 |
| 交流供电 / 充电 | 无整机功率传感器 | `--`「无实测数据」+ 原因说明 |
| 台式机 / 无读数 | 无数据 | `--` 并说明原因 |

Windows 在插电状态下不向应用提供系统级功率计，因此 WattViz **不提供任何插电整机功耗数字**——既不报假精确单值，也不拼「估算区间」。想知道真实整机功耗：**拔掉电源适配器**，软件会直接读电池计的放电功率（这是 Windows 笔记本唯一可信的整机瓦数来源）。注意充电功率是充入电池的功率，**不等于**整机消耗。

### 满载功耗测试（真实计算，不是空转）
| 负载 | 实现方式 | 说明 |
| --- | --- | --- |
| NVIDIA 独显 | CUDA Driver API + 内嵌 PTX 计算核心（FMA 循环） | 占满独显全部流处理器，无需安装 CUDA 工具包 |
| 集成显卡 | WebGL 重计算着色器 | 压满核显；**双显卡机器两个 GPU 同时满载** |
| CPU 全核 | worker_threads 多线程整数运算 | 占满逻辑核心（留一个给采集，避免自饿死） |

- 可选时长（10/30/60/120 秒）、温度上限（80/88/95°C），**达到温度上限自动停止**
- 实时显示 GPU 功耗/利用率/温度/频率、CPU 负载、整机功耗曲线
- 结束生成报告：GPU 稳态/峰值功耗、整机稳态/峰值、最高温度、频率回落幅度、结论
- 可导出 CSV（含逐秒原始数据，整机功耗只记录电池计实测值，插电时为空）
- 附赠独立可视化页 `GPU负载画面.html`：浏览器打开即可观看 WebGL 压满 GPU 的分形画面，随窗口放大自动铺满无黑边

### 其他
- **深色 / 浅色主题**一键切换，图表颜色跟随主题，选择自动保存
- **设置持久化**：时长、温度上限、负载勾选均记住
- **管理员提权引导**：调整 GPU 功率墙需要管理员权限时，一键以管理员身份重启
- 电源计划切换、GPU 功率墙调整（需管理员）均可从诊断卡片直接操作

## 下载与安装

到 [Releases](https://github.com/i713650HX/wattviz/releases/latest) 下载最新的 `WattViz-Setup-<版本>.exe`，双击安装即可（Windows x64）。安装后可创建桌面快捷方式。

本软件**未做代码签名**（个人开发者，无商业证书）。SmartScreen / 浏览器 / 杀毒软件可能提示「未知发布者」，属正常现象。请对照下方 SHA256 校验：一致即文件未被篡改。

### 当前版本校验值（v1.0.0 正式版）

| 文件 | 大小（字节） | SHA256 |
| --- | --- | --- |
| `WattViz.Setup.1.0.0.exe` | 84,315,271 | `27e8233e23e1f5ae505f5325c2a4972e72d31df9b4c7b4aee88f7face8db2b0e` |

校验方法（PowerShell）：
```powershell
Get-FileHash "WattViz.Setup.1.0.0.exe" -Algorithm SHA256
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
- 台式机无电池 / 插电状态：整机功耗显示「无实测数据」（Windows 不提供系统瓦数表，本软件不估算）
- CPU 封装功耗：Windows 需内核驱动（MSR/EMON）才能读，本软件不装驱动，因此不提供 CPU 瓦数，不假冒实测
- 风扇转速：多数笔记本不通过标准接口暴露，显示 0 或 `--` 属正常
- 调整 GPU 功率墙、以管理员重启：需要 UAC 授权

完整使用说明见 [使用说明.md](使用说明.md)，版本历史见 [CHANGELOG.md](CHANGELOG.md)。

## License

[MIT](LICENSE)
