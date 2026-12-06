# SoundBin

<p align="center">
  <a href="../README.md">English</a> |
  <b>简体中文</b> |
  <a href="README.zh-TW.md">繁體中文</a> |
  <a href="README.ja-JP.md">日本語</a> |
  <a href="README.ko-KR.md">한국어</a>
</p>

> **面向声音设计师的开源音效资产检索、实时试听塑形、UCS v8.2.1 规范整理与 DAW 无缝交接工作台。**
> 把散落在各块硬盘里的海量音效收入同一座高速工作台——毫秒级检索、非破坏性实时调制、按 UCS 规范归档，选中后直接拖进 DAW 时间线。
> **导入绝不复制文件，编辑绝不改写原文件**——SoundBin 始终保护你的原始素材库。

[![Version](https://img.shields.io/badge/version-3.2.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#安装与快速上手)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](../LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-五语种智能整理与安全导出)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-界面个性化与五语种实时切换)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#从源码运行与项目结构)

---

## 目录

- [核心设计理念](#核心设计理念)
- [1. 万级大库引擎、流式导入与低配防卡顿保护](#1-万级大库引擎流式导入与低配防卡顿保护)
- [2. 极速搜索、组合筛选、频谱相似与多语种 AI](#2-极速搜索组合筛选频谱相似与多语种-ai)
- [3. 波形试听、非破坏性塑形与多声道无损拆轨](#3-波形试听非破坏性塑形与多声道无损拆轨)
- [4. 6 轨多轨对比、四边吸附拉帘窗与 DAW 交接](#4-6-轨多轨对比四边吸附拉帘窗与-daw-交接)
- [5. UCS v8.2.1 五语种智能整理与安全导出](#5-ucs-v821-五语种智能整理与安全导出)
- [6. 界面个性化与五语种实时切换](#6-界面个性化与五语种实时切换)
- [安装与快速上手](#安装与快速上手)
- [快捷键与 50 步全局撤回](#快捷键与-50-步全局撤回)
- [支持的格式与元数据](#支持的格式与元数据)
- [数据存储、跨版本继承与隐私](#数据存储跨版本继承与隐私)
- [从源码运行与项目结构](#从源码运行与项目结构)
- [常见问题](#常见问题)
- [License 与第三方声明](#license-与第三方声明)
- [界面预览](#界面预览)

---

## 界面预览

| 素材库与 UCS | 多轨对比 |
| --- | --- |
| ![ 素材库与 UCS ](../assets/screenshots/01-library.png) | ![ 多轨对比 ](../assets/screenshots/02-multi-compare.png) |
| UCS 智能整理 | AI Studio |
| --- | --- |
| ![ UCS 智能整理 ](../assets/screenshots/03-ucs-organize.png) | ![ AI Studio ](../assets/screenshots/04-ai-studio.png) |

## 核心设计理念

- **零第三方 npm 依赖**：基于 Electron 44 + Node 24 内置 `node:sqlite`（WAL + FTS5）与手写原生 PCM/WAV/AIFF/FFT 引擎，无需 ffmpeg 即可完成波形解析、无损裁剪与多声道拆轨。
- **100% 非破坏性工作流**：导入原地建索引不复制文件；修剪、淡入淡出、Varispeed 变调变速、效果链与单声道拆轨全部实时试听，仅在拖入 DAW 或导出时自动离线烘焙为 24-bit WAV 缓存文件。
- **贴合真实 DAW 实战**：四边自由拖动自动吸附拉帘小窗、6 轨 A–F 实时叠听与频谱对比、播放指针定点 `F`/`G` 淡入淡出与弯折曲线、多选批量直拖 DAW 与 50 步全局撤回/重做。

---

## 1. 万级大库引擎、流式导入与低配防卡顿保护

- **多 TB（6–8 TB / 百万级）流式 SQLite WAL + FTS5 引擎**：专为超大规模专业素材库打造，支持分块流式加载、`≥5 万`条自动开启 SQLite 虚拟分页与流式直写、128MB 缓存 + 512MB mmap + 复合覆盖索引、两阶段极速导入、文件夹增量同步与可选实时监控，以及 256 分桶 2ms 波形峰值 LRU 缓存。
- **分类侧栏常驻悬浮球 & 快捷工具箱**：
  - 默认停靠在「分类」侧栏右缘正旁边，一眼可见且不遮挡文字（支持全窗自由拖动记忆位置）。
  - 开始导入时自动触发 **3 次高亮呼吸脉冲 + 3.2 秒进度气泡提示**，导入期展示实时圆环进度、扫描期真暂停与**意外退出 / 闪退续传**（重启后亮起琥珀 `!` 徽章一键续导）。
  - 闲暇时点击展开**快捷工具箱**：1 步切换/旁通效果器预设、快捷调节去静音/淡入淡出/变调、一键备份素材库、清空缓存（实时显示体积）、切换后台听感学习与低配保护。
- **低配机防卡死专项加固**：自动识别 `≤8 GB 内存` 或 `≤4 核 CPU` 机器（也可在设置中手动切换 自动/开启/关闭），动态降载并发与工作线程、启动仅视口按需惰性探测（彻底消灭重启全库风暴）、为坏道/休眠盘加入 5.5 秒单文件超时熔断，并在导入期间自动暂停后台频谱学习。
- **1–5 星评分、备注与目录伴生同步**：列表行内直点打星、右侧检查器编辑备注（支持 `Ctrl+Z` 撤回）；可选开启 `.soundbin.meta.json` 目录伴生文件自动同步，零修改原音频即可跨设备无损恢复评分与备注。
- **整库迁移前缀智能重定位**：外置盘换盘符或资料库整体搬家时，通过缺失横幅或右键资料库一键按相对子路径/公共前缀智能映射，同步迁移 SQLite 频谱索引、派生记录与收集篮。
- **自定义列与元数据检查器**：表头右键显示/隐藏 12 列，右侧信息栏顶部 `⚙` 自由定制展示区块，左侧边线可自由拖宽。

---

## 2. 极速搜索、组合筛选、频谱相似与多语种 AI

- **组合式高级技术筛选条**：按时长区间、声道数、采样率、位深、格式、星级评分与 UCS 大类毫秒级组合过滤，自动联动智能集合与 AI 检索（同步支持自然语言技术参数解析）。
- **36 维离线 FFT 频谱相似 & 双源声学融合（`Ctrl+Shift+F`）**：后台静默提取 36 维声学特征写入 SQLite，毫秒级离线余弦匹配；支持**双源参考融合（Dual-Seed Blend）**，滑动混合两条音频寻找居中过渡听感。
- **醒目离线语义检索 & 开放云端 AI（`Ctrl+K`）**：
  - **一键纯本地离线语义（`⚡ 离线语义`）**：内置中英日韩跨语种声学词典与 `-排除词` 语法，零 API Key、零网络请求毫秒搜遍英文大库。
  - **开放 OpenAI 兼容云端接口**：支持任意兼容 API（DeepSeek / OpenAI / Claude 网关 / 本地 Ollama 等），支持多套 Profile、系统 DPAPI/Keychain 加密密钥保险库与系统代理自动兼容（`net.fetch` 回退）。
  - **零打字「✦ AI 找同款 / 变体」** 与 **看图找声音**。
- **AI 音效生成（`AI 工具 → 生成`）**：
  - **本地 · SoundBox（离线免费）**：对接本机 [Mirli / SoundBox](https://github.com/HamSanders/soundbox)（`127.0.0.1:17494`），自动检测显存与模型，完整兼容百万级 SQLite 分页模式自动入库与试听。
  - **云端 · API**：支持 **Stability AI**、**ElevenLabs** 与自定义 OpenAI 兼容接口，非英语模式自动翻成英文 SFX 提示词，并支持系统代理自动回退。

---

## 3. 波形试听、非破坏性塑形与多声道无损拆轨

- **清爽双层工作台布局 & 波形台全亮置顶**：波形上方专注视图、分析与直拖 DAW（`⠿ 拖入 DAW / 缩放 / 波形适应 / 实时频谱 / 导出选区 / 找听感相似 / XY Control / 多轨对比`），底部播控栏集中高频开关（`循环 / 单声道 / 去静音 / 淡入淡出 / 变调`）。即使打开 AI 检索、找相似或声音收集篮抽屉，底部波形台依然保持 **100% 全亮可直接操作与拖入 DAW**，绝不被黑幕压暗。
- **一键跳过开头静音（`去静音`）**：亚毫秒波形峰值起音检测，内置 6ms 前置保护不削瞬态、绘制半透明琥珀跳过区，播放与循环自动直达有效起音，有手动裁剪选区时自动让位。
- **播放指针 `F / G` 淡入淡出、4 种独立曲线与线上直接弯折**：
  - 点击波形定位播放指针后：**按 `F`** 把起点（或选区左端）→ 指针设为淡入，**按 `G`** 把指针 → 终点（或选区右端）设为淡出（交叉时自动压缩另一侧汇合）；**`Shift+F` / `Shift+G`** 分别清除淡入/淡出。
  - 顶角方块自由拖拽调节时长；淡入/淡出视觉宽度 ≥ 20px 时斜线中段显示控制圆点，**上下拖拽 1:1 贴手弯折弧度**、双击归位、右键曲线区直选预设。
  - **淡入与淡出各自独立 4 种经典曲线**：**上凸（等功率）/ 直线 / 下凹（指数长尾）/ S 型**（支持联动同步）。
  - **自适应比例预设 + 多选批量同时拖入 DAW**：点击底部 `淡入淡出` 弹出 `#fadePop`，提供 `防爆音 15ms / 5% / 15% / 30%`（实时按当前音频/选区长度换算秒数）；多选时勾选 **应用到已选 N 条** 即可按各自时长批量套用（支持单步 `Ctrl+Z` 整体撤回）并一次性多选拖入 DAW，调完自动后台静默预烘焙防拖拽超时。
- **磁带联动变调 / 变速试听（`变调` Varispeed）**：`-12 st ~ +12 st`（`0.50× ~ 2.00×`）实时推子与常用半音挡位，右键一键归零；拖入 DAW 或导出选区自动通过 `OfflineAudioContext` 烘焙为 24-bit WAV（严格先套淡入淡出再变速，试听与导出时长比例 100% 一致）。
- **多声道（Quad / 5.1 / 7.1）单声道独听与无损拆轨**：
  - 按 `dwChannelMask` 分泳道绘制（`L/R/C/LFE/Ls/Rs/Lb/Rb`），自动显示声道控制条。
  - **单击**任意声道胶囊居中单声道独听并高亮泳道；**按住拖拽**任意胶囊直接无损拆出单声道 WAV 进 DAW；支持一键 **拖出全拆轨** 与 **拆轨导出…**。
- **11 模块内置效果器、单条独立 XY Control、非 PCM 裁剪与一键转格式、VST3 WaveShell**：
  - 11 模块实时 DSP（低切 / 高切 / 中频 EQ / 压缩 / 卷积混响 / 反馈延时 / 软削波饱和 + **立体声宽度 M/S / 合唱调制 / 科幻环形调制 / 比特压碎 Lo-Fi**，振荡器按需惰性启停零空转），内置 **11 套预设**，逐条独立记忆，统一 `已更改` 徽章跨列表实时同步，右键支持 `还原所有更改`。
  - **单通道合并离线预烘焙**：裁剪 + 效果器 + 淡入淡出 + Varispeed 合并一次离线渲染（~12ms）并支持空闲静默预烘焙秒拖进 DAW；MP3/FLAC/OGG/M4A 等非 PCM 音频自动 WebAudio 裁剪兜底，右键/信息栏/UCS 整理导出全面支持**一键无损转换 WAV（24/16/32F）/ AIFF 24-bit 与重采样**。
  - **单条独立 XY Control**：切换音频自动收起面板防误调，稳定悬浮在所有右侧抽屉之上；内置 11 套正交映射 + 4 套空间预设。
  - **64 位 VST3 效果器**：支持扫描 `.vst3`（针对 **Waves WaveShell** 提供子插件缓存、实时搜索过滤与 `★` 收藏栏），隔离 Python/pedalboard 旁路渲染。
  - **悬停无缝接管试听**：播放中把鼠标移到其它行直接切换试听，不再需要手动停播；左侧全高通栏分类树 + 置顶「全部音频」+ 分类实时搜索/排序 + 防误触三区拖拽。
  - **13 键采样器**、**实时对数频谱仪（20 Hz – 20 kHz）** 与 **总输出峰值保持电平表（OUT）**。

---

## 4. 6 轨多轨对比、四边吸附拉帘窗与 DAW 交接

- **6 轨实时叠加对比器（A–F）**：支持多选 2–6 条进入或动态增删至 6 轨，提供分轨/六色叠画波形、独立 `Solo` / `Mute` / 增益 / `-2s~+2s` 瞬态偏移、**`Tab` 轮切独听**、全部叠听、一键峰值响度拉平与六色实时 FFT 频谱叠加。
- **三态窗口工作流**：
  - **普通窗口**：完整三栏布局，右侧信息检查器可拖拽调宽（`Ctrl+I`）。
  - **四边自由拖动自动吸附拉帘小窗（`Ctrl+Alt+C`）**：常驻 DAW 上方，收起后浮条可自由拖动并自动吸附到屏幕**上 / 下 / 左 / 右**最近边（左右边切竖向极简胶囊），点一下从对应吸附边展开。
  - **侧边自动隐藏贴边栏（`Ctrl+Alt+S`）**：鼠标靠边滑出、移开自动收起，底栏两排紧凑不裁切。
- **主列表多选直接一键拖入 DAW & 声音收集篮（`B`）**：
  - 用 `Shift` / `Ctrl` / `Ctrl+A` / `Shift+↑↓` 多选后，直接按住任意已选中行（或底部 `⠿ 拖入 DAW` 胶囊）按列表顺序一次性拖入 Pro Tools / Reaper / Cubase / Nuendo / Ableton / 资源管理器。
  - 逐条独立隔离：未改动的素材零耗时直传原路径；带修剪、淡入淡出、变调、效果器或单声道独听的素材自动分哈希目录烘焙独立 24-bit WAV，不同文件夹同名文件绝不覆盖。
  - **声音收集篮（`B`）**：适合跨库/跨搜索结果暂存挑选并统一拖入 DAW。

---

## 5. UCS v8.2.1 五语种智能整理与安全导出

点击顶栏 **「UCS 整理」** 或按 `Ctrl+U` 打开独立整理中心：
- 内置官方 **UCS v8.2.1 五语种标准分类表（753 条官方 CatID + 同义词）**，完整覆盖英/简/繁/日/韩，并支持导入自定义 CSV/JSON 规范表。
- 支持一句话需求批量整理或从列表/AI 结果一键送入；逐条试听、自定义 CatID / 创建者 / 项目代号，**安全复制重命名导出**到目标目录（可选按分类建子文件夹）并附带 CSV 交接清单，原文件零改动。

---

## 6. 界面个性化与五语种实时切换

- **五语种实时无重启切换**：新安装默认国际主流 **English (`en-US`)**，可在 `设置 → 常规 → 界面语言` 一键切换 **`English` / `简体中文` / `繁體中文` / `日本語` / `한국어`**；用户素材文件名、路径、自定义分类与备注 100% 原样隔离。
- **Studio Pro & 苹果风 macOS 视觉系统**：**9 套声学与苹果风主题**——全新加入 **macOS 浅色**（Finder 磨砂通透侧栏、纯白清单与苹果蓝 `#007AFF` 胶囊控件）与 **macOS 深色**（Logic 风格深炭磨砂与 `#0A84FF` 配色），搭配 7 组强调色、5 种背景质感、机架 / 玻璃材质与 16 款品牌图标，支持 JSON 一键导入/导出配置（自动剔除密钥与路径）。

---

## 安装与快速上手

### Windows 64 位便携版（推荐）
1. 前往 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下载 `SoundBin-3.2.0-Windows-x64.zip`。
2. **解压到纯英文（ASCII）路径**，如 `D:\SoundBin`（路径含中文可能导致 Electron 启动报错 `0xc0000005`）。
3. 双击 `SoundBin.exe` 即可运行，无需安装 Node.js 或任何系统依赖。

### macOS 版（Apple Silicon `arm64` & Intel `x64`）
macOS 版本通过 GitHub Actions 免费构建并执行 Ad-hoc 自签名（零门槛开源发布，无需每年 \$99 Apple 开发者账号）：

- **方式一：Homebrew Cask 一行安装（自动解除隔离，最省心）**：
  ```bash
  brew install --cask ./packaging/homebrew/soundbin.rb
  ```
- **方式二：下载压缩包 / DMG 手动安装**：
  1. 从 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下载 `SoundBin-3.2.0-macOS-arm64.zip`（M1/M2/M3/M4）或 `SoundBin-3.2.0-macOS-x64.zip`（Intel）。
  2. 解压后将 `SoundBin.app` 拖入「应用程序（`/Applications`）」。
  3. 首次启动前在终端执行一次解除 macOS 隔离标记命令：
     ```bash
     xattr -cr /Applications/SoundBin.app
     ```
  4. 双击 `SoundBin.app` 即可使用。

### 系统要求
- **系统**：64 位 Windows 10 / 11，或 macOS 12+（Apple Silicon / Intel）。
- **内存**：建议 8 GB 及以上（4 GB / 4 核低配机自动启用**低配防卡顿保护**；25 万条 / 多 TB 大库自动启用 SQLite 虚拟分页）。
- **本地 SoundBox 生成（可选）**：运行 Mirli 推荐 6 GB 以上显存 NVIDIA GPU。

### 五分钟上手
1. **极速导入**：把音效文件夹拖进窗口，悬浮球后台流式建树同时可立即试听。
2. **精准寻声**：`Ctrl+F` 秒搜、用组合筛选条精准过滤、`Ctrl+Shift+F` 频谱找相似或 `Ctrl+K` AI 语义检索。
3. **非破坏性塑形**：点 `去静音`、波形定位后按 `F`/`G` 拉出淡入淡出并拖弯曲线、调 `变调`、独听 5.1 单声道或调 `XY Control` / `效果器`，随时 `Ctrl+Z` 撤回。
4. **一键进 DAW**：单选或多选后直接按住高亮行拖到 DAW 时间线。

---

## 快捷键与 50 步全局撤回

内置 **50 步通用撤回 / 重做栈**（`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`），覆盖淡入淡出（含批量与曲线）、变调、修剪、XY Control、效果器、评分备注、列表移除与分类/资料库变动。

| 快捷键 | 功能 | 快捷键 | 功能 |
| --- | --- | --- | --- |
| `空格` / `K` | 播放 / 暂停 | `Ctrl+Z` | 撤回上一步 |
| `↑` / `↓` | 上一条 / 下一条 | `Ctrl+Y` / `Ctrl+Shift+Z` | 重做 |
| `Shift+↑` / `↓` | 键盘连选多条 | `Ctrl+A` | 全选当前列表 |
| `Ctrl+F` / `/` | 聚焦搜索（`Shift+Enter` 进 AI） | `Ctrl+C` | 复制选中路径（支持多选） |
| `Ctrl+I` | 显示 / 隐藏右侧音频信息 | `Ctrl+K` | AI 语义检索 / 生成工作台 |
| `Ctrl+U` | UCS v8.2.1 智能整理导出 | `Ctrl+Shift+F` | 找听感相似（36 维 FFT） |
| `Ctrl+Shift+E` | 内置效果器面板 | `Ctrl+Shift+B` | 旁通 / 启用效果器 |
| `T` / `R` | 波形放大 ×2 / 缩小 ÷2 | `I` / `O` / `Ctrl+E` | 修剪起终点 / 导出选区 WAV |
| `F` / `G` | 淡入到播放指针 / 从指针淡出 | `Shift+F` / `Shift+G` | 清除淡入 / 清除淡出 |
| `L` / `M` / `S` | 循环 / 静音 / 单声道 | `Tab` | 多轨对比轮切 Solo |
| `B` | 加入声音收集篮 | `Delete` / `Backspace` | 移除所选（可 `Ctrl+Z` 撤回） |
| `Ctrl+Alt+C` | 四边吸附拉帘窗开关 | `Ctrl+Alt+S` | 侧边自动隐藏贴边栏开关 |
| `Esc` | 逐层关闭弹窗 / 抽屉 / 多选 → 停止 | `Home` / `End` | 跳到第一条 / 最后一条 |

> macOS 上 `Ctrl` 自动对应 `Cmd`。完整键位与鼠标手势详见 [快捷键.md](../快捷键.md)。

---

## 支持的格式与元数据

| 格式 | 波形解析 | 试听与处理 |
| --- | --- | --- |
| WAV / BWF / RF64 / W64（8/16/24/32-bit PCM、32/64-bit Float、A-law、μ-law） | 原生零依赖手写解析 | 试听、修剪、淡入淡出、变调、效果链、无损单轨拆分 |
| AIFF / AIFC（含 80-bit extended 采样率） | 原生手写解析 | 自动转临时 WAV 试听与处理 |
| MP3 / FLAC / OGG / Opus / M4A / AAC | 浏览器 Web Audio 解码 | 试听、频谱相似、淡入淡出/变调/效果链烘焙 |
| Quad / 5.1 / 7.1 多声道 WAV | 按 `dwChannelMask` 分泳道绘制 | 单声道居中独听 + 无损单轨拖拽/批量导出 |

完整只读解析 BWF `bext`、iXML、LIST-INFO、ID3、Vorbis/FLAC、MP4 标签与内嵌/同目录封面。

---

## 数据存储、跨版本继承与隐私

- **便携数据目录（`data\`）**：包含 `soundbin.db`（SQLite WAL + FTS5 + 36 维频谱特征）、`library.json`、加密 `agent.json` / `gen-profiles.json`、`perf-prefs.json`、`import-session.json`、`generated\` 与可随时清理的 `cache\`。
- **跨版本自动继承**：升级新版便携包时自动从 `%APPDATA%\SoundBin\shared\` 继承主题、语言与加密 AI 配置（使用 `--user-data-dir` 沙盒测试时自动隔离）。
- **隐私可控**：离线 FFT 相似、本地 SoundBox 与纯本地离线 AI 模式零数据上传；API 密钥均由系统 `safeStorage` 加密保护。

---

## 从源码运行与项目结构

零第三方 npm 依赖，只需准备 Windows x64 Electron 运行时（Node 22+ 含内置 `node:sqlite`）放入 `runtime\`：

```powershell
# 开发运行（独立临时数据目录，不污染正式库）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
runtime\electron.exe . --user-data-dir=$env:TEMP\soundbin-dev

# 打包 Windows 便携版（输出 dist\SoundBin\SoundBin.exe）
powershell -ExecutionPolicy Bypass -File .\build_dist.ps1
```

> `build_dist.ps1` 请保持 **UTF-8 BOM** 编码，打包前先退出正在运行的 SoundBin 实例。跨平台说明见 [打包与跨平台说明.md](../打包与跨平台说明.md)。

```text
SoundBin/
  src/
    main.js                     主进程、IPC、批量扫描、低配保护、拉帘/贴边窗口、无损拆轨
    preload.js                  contextBridge 安全白名单
    db.js                       SQLite WAL + FTS5 + 36 维频谱特征表
    ucs.js                      UCS v8.2.1 五语种分类表解析与自定义表支持
    peaks-worker.js             后台波形峰值与 36 维 FFT 频谱分析 Worker
    soundbox.js / records.js    本地 Mirli/SoundBox 桥接与派生血缘台账
    audio/audio.js              原生 WAV/BWF/AIFF 解析、无损声道提取、封面与 FFT
    vst/vst_render.py           可选 VST3 隔离旁路渲染脚本（Python + pedalboard）
    locales/                    五语种词典、动态模式规则与统一主进程错误码表
    assets/                     UCS v8.2.1 五语种表（753 CatID）、16 款品牌图标与 app.ico
    renderer/
      index.html / curtain-bar.html   主工作台与四边吸附拉帘悬浮小窗
      style.css / studio-theme.css    基础样式、7 主题、5 质感与 460px 贴边响应式布局
      app.js                          虚拟列表、波形、F/G 淡入淡出、弯折曲线、变调、撤回、多选拖出
      fx.js / sampler.js / synth.js   Web Audio 实时与离线 DSP（曲线、Varispeed、7 段 FX、采样器）
      i18n.js                         零依赖五语种实时翻译引擎
      ai.js / spectral-studio.js      多语种 AI 检索与 36 维离线 FFT 相似引擎
      ucs-engine.js / ucs-hub.js      UCS 规则匹配与安全复制重命名整理中心
      ab-compare.js / ab-render.js    6 轨 A–F 对比器与六色实时频谱视图
      import-manager.js               背压流式导入、常驻悬浮球、快捷工具箱与断点续传
      workflow-studio.js / studio-enhancements.js  收集篮、智能集合、组合筛选、评分与智能重定位
      ui-studio.js / xy-config.js     主题图标、三态窗口、实时频谱仪、电平表与 XY Control
  docs/                         多语言文档（zh-CN / zh-TW / ja-JP / ko-KR）
  build_dist.ps1 / set_exe_icon.ps1
```

---

## 常见问题

- **双击无反应或启动闪退（`0xc0000005`）**：解压路径含中文或非 ASCII 字符，移至 `D:\SoundBin` 等纯英文路径即可。
- **多选拖入 DAW 只拖了一条**：请按住**任意一条已高亮选中的行**直接拖拽，或拖动底部 `⠿ 拖入 DAW` 胶囊，顺序严格按列表排列。
- **提示未配置 AI 密钥**：在 `设置 → AI 与插件` 填写 DeepSeek / OpenAI / Ollama 配置，或直接在 AI 面板切为 **纯本地离线** 模式。
- **显示「文件缺失」**：重新挂载外置盘，或通过缺失横幅 / 右键资料库使用 **智能重定位** 一键修复路径。
- **VST3 扫描或渲染异常**：仅支持 64 位 VST3 效果器（不含纯乐器），Waves 外壳首次扫描耗时略长请耐心等待。

---

## License 与第三方声明

本项目基于 **GNU General Public License v3.0（[LICENSE](../LICENSE)）** 开源发布，第三方许可与致谢见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
