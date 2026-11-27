# SoundBin

> **面向声音设计师的开源音效资产检索、实时试听调制、UCS 规范整理与 DAW 无缝交接工作台。**
> 把散落在各块硬盘里的海量音效放进来，秒级检索、实时听感塑形、规范命名，选中后直接拖进 DAW。
> **导入绝不复制文件，编辑绝不改写原文件**——SoundBin 始终保护你的原始素材库。

[![Version](https://img.shields.io/badge/version-2.1.11-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20Portable-0078d4)](#安装与启动)
[![License](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%20Bilingual-f59e0b)](#ucs-智能整理导出)

---

## 目录

- [v2.1 全新特性总览](#v21-全新特性总览)
- [安装与启动](#安装与启动)
- [五分钟上手](#五分钟上手)
- [AI 语义检索、频谱相似与音效生成](#ai-语义检索频谱相似与音效生成)
- [UCS 智能整理导出](#ucs-智能整理导出)
- [多选一键拖入 DAW 与声音收集篮](#多选一键拖入-daw-与声音收集篮)
- [效果器、自由悬浮 XY Control、VST3 与采样器](#效果器自由悬浮-xy-controlvst3-与采样器)
- [快捷键与通用撤回](#快捷键与通用撤回)
- [支持的格式与多声道波形](#支持的格式与多声道波形)
- [数据、跨版本继承与隐私](#数据跨版本继承与隐私)
- [从源码运行、打包与项目结构](#从源码运行打包与项目结构)
- [常见问题](#常见问题)
- [License 与第三方声明](#license-与第三方声明)

---

## v2.1 全新特性总览

相比早期 2.0 版本，**SoundBin 2.1（当前 `2.1.11`）** 围绕声音设计师的真实工作流进行了全面重构与功能跃迁：

- **🎨 Studio Pro 全新视觉与个性化系统**
  - 内置 **7 套专业声学主题**（Studio Pro / 现代极简 / 赛博声学 / 明亮工作室 / 极光合成 / 暖调调音台等）、**7 组强调色**、**5 种背景氛围质感**与机架分块 / 磨砂玻璃双材质切换。
  - **16 款可组合品牌图标**（实时同步窗口、任务栏与 `.exe` 图标）；支持跨版本自动继承外观与加密 AI 密钥，并支持一键导入 / 导出个性配置 JSON（自动剔除密钥与清单）。
- **🪟 三态窗口工作流（窗口 / 拉帘 / 贴边）**
  - **普通窗口**：完整三栏布局，顶栏一键直达 **「信息」检查器开关（`Ctrl+I`）**，右侧元数据栏可拖拽自由调宽。
  - **顶部拉帘悬浮窗（`Ctrl+Alt+C`）**：常驻 DAW 上方，单行精简顶栏，点一下收起成屏幕顶边细条、随拉随用。
  - **侧边自动隐藏贴边栏（`Ctrl+Alt+S`）**：鼠标靠边滑出、移开自动收起。
- **⚡ 万级大库引擎（SQLite WAL + FTS5 + 8 倍速极速导入）**
  - 底层引入内置 SQLite WAL 与 FTS5 全文索引，背压流式批量探测大幅提升大库导入速度，并按源目录自动构建嵌套分类树。
  - 导入进度采用**可自由拖动的悬浮圆环进度球**，边导边听不阻塞操作；修复内嵌封面提取与多实例退出释放问题。
- **🧠 AI 智能库路由检索 + 36 维离线 FFT 频谱相似双引擎**
  - 接入 DeepSeek / OpenAI / Ollama / 任意 OpenAI 兼容接口后，支持自然语言场景描述与精准中文否定理解（如「夜晚无人街道铺底环境，不要音乐」），自动路由目标资料库并精选最贴合的素材。
  - 支持 **零打字「✦ AI 找同款 / 变体」**（携带当前音频参考胶囊 + 8 个一键听感微调标签）、顶部搜索框 `Shift+Enter` / `✦ AI` 一键直达，以及**导入剧照/参考图找声音**。
  - 内置 **36 维离线 FFT 声学频谱相似引擎（`Ctrl+Shift+F`）**，后台静默建索引，纯本地按音色与冲击特征找相似，提供 `智能检索 | 深度翻库 | 纯本地离线` 三档切换。
- **🗂️ 独立「UCS 智能整理导出」中心（`Ctrl+U`）**
  - 内置官方 **UCS v8.2.1 完整中英双语规范表（753 个 CatID + 同义词）**，并支持导入自定义 CSV/JSON 规范表。
  - 说一句需求（如「所有的开门声」）或从主列表 / AI 检索结果一键送入，自动归类并预览规范文件名，**安全复制重命名导出**到指定文件夹并附带 CSV 交接清单，绝不改动原文件。
- **🖱️ 主列表多选直接一键拖入 DAW**
  - 主界面用 `Shift` / `Ctrl` / `Ctrl+A` / `Shift+↑↓` 批量选中后，**直接按住任意选中行（或底部浮出的 `⠿ 拖入 DAW` 胶囊）即可按当前列表顺序一次性批量拖入 DAW**，无需再绕道收集篮。
  - 逐条独立效果器与修剪隔离：只有真正开启效果器或打了修剪区间的单条音频才会离线渲染 24-bit WAV，其余未修改音频秒传原文件路径，互不串味。
- **🎛️ 自由悬浮 XY Control + 实时频谱仪 + 输出电平表**
  - XY Control 支持**全窗口任意位置自由拖动**（再也不挡波形），修复下拉菜单层级遮挡；波形条新增**实时对数频谱仪（20 Hz – 20 kHz）**，底栏新增**总输出峰值保持电平表**。
- **↩️ 50 步通用撤回 / 重做栈 & 大众化快捷键**
  - 全站支持 **`Ctrl+Z` 撤回 / `Ctrl+Y`（`Ctrl+Shift+Z`）重做**，覆盖 XY Control 调节、效果器参数、修剪选区、`Delete`/`Backspace` 列表移除、分类与资料库变动。
  - 全面对齐主流桌面/DAW 快捷键习惯：`Ctrl+A` 全选、`Ctrl+F` 搜索、`Ctrl+C` 复制路径、`Ctrl+U` UCS 整理、`Ctrl+Shift+F` 找相似、`Esc` 逐层关闭。

---
## 安装与启动

### 便携版（推荐）

1. 前往 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下载 `SoundBin-2.1.11-Windows-x64.zip`（如需离线本地 AI 生成音效，可额外搭配 [Mirli / SoundBox](https://github.com/HamSanders/soundbox)）。
2. **解压到纯英文（ASCII）路径**，例如 `D:\SoundBin` 或 `E:\Tools\SoundBin`（路径含中文可能导致 Electron 启动崩溃 `0xc0000005`）。
3. 双击 `SoundBin.exe` 即可使用。

> 便携版自带 Electron 运行时与可选 VST3 用的 Python 环境，无需安装 Node.js 或任何系统依赖。清单与缓存保存在 `SoundBin.exe` 同级 `data\` 中；升级新版便携包时，已保存的外观主题与加密 AI 密钥会自动继承，无需重新配置。

### 系统要求

- 64 位 Windows 10 / 11，建议 8 GB 以上内存（处理超大库与长音频离线渲染更稳）。
- 本地 SoundBox 生成需要另行运行 Mirli，推荐 6 GB 以上显存的 NVIDIA GPU。

---

## 五分钟上手

1. **极速导入**：把音效文件夹直接拖进窗口，或点顶栏 `导入 ▾ → 导入文件夹…`；大库扫描期间可拖动右上角圆环进度球，并随时试听已入库素材。
2. **试听与看信息**：单击某行立即播放，`↑ / ↓` 切条，`Space` 暂停；点顶栏 **「信息」** 或按 `Ctrl+I` 展开右侧检查器（含 BWF/iXML/ID3 元数据、封面与静态频谱）。
3. **快速找声音**：`Ctrl+F` 搜关键词，`Shift+Enter` 或 `Ctrl+K` 直达 AI 语义检索；对着任意一条素材点 `找听感相似`（`Ctrl+Shift+F`）或右键 `✦ AI 找同款 / 变体`。
4. **修剪与塑形**：波形上 `Shift+拖` 或 `I` / `O` 框选保留段；点波形条 `效果器 ▾` 或 `XY Control` 实时调制，调错了随时按 `Ctrl+Z` 撤回。
5. **一键进 DAW**：单选或用 `Shift` / `Ctrl` / `Ctrl+A` 批量选中后，直接按住任意选中行拖到 Pro Tools / Reaper / Cubase / Ableton 时间线。

---

## AI 语义检索、频谱相似与音效生成

### 智能语义检索（`Ctrl+K`）

- 支持 **DeepSeek / OpenAI / Ollama / 任意 OpenAI 兼容接口**（在 `设置 → AI 与插件` 中配置多套 Profile 并随时切换，密钥采用系统 `safeStorage` 加密存储）。
- **三档模式**：
  - `智能检索`：模型先解析场景描述、声学要求与否定条件，自动路由最相关的资料库并结合官方 UCS v8.2.1 概念与声学特征精选结果；候选偏少时自动补充定向扫描。
  - `深度翻库`：对目标资料库进行更大范围深度重排，适合命名凌乱或全英文生僻命名的素材包。
  - `纯本地离线`：不向任何外部接口发送数据，纯本地概念 + 声学特征匹配。
- **零打字「✦ AI 找同款 / 变体」**：右键任意素材或在相似面板一键带入参考音频胶囊，直接点选 `更低沉` / `更清亮` / `冲击更猛` / `更克制` / `空间更大` / `更干贴近` / `更短促` / `更长铺底` 等听感微调标签发起检索。
- **看图找声音**：支持导入剧照或场景照片，由视觉模型分析画面可能出现的声音并回库检索。
- **无缝交接**：检索结果顶部提供 `→ 送入 UCS 整理导出` 与 `＋ 全部加入收集篮`，每行末尾也可一键加入收集篮或直接拖入 DAW。

### 36 维离线 FFT 频谱相似（`Ctrl+Shift+F`）

- 后台静默提取每条音频的 36 维对数频带能量、质心、滚降、过零率与包络冲击特征，存入 SQLite。
- 完全离线、毫秒级余弦相似度检索，不依赖文件名也能找到音色相近的拟音与质感素材。

### AI 音效生成

`AI 工具 → 生成` 分为两个独立板块，生成结果自动保存到 `data\generated\`、入库并选中试听：

- **本地 · SoundBox（离线免费）**：对接本机 [Mirli（原 SoundBox）](https://github.com/HamSanders/soundbox)（`127.0.0.1:17494`），自动检测运行状态、显存与已下载模型，支持一键安装运行时与下载模型。
- **云端 · API**：支持 **Stability AI**、**ElevenLabs** 与自定义 OpenAI 兼容接口，可选中文提示词自动转英文。

---

## UCS 智能整理导出

点击顶栏 **「UCS 整理」** 或按 `Ctrl+U` 打开独立整理中心（与 AI 检索界面分离，互不干扰）：

- 内置官方 **UCS v8.2.1 完整中英双语分类表（753 个标准 CatID、分类与同义词）**，并在设置中支持导入自定义 CSV / JSON 规范表或一键恢复官方默认表。
- **一句话需求批量整理**：输入需求（例如「所有的开门声」「城市环境底噪」），由 AI 与规则联合筛出匹配音频并自动匹配标准 `CatID`。
- **手动选中整理**：也可从主列表右键、多选悬浮条或 AI 检索结果一键送入。
- **安全复制导出**：支持逐条试听、勾选、覆写 CatID 与自定义创建者/项目代号，按标准 UCS 规则**复制重命名**到用户指定目录（可选按分类建子文件夹），同时生成交接用 CSV 清单；**源素材文件一个字节都不改**。

---

## 多选一键拖入 DAW 与声音收集篮

- **主界面直接批量拖入 DAW**：
  - 用 `Shift+单击`、`Ctrl+单击`、`Ctrl+A`（全选当前列表）或 `Shift+↑/↓` 选中多条音频后，**直接按住其中任意一条已选中行**即可一次性拖入 Pro Tools / Reaper / Cubase / Ableton / 资源管理器（多选时列表底部也会浮出 `已选 N 条 · ⠿ 拖入 DAW` 快捷拖手）。
  - 拖出文件严格保持当前列表的视觉顺序，并支持逐条独立效果器/修剪隔离：只有开启了效果器或打了修剪区间的单条音频会离线渲染 24-bit WAV / 裁剪副本，未修改素材零耗时直传原路径。
- **Sound Basket 声音收集篮（`B` 键）**：适合跨多个不同资料库/分类/搜索结果零散挑选、暂存清单、复制路径或批量拖入 DAW。

---
## 效果器、自由悬浮 XY Control、VST3 与采样器

### 内置效果链与自由悬浮 XY Control

波形工具栏左侧 `效果器 ▾` 可一键开启/旁通效果器，或直达内置效果链、采样器与 VST3 插件：

- **内置 7 段实时效果链**：低切、高切、中频 peaking EQ、压缩、卷积混响、并联反馈延时、软削波质感饱和；内置 5 套实用预设（远距离对白 / 电话听筒 / 室内空间 / 老旧磁带 / 空旷大厅）并支持自定义保存。
- **自由悬浮 XY Control**：按住顶栏或边缘即可拖到窗口任意位置，彻底不遮挡波形；提供 8 套正交双轴映射（混响 / 低高通滤波 / 中频 EQ / 压缩 / 延时 / 距离空间 / 质感饱和 / 声像音量）+ 4 套空间场景预设（房间 / 走廊 / 大厅 / 教堂）+ 自定义预设保存，20 ms 平滑无爆音。
- **按素材独立记忆 + 离线 24-bit 渲染**：每条素材记住自己的效果参数，切歌不串味；离线导出与拖入 DAW 自动以原采样率输出 24-bit PCM WAV。
- **实时对数频谱仪与输出电平表**：波形栏可开启 20 Hz – 20 kHz 实时频谱叠加（暂停自动冻结），底栏实时显示带峰值保持的总输出电平。

### VST3 插件与内置采样器

- **VST3 效果器**：支持扫描本机 64 位 `.vst3`（含 Waves 外壳子插件列举）、读参数、隔离旁路进程渲染试听与一键还原原始素材（通过可选 `pyrt\` Python + pedalboard 旁路执行，插件异常不影响主程序）。
- **采样器**：起止点、循环、±12 半音变调与 ±100 音分微调、ADSR、滤波、声像，支持键盘 `A W S E D F T G Y H U J K` 13 键试听并渲染为新素材。

---

## 快捷键与通用撤回

内置 **50 步通用撤回 / 重做栈**（`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`），支持撤回 XY Control 调节、效果器开关与滑杆、修剪选区、列表移除音频、分类与资料库移动/删除。

| 快捷键 | 功能 | 快捷键 | 功能 |
| --- | --- | --- | --- |
| `空格` / `K` | 播放 / 暂停 | `Ctrl+Z` | 撤回上一步 |
| `↑` / `↓` | 上一条 / 下一条 | `Ctrl+Y` / `Ctrl+Shift+Z` | 重做 |
| `Shift+↑` / `↓` | 键盘连选多条 | `Ctrl+A` | 全选当前列表 |
| `Ctrl+F` / `/` | 聚焦搜索框 | `Ctrl+C` | 复制选中路径（支持多选） |
| `Ctrl+I` | 显示 / 隐藏右侧音频信息 | `Ctrl+K` | AI 语义检索 / 生成工作台 |
| `Ctrl+U` | UCS 智能整理导出 | `Ctrl+Shift+F` | 找听感相似（36 维 FFT） |
| `Ctrl+Shift+E` | 内置效果器面板 | `Ctrl+Shift+B` | 旁通 / 启用效果器 |
| `T` / `R` | 波形放大 / 缩小 | `I` / `O` / `Ctrl+E` | 修剪起终点 / 导出选区 WAV |
| `L` / `M` / `S` | 循环 / 静音 / 单声道 | `Delete` / `Backspace` | 移除所选（可 `Ctrl+Z` 撤回） |
| `Ctrl+Alt+C` | 顶部拉帘悬浮窗开关 | `Ctrl+Alt+S` | 侧边贴边隐藏开关 |
| `B` | 加入声音收集篮 | `Esc` | 逐层关闭面板 / 多选 / 停止 |

完整键位、鼠标与 macOS 对应操作详见 [快捷键.md](快捷键.md)。

---

## 支持的格式与多声道波形

| 格式 | 波形解析 | 试听与处理 |
| --- | --- | --- |
| WAV / BWF / RF64 / W64（8/16/24/32-bit PCM、32/64-bit Float、A-law、μ-law） | 原生手写解析（不依赖 ffmpeg） | 原生播放、修剪、离线效果渲染 |
| AIFF / AIFC（含 80-bit extended 采样率） | 原生手写解析 | 自动转临时 WAV 试听与处理 |
| MP3 / FLAC / OGG / Opus / M4A / AAC | 浏览器解码 | 直接试听与频谱相似 |
| 5.1 / 7.1 多声道 WAV | 按 `dwChannelMask` 分泳道绘制（L/R/C/LFE/Ls/Rs…） | 试听与内置效果链立体声降混 |

完整读取 BWF `bext`、iXML、LIST-INFO、ID3、Vorbis/FLAC、MP4 标签与内嵌/同目录封面（只读不写）。

---

## 数据、跨版本继承与隐私

- **便携数据目录（`data\`）**：
  - `data\soundbin.db`（SQLite WAL + FTS5 全文与频谱索引）与 `data\library.json`（清单、资料库、分类、列宽与设置）
  - `data\agent.json` / `data\gen-profiles.json`（AI 检索与云端生成配置，密钥经系统 `safeStorage` 加密）
  - `data\generated\`（AI 生成音频）与 `data\cache\`（波形峰值 / 封面 / 裁剪 / 效果 / VST / 采样器缓存，删缓存不影响原文件）
- **跨版本自动继承**：升级新版便携包时，主题外观与加密 AI 配置会自动从 `%APPDATA%\SoundBin\shared\` 继承，免去重复填写（使用 `--user-data-dir` 启动隔离测试时自动跳过）。
- **隐私可控**：支持一键切换 **纯本地离线** 模式；本地 SoundBox 与 36 维频谱相似全程在本地完成，不上传任何数据。

---
## 从源码运行、打包与项目结构

### 开发运行

仓库源码零第三方 npm 依赖，只需准备 Windows 64 位 Electron 运行时（放到根目录 `runtime\`，支持 Node 22+ 内置 `node:sqlite`）：

```powershell
# 在项目根目录运行（使用临时数据目录，不污染正式清单）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
runtime\electron.exe . --user-data-dir=$env:TEMP\soundbin-dev
```

### 打包便携版

```powershell
powershell -ExecutionPolicy Bypass -File .\build_dist.ps1
```

产物输出到 `dist\SoundBin\SoundBin.exe`（自动执行 `set_exe_icon.ps1` 写入多分辨率 PE 图标，并原地保留已有 `data\`）。

> 提示：`build_dist.ps1` 请保持 **UTF-8 BOM** 编码；项目与解压路径保持纯 ASCII 字符；打包前先退出正在运行的 SoundBin 实例。跨平台构建说明见 [打包与跨平台说明.md](打包与跨平台说明.md)。

### 项目结构

```text
SoundBin/
  src/
    main.js                     Electron 主进程、IPC、极速批量扫描、跨版本配置继承、拉帘/贴边窗口
    preload.js                  contextBridge 安全白名单
    db.js                       SQLite WAL + FTS5 全文检索与 36 维频谱特征表
    ucs.js                      官方 UCS v8.2.1 双语分类表解析与自定义表支持
    peaks-worker.js             后台波形峰值与 36 维 FFT 频谱分析 Worker
    soundbox.js                 Mirli / SoundBox 本地 HTTP 桥接
    records.js                  派生血缘与生成台账
    audio/audio.js              原生 WAV/BWF/AIFF 解析、封面提取与 FFT 声学特征计算
    vst/vst_render.py           可选 VST3 离线渲染旁路脚本
    assets/
      ucs-v8.2.1.json           内置 UCS v8.2.1 官方中英双语分类数据（753 CatID）
      icons/                    16 款可组合矢量与位图品牌图标
      app.ico / app.png         应用主图标
    renderer/
      index.html                主界面与各功能抽屉
      curtain-bar.html          顶部拉帘悬浮拉条无框窗口
      style.css                 基础样式
      studio-theme.css          Studio Pro 7 主题 / 7 强调色 / 5 质感 / 响应式布局
      app.js                    渲染层主控（虚拟列表、波形、XY Control、通用撤回栈、多选拖出、快捷键）
      ai.js                     AI 语义解析、智能库路由、中英文否定边界与听感微调
      spectral-studio.js        36 维 FFT 离线频谱相似与静默后台索引
      ucs-engine.js             UCS 规则匹配与标准命名引擎
      ucs-hub.js                独立「UCS 智能整理导出」中心
      workflow-studio.js        Sound Basket 声音收集篮与智能集合
      import-manager.js         背压流式大库导入与可拖动圆环进度球
      ui-studio.js              主题 / 强调色 / 图标 / 三态窗口 / 实时频谱仪与输出电平表
      xy-config.js              XY Control 正交映射与场景配置
      fx.js / sampler.js / synth.js   Web Audio 实时与离线 DSP 引擎
  build_dist.ps1                Windows 便携版打包脚本
  set_exe_icon.ps1              Win32 PE 多分辨率可执行图标写入脚本
  package.json
  README.md
  LICENSE
  THIRD_PARTY_NOTICES.md
  快捷键.md
  打包与跨平台说明.md
```

---

## 常见问题

- **双击无反应或启动瞬间闪退（`0xc0000005`）**：解压路径里包含中文或非 ASCII 字符，移到 `D:\SoundBin` 等纯英文路径即可。
- **主列表多选拖进 DAW 没反应或顺序不对**：请按住**任意一条已高亮选中的行**直接拖拽（不要拖动未选中的行），也可拖动列表底部的 `⠿ 拖入 DAW` 胶囊；拖出顺序严格与当前列表顺序一致。
- **AI 检索提示未配置密钥**：在 `设置 → AI 与插件`（或 AI 面板顶部「管理…」）填入 DeepSeek / OpenAI / Ollama 接口与密钥即可；只想离线使用时，直接在 AI 面板切换到「纯本地离线」。
- **素材显示「文件缺失」**：文件被移动或外置盘未挂载。挂载回原盘符后 SoundBin 会自动找回，也可右键单条点击「重新检查这个文件」。
- **VST3 扫描不到或渲染失败**：仅支持 64 位 VST3 效果器（不含纯乐器），Waves 外壳首次扫描耗时较长，请耐心等待状态提示。

---

## License 与第三方声明

- SoundBin 源代码采用 **[MIT License](LICENSE)** 开源。
- 内置的官方 **UCS v8.2.1** 规范表、Electron、SQLite、可选本地生成器 **Mirli / SoundBox** 与可选 VST3 旁路组件 **pedalboard** 等第三方版权与授权边界，详见 **[THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)**。

---

**SoundBin 2.1.11** · 用声音设计师的直觉重构音效工作流。
