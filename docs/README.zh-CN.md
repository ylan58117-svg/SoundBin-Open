# SoundBin

<p align="center">
  <a href="../README.md">English</a> |
  <b>简体中文</b> |
  <a href="README.zh-TW.md">繁體中文</a> |
  <a href="README.ja-JP.md">日本語</a> |
  <a href="README.ko-KR.md">한국어</a>
</p>

> **面向声音设计师的开源音效资产管理、本机 CLI / 云端 AI 语义检索、实时 Pro-Q 3 / 原厂 VST3 塑形、UCS v8.2.1 规范整理与 DAW 无缝交接工作台。**
> 把散落在多块硬盘里的 TB 级海量音效收入同一座高速工作台——支持**本机 Agent CLI 免密钥直连**、云端 API、多模型分工协作、纯本地离线语义与 36 维 FFT 听感匹配；支持 **12 节点 Pro-Q 3 动态 EQ** 与**原厂 VST3/AU 边听边改**；支持**移动硬盘便携档案跨机免重扫**；选中即可直接拖进 DAW 时间线。
> **导入绝不复制文件，编辑绝不改写原文件**——SoundBin 始终保护你的原始素材库。

[![Version](https://img.shields.io/badge/version-3.7.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#安装与快速上手)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](../LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-五语种智能整理与安全导出)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-界面美学五语种实时切换与应用内热更新)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#从源码运行与项目结构)

<p align="center">
  <img src="screenshots/01-workbench-hero.png" alt="SoundBin 主工作台 — 素材库、波形裁剪选区与可弯折淡入淡出曲线" width="100%" />
</p>

---

## 核心优势一览

| 维度 | SoundBin 开箱即得的硬核能力 |
| --- | --- |
| **三引擎 AI 检索** | **本机 Agent CLI 免密钥直连**（CodeBuddy / WorkBuddy、Claude Code、Codex、Gemini CLI、Ollama）+ **云端 OpenAI 兼容 API** + **100% 纯本地离线多语语义** + **多模型分工协作**（识图 / 扩词路由 / 精排分别指派模型） |
| **实时音频塑形与频谱洞察** | **Pro-Q 3 风格 12 节点 7 形态动态 EQ**、**11 模块内置效果链**、**原厂 VST3/AU 边听边改宿主**（内置嵌入式 Python 3.12 + `pedalboard 0.9.26`）、**1–4 面板同步 XY 联控**、**20Hz–奈奎斯特彩色频谱热力图（含 96k/192k 超声）**、**一键倒放**、**波形削波标注 + 护耳限幅** |
| **多 TB 大库与长录音拆条** | **6–8 TB / 百万级 SQLite WAL + FTS5（中文 Bigram 毫秒秒搜）**、**长录音虚拟拆条 Subclips & WAV Cue/Regions**（零改原文件、独立打星与批量编号导出）、`<5 ms` 封面缩略图、**纯音频内容跨名查重**、**移动硬盘便携档案（`.soundbin\catalog.sbcat`）防毁档合并** |
| **三端直连与工业元数据** | **⚡ Wwise WAAPI / REAPER 真贴轨 / Pro Tools 25.6 PTSL 三端异步一键投递**、**自定义 Sync Point 撞击同步点（`P`）**、**分级安全 BWF `bext` + `iXML <UCS>` 写回（必留 `.bak`）**、**6 轨 A–F 对比**、5.1/7.1 多声道原样无损烘焙与拆轨、**Ed25519 验签 ~2.7 MB 热更新** |
| **架构与隐私** | **零第三方 npm 运行依赖**（Electron 44 + Node 24 原生 `node:sqlite`），100% 非破坏性编辑，系统 DPAPI / Keychain 加密密钥保险库，GNU GPL-3.0 开源 |

---

## 目录

- [1. AI 语义检索、本机 Agent CLI 免密钥直连与多模型协作](#1-ai-语义检索本机-agent-cli-免密钥直连与多模型协作)
- [2. Pro-Q 3 动态 EQ、原厂 VST3/AU 实时宿主、多面板 XY 与波形工作台](#2-pro-q-3-动态-eq原厂-vst3au-实时宿主多面板-xy-与波形工作台)
- [3. 多 TB 大库引擎、纯音频内容查重与移动硬盘便携记录](#3-多-tb-大库引擎纯音频内容查重与移动硬盘便携记录)
- [4. 6 轨多轨对比、三态窗口与 DAW 无缝交接](#4-6-轨多轨对比三态窗口与-daw-无缝交接)
- [5. UCS v8.2.1 五语种智能整理与安全导出](#5-ucs-v821-五语种智能整理与安全导出)
- [6. 界面美学、五语种实时切换与应用内热更新](#6-界面美学五语种实时切换与应用内热更新)
- [安装与快速上手](#安装与快速上手)
- [快捷键与 50 步全局撤回](#快捷键与-50-步全局撤回)
- [支持的格式与元数据](#支持的格式与元数据)
- [数据存储、跨版本继承与隐私](#数据存储跨版本继承与隐私)
- [从源码运行与项目结构](#从源码运行与项目结构)
- [常见问题](#常见问题)
- [License 与第三方声明](#license-与第三方声明)

---

## 1. AI 语义检索、本机 Agent CLI 免密钥直连与多模型协作

点击顶栏 **「AI 工具」** 或按 `Ctrl+K` 打开（也可以在主搜索栏直接按 `Shift+Enter` 进 AI 检索）：

### 三大独立检索引擎（互不覆盖，随时无缝切换）
云端 API 与本机 CLI 彻底分板块管理——切到本机 CLI 时**自动保留你已保存的云端 API 密钥与 Profile，绝不删除**。

- **⚡ 本机 Agent CLI（免 API 密钥直连）**：
  - **一键自动发现本机已装 CLI**：自动扫描并接入 **CodeBuddy / WorkBuddy CLI**、**Claude Code CLI**、**Codex CLI**、**Gemini CLI** 与 **Ollama**，无需额外购买或填写 API Key，直接在软件内选模型检索。
  - **CodeBuddy / WorkBuddy 深度桥接**：通过本地 HTTP 桥接（`src/codebuddy.js`）实时拉取可用模型列表与积分倍率，检索后在模型条下方实时展示**本次与累计积分 / Token 消耗**。
- **✦ 云端 API（开放 OpenAI 兼容接口）**：
  - 支持 **DeepSeek / OpenAI / OpenRouter / Moonshot / SiliconFlow / Claude 网关**及任意 OpenAI 兼容接口，支持多套 Profile 切换、系统 DPAPI / Keychain 加密保险库与系统代理自动回退（`net.fetch`）。
  - **实时余额与用量遥测**：支持 DeepSeek / OpenRouter / Moonshot / SiliconFlow 一键实时查余额，同步统计每次检索与会话累计 Token。
- **⚡ 100% 纯本地离线语义检索（免 API、零联网）**：
  - 内置中英日韩跨语种声学词典 + UCS v8.2.1 同义词扩展 + `-排除词` 否定语法 + `"精确短语"`，离线毫秒级用中文搜遍英文大库。

### 多模型分工协作、内联速调与结果波形秒开

<p align="center">
  <img src="screenshots/02-ai-cli-multi-agent.png" alt="SoundBin AI 语义检索 — 本机 CodeBuddy CLI、官方品牌图标与多模型分工协作" width="100%" />
</p>
- **多 Agent 阶段分工协作**：可分别指定不同模型负责**识图拆解（看图找声音）**、**翻译扩词与选库路由**、**流式精选排序**（内置一键三模型预设）。看图检索时，视觉模型把画面描述与目标声音清单完整接力给下游纯文本精排模型，杜绝误报「图片未提供」。
- **面板内联直调 + 官方品牌图标**：无需反复跳转设置页——直接在 AI 检索面板内联切换模型、调节**思考强度**（`默认 / 低 / 中 / 高 / 极致 / 关`）与修改多模型分工；所有模型与 CLI 均配官方品牌 SVG 图标（`DeepSeek`、`混元 Hy`、`GLM`、`MiniMax`、`Kimi`、`Claude`、`OpenAI`、`Gemini`、`Qwen`、`Ollama`）。
- **流式逐条出结果 & 双语目录精准路由**：通过 NDJSON 流式返回，出一条显示一条（返回上限支持 `20 / 36 / 60 / 100` 条自选）；同步覆盖中英文目录精准选库与小库抽样兜底，另提供「深度翻库」模式通读全库。
- **AI 结果自动补探 + 波形缓存预热 & 完整检索历史**：
  - 检索出结果（含流式首批与历史恢复）后，后台自动小批补齐每条结果的时长 / 采样率 / 声道，并低优先级静默预热前 12 条波形到主进程内存 LRU + `.bin` 缓存（遇用户点击立即让路），点击结果几乎秒出波形。
  - 自动记录**检索历史**与手动**已保存**方案，卡片固定舒适高度可顺畅滚动，醒目展示当时输入的检索词 + 时间 + 引擎模式 + 条数 + `看图` 徽标，多 TB 分页模式重启后亦可无损恢复结果。
- **36 维离线 FFT 频谱相似 & 双源融合（`Ctrl+Shift+F`）**：后台静默提取 36 维声学特征写入 SQLite，支持离线余弦找相似、**双源参考融合（Dual-Seed Blend）**与零打字「✦ AI 找同款 / 变体」。

### AI 音效生成（`AI 工具 → 音频生成`）
- **本地 · SoundBox（离线免费）**：对接本机 [Mirli / SoundBox](https://github.com/HamSanders/soundbox)（`127.0.0.1:17494`），自动识别显存与模型，完整支持百万级 SQLite 模式自动入库与试听。
- **云端 · API**：支持 **Stability AI**、**ElevenLabs**（支持实时余额/额度查询）与自定义兼容接口，非英语提示词自动译成专业英文 SFX 描述。

---

## 2. Pro-Q 3 动态 EQ、原厂 VST3/AU 实时宿主、多面板 XY 与波形工作台

### 统一工作室效果机架（`Ctrl+Shift+E`）

<p align="center">
  <img src="screenshots/03-fx-proq3-eq.png" alt="SoundBin 音频效果机架 — Pro-Q 3 风格 12 节点动态参量均衡与压缩动态" width="100%" />
</p>

- **Pro-Q 3 风格 12 节点动态参量均衡器**：
  - 最多支持 **12 个彩色可拖拽节点**，实时绘制 RBJ 双二阶总曲线与单节点高亮色块填充。
  - **7 种滤波形态**：`钟形`、`低频搁架`、`低切`、`高频搁架`、`高切`、`陷波`、`带通`。
  - 点击曲线任意位置即可新增节点，拖拽调频点/增益、滚轮调 Q 值，右键节点随时切换滤波形态、旁通或删除。
- **11 模块内置实时 DSP 效果链 + 11 套工作室预设**：动态 EQ、压缩器（实时传输曲线 + GR 增益衰减表）、M/S 立体声宽度、卷积混响、反馈延时、软削波饱和、合唱调制、科幻环形调制、比特压碎 Lo-Fi（振荡器按需惰性启停零空转）。逐条独立记忆、跨列表统一 `已更改` 徽章、单通道 ~12ms 合并预烘焙，支持一键 `还原所有更改`。
- **原厂 VST3 / AU 真·实时边听边改宿主**：
  - **开箱零配置**：Windows 便携版已内嵌 **Python 3.12 + `pedalboard 0.9.26`**，无需用户另装 Python 环境。
  - **边调边听**：直接唤起本机 64 位 VST3/AU 插件原厂界面，拧旋钮时按空格即可实时试听渲染后的声音；插件窗无需关闭就能直接切歌试听，且中途切换其他效果器会自动关闭旧窗并拉起新插件。
  - **多分类插件库**：自动归类到 `全部 / EQ / 压缩动态 / 混响延时 / 饱和激励 / 调制 / 空间声场 / 工具 / 收藏`，支持 **Waves WaveShell** 子插件缓存与搜索过滤，并自动过滤无法作为效果器挂载的纯乐器（如 Kontakt）。

<p align="center">
  <img src="screenshots/04-vst3-live-host.png" alt="SoundBin 原厂 VST3/AU 实时宿主与多分类插件浏览器" width="100%" />
</p>

- **对称多面板 XY Control 联控（1–4 块同屏）**：可同时呼出 **最多 4 个独立 XY 触控面板**同屏联动控制不同效果维度（滤波、混响、延时、质感、声像/增益、压缩、距离、调制、Lo-Fi、环调、EQ），自带深色预设选择器与四角实时读数。

<p align="center">
  <img src="screenshots/05-multi-xy-rack.png" alt="SoundBin 4 面板同屏对称 XY Control 实时联控" width="100%" />
</p>

### 波形试听、虚拟拆条、彩色频谱热力图与多声道处理

<p align="center">
  <img src="screenshots/07-subclips-spectrogram.png" alt="SoundBin v3.7 — 长录音虚拟拆条 Subclips、WAV Cue 标记、Sync Point 与 96kHz 彩色频谱热力图" width="100%" />
</p>

- **全奈奎斯特彩色频谱热力图（20 Hz – 96k/192k 超声）**：在波形顶栏一键切换 `关 / 波形叠加 / 纯热力图`，60fps 离屏渲染，混合对数-超声刻度同时清晰呈现 `50 Hz` 交流电嗡声与 `20k–80k Hz` 超高频能量，鼠标悬停实时读取 `Hz + dBFS` 探针。
- **长录音虚拟拆条（Subclips）与内嵌 WAV Cue / Regions**：原生解析 WAV `cue ` 与 `LIST adtl`（`labl` / `ltxt`）并在波形上绘制可点击跳转的 Marker 旗标与区间高亮；毫秒级瞬态/静音阈值自动拆条（默认 `-42 dBFS / 180 ms / 80 ms / 8 ms 前置 / 60 ms 尾部`）**零修改原文件、零磁盘膨胀**。主列表行首显示 `▸ N 段` 一键展开虚拟子行，支持独立试听、独立打星、`↑/↓` 逐段跳听、单段直拖入 DAW / 送至 Wwise 与批量编号导出 `_01.wav ~ _NN.wav`。
- **一键倒放、所听即所得统一离线烘焙 & 180ms 预烘焙状态灯**：严格对齐实时试听顺序（`Trim → 干声 Fade → 倒放 → Varispeed → 多声道直通 DSP → 活体 VST3 快照`），完整保留 `5.0 / 5.1 / 7.1 / Ambisonics` 原多声道，支持 MP3/FLAC/OGG 进 VST3，可选交付采样率/位深与干净命名模板。
- **波形削波标注 + 护耳限幅监听（`护耳限幅`）**：
  - 波形峰值达到 `≥ -0.1 dBFS` 自动绘制红色削波警示线并亮起 `CLIP` 徽标。
  - 底部播控条内置三挡护耳开关（**关闭 / 防爆限幅 -1 dBFS / 护耳均响**）：遇到极响素材时自动做纯线性预衰减保护耳朵，不误伤本就需要失真质感的音效。
- **音频输出设备热切换**：基于原生 `setSinkId()` 直接在外接声卡、监听音箱、耳机与虚拟声卡间一键切换（主播放器 / 多轨对比 / 采样器同步生效），USB 拔插自动安全回退。
- **播放指针 `F / G` 淡入淡出、4 种弯折曲线与批量套用**：
  - 点波形定位指针后按 **`F`** 设淡入、按 **`G`** 设淡出（`Shift+F` / `Shift+G` 单独清除）；中段控制点上下拖动 1:1 弯折弧度，淡入与淡出分别支持 **上凸（等功率）/ 直线 / 下凹 / S 型** 4 种曲线。
  - 自适应比例预设（`防爆音 15ms / 5% / 15% / 30%`）支持多选一键批量套用（单步 `Ctrl+Z` 整体撤回）并直接批量拖入 DAW。
- **一键跳过开头静音（`去静音`）& 磁带变调变速（`变调` Varispeed）**：亚毫秒起音检测（6ms 前置保护不削瞬态）；`-12 st ~ +12 st`（`0.50× ~ 2.00×`）实时试听并在拖入 DAW 时无损烘焙为 24-bit WAV。
- **多声道（Quad / 5.1 / 7.1）单声道独听与无损拆轨**：按 `dwChannelMask` 分泳道绘制（`L/R/C/LFE/Ls/Rs/Lb/Rb`），单击胶囊居中单声道独听、直接拖拽胶囊无损拆单轨进 DAW，或一键全拆轨导出。
- **13 键采样器**、**实时对数频谱仪（20 Hz – 20 kHz）**、**峰值保持 OUT 电平表**、**非 PCM（MP3/FLAC/OGG/M4A）裁剪兜底** 与 **一键 WAV（16/24/32F）/ AIFF 24-bit 重采样转格式**。

---

## 3. 多 TB 大库引擎、纯音频内容查重与移动硬盘便携记录

- **多 TB（6–8 TB / 百万级）流式 SQLite WAL + FTS5 引擎**：分块流式加载、`≥5 万`条自动开启虚拟分页与直写、128MB 缓存 + 512MB mmap、两阶段极速导入、文件夹增量同步与可选实时监控，支持整库清空/单删且彻底杜绝孤儿分类。
- **机械盘交互优先 & 封面/波形秒开**：
  - 用户点播与滚屏时，后台频谱学习与元数据补齐自动让出磁盘，视口探测跳过额外随机寻道（提速 `4×`）。
  - 主进程 **RAM 峰值 LRU + 256 分桶 `.bin` 磁盘缓存**，超长多声道 WAV 自适应步进计算。
  - **SQLite 封面持久索引（`art_index`）+ 96×96 缩略图**：重启后整屏封面 `<5 ms` 秒出。
- **纯音频载荷内容查重（跨文件名 / 跨分类）**：
  - 仅抽样音频纯载荷（单文件 `~56 KB` I/O，耗时 `<2 ms`），彻底绕过文件名、分类名与 BWF/ID3 元数据头差异，精准揪出不同目录或不同命名下实际完全相同的重复素材。
  - 支持**导入前批量去重确认**（默认跳过或勾选导入、支持原地双版本对比试听）与**设置页全库查重清理**。
- **移动硬盘便携记录（`.soundbin\catalog.sbcat`）—— 跨设备插盘免重扫**：
  - 导入完成后自动在对应盘符根目录维护一份轻量相对路径档案，记录该盘的分类树、重命名、元数据、评分备注及可选的 AI 检索历史。
  - 把移动硬盘插到另一台装有 SoundBin 的电脑上，软件自动识别该档案并弹出横幅，**一键无损载入整块盘的分类与记录，彻底免去重新扫描导入**。
- **分类侧栏常驻悬浮球、快捷工具箱与低配防卡顿保护**：
  - 导入期展示实时圆环进度、扫描真暂停与**意外退出 / 闪退一键续传**；空闲点击展开快捷工作室工具箱。
  - 自动识别 `≤8 GB 内存` 或 `≤4 核 CPU` 启用低配保护（也可手动开关），内置坏道/休眠盘超时熔断。
- **组合式高级技术筛选条**、**1–5 星评分与备注（可选 `.soundbin.meta.json` 目录伴生同步）**、**前缀智能重定位** 与 **12 列 / 右侧信息检查器自由定制**。

---

## 4. 6 轨多轨对比、三态窗口与 DAW 无缝交接

<p align="center">
  <img src="screenshots/06-multitrack-compare.png" alt="SoundBin 6 轨多轨实时对比器（A–F）" width="100%" />
</p>

- **6 轨实时叠加对比器（A–F）**：支持多选 2–6 条进入或动态增删至 6 轨，提供分轨/六色叠画波形、独立 `Solo` / `Mute` / 增益 / `-2s~+2s` 瞬态偏移、**`Tab` 轮切独听**、全部叠听、一键峰值响度拉平与六色实时 FFT 频谱叠加。
- **双态窗口工作流**：
  - **普通窗口**：完整三栏工作室布局，AI / 效果器 / 采样器 / UCS 整理全部采用清爽居中大模态窗，底部波形台始终保持 **100% 全亮可交互**。
  - **四边磁吸拉帘小窗（`Ctrl+Alt+C`）**：常驻 DAW 上方，收起后浮条可自由拖动并自动吸附到屏幕**上 / 下 / 左 / 右**最近边，并内置 `⚡` 一键直贴 DAW 按钮。
- **⚡ Wwise / REAPER / Pro Tools 三端异步一键投递（全局 `F9` / `Ctrl+Alt+Enter` / `Ctrl+Shift+D` / `Ctrl+Shift+C`）**：彻底摆脱 Windows 200 ms 拖拽超时限制，支持多选队列、虚拟子片段 Subclips、长音频与活体 VST3 快照异步烘焙及采样率/位深统一，并自带 0ms 不抢焦悬浮状态条：

<p align="center">
  <img src="screenshots/08-daw-wwise-deliver.png" alt="SoundBin v3.7 — Wwise WAAPI / REAPER 真贴轨 / Pro Tools 25.6 PTSL 三端一键异步投递" width="100%" />
</p>
  - **Wwise WAAPI 零依赖直连**：利用 Node 24 原生 `WebSocket` 直连 `ws://127.0.0.1:8080/waapi`（`wamp.2.json`），实时显示当前工程与选中容器（`ak.wwise.ui.getSelectedObjects`），自动烘焙落盘至 `Originals\SFX\SoundBin\` 并调用 `ak.wwise.core.audio.import` 创建 Sound SFX。
  - **REAPER 真贴轨直连**：支持 REAPER Web Remote HTTP API 与 `-nonewinst` 单实例 ReaScript Lua 桥接（`AddMediaItemToTrack` + `D_SNAPOFFSET`），默认支持**多选同起点纵向并行铺轨**（亦可切同轨顺次连贴）、单步原子撤回及自定义 Sync Point 精准对齐。
  - **Pro Tools 25.6+ PTSL gRPC 直连**：精准对齐 Pro Tools 25.6 `PTSL.dll` 协议规范（`ImportAudioToClipList` + `SpotClipsByID` + `CreateNewTracks` + `Undo`），支持中文/Unicode 路径无损硬链中转、**原生轨道声道宽度规范**、**立体声/多声道自动拆入相邻单声道轨（1 步原子 `Ctrl+Z` / 弹窗一键撤回）**、默认**多选同起点纵向并行铺轨**，以及编辑光标 / 原始 BWF Timecode / 自定义 Sync Point（`P`）对齐。
- **工业级 BWF `bext` + `iXML（<UCS> & <SYNC_POINT_LIST>）` 分级安全写回**：默认仅保存至 SQLite 与 `.soundbin.meta.json` 伴生文件（原音频 0 字节改动）；仅经用户显式二次确认后才原子写回标准 `bext` + `LIST-INFO` + `iXML` 块，完整保留原有 `cue `/`adtl` 与 100% 比特一致 PCM 数据，并强制留存 `.wav.bak` 原文件备份。
- **主列表多选一键拖入 DAW & 声音收集篮（`B`）**：
  - 支持 `Shift` / `Ctrl` / `Ctrl+A` / `Shift+↑↓` 多选，按住高亮行（或底部 `⠿ 拖入 DAW` 胶囊）按顺序一次性拖入 Pro Tools / Reaper / Cubase / Nuendo / Ableton Live / 资源管理器。
  - 未改动素材零耗时直传原路径；带修剪、淡入淡出、变调、效果器或单声道独听的素材自动按哈希隔离烘焙为独立 24-bit WAV。
  - **悬停试听默认关闭**：v3.6.1 起默认关闭，防止浏览列表或 AI 检索结果时误触发播放；需要时可在 `设置 → 常规 → 试听` 随时开启并调节停留时长（`0.1s – 3.0s`）。

---

## 5. UCS v8.2.1 五语种智能整理与安全导出

点击顶栏 **「UCS 整理」** 或按 `Ctrl+U` 打开独立整理中心：
- 内置官方 **UCS v8.2.1 五语种标准分类表（753 条官方 CatID + 同义词）**，完整覆盖英/简/繁/日/韩，并支持导入自定义 CSV/JSON 规范表。
- 支持自然语言批量整理或从列表 / AI 检索结果一键送入；支持 AI 与本地双引擎归类、逐条试听、自定义 CatID / 创建者 / 项目代号，**安全复制重命名导出**到目标目录（可选按分类建子文件夹）并附带 CSV 交接清单，原文件零改动。

---

## 6. 界面美学、五语种实时切换与应用内热更新

- **9 套声学与苹果风视觉主题**：涵盖黑曜石声学、极光合成器、暖木控台、现代极简、赛博音频、明亮棚室、**macOS 浅色**（Finder 磨砂通透与 `#007AFF` 蓝）及 **macOS 深色**（Logic 炭黑磨砂与 `#0A84FF`），搭配 7 组强调色、5 种背景材质、16 款品牌图标、窗口内视口钳制弹出菜单与自定义下拉框（绝不冲出窗口边界），支持 JSON 配置一键导入导出（自动剔除密钥与路径）。
- **五语种实时无重启切换**：新装默认 **English (`en-US`)**，可在 `设置 → 常规 → 界面语言` 一键无重启切换 **`English` / `简体中文` / `繁體中文` / `日本語` / `한국어`**；用户素材文件名、路径、检索词、自定义分类与备注 100% 原样隔离。
- **应用内一键增量热更新（GitHub Releases）**：在 `设置 → 关于与开源` 一键检测新版，仅拉取约 `2.7 MB` 的 `AppPatch.zip` 补丁包并强制 SHA-256 校验，2 秒内原子替换重启，无需重新下载近 200 MB 运行时，也绝不动用户 `data\` 数据。

---

## 安装与快速上手

### Windows 64 位便携版（推荐）
1. 前往 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下载 `SoundBin-3.7.0-Windows-x64.zip`。
2. **解压到纯英文（ASCII）路径**，如 `D:\SoundBin`（路径含中文可能导致 Electron 启动报错 `0xc0000005`）。
3. 双击 `SoundBin.exe` 即可运行——已内嵌 Electron 44.9.1 与嵌入式 Python 3.12 + `pedalboard 0.9.26`，无需安装任何系统依赖。
4. 已在 v3.3.0+ 旧版用户可直接在 `设置 → 关于与开源` 一键热更新（仅 ~2.7 MB）。

### macOS 版（Apple Silicon `arm64` & Intel `x64`）
通过 GitHub Actions 云端自动构建并执行开源 Ad-hoc 签名：

- **方式一：Homebrew Cask 一行安装（自动解除隔离）**：
  ```bash
  brew install --cask ./packaging/homebrew/soundbin.rb
  ```
- **方式二：下载 DMG / ZIP 手动安装**：
  1. 从 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下载 `SoundBin-3.7.0-macOS-arm64.dmg`（M1/M2/M3/M4）或 `SoundBin-3.7.0-macOS-x64.dmg`（Intel）。
  2. 将 `SoundBin.app` 拖入「应用程序（`/Applications`）」。
  3. 首次启动前在终端执行一次解除隔离标记命令：
     ```bash
     xattr -cr /Applications/SoundBin.app
     ```
  4. 双击 `SoundBin.app` 即可使用。

### 系统要求
- **系统**：64 位 Windows 10 / 11，或 macOS 12+（Apple Silicon / Intel）。
- **内存**：建议 8 GB 及以上（4 GB / 4 核低配机自动启用**低配防卡顿保护**；15 万–25 万+ / 多 TB 大库自动启用 SQLite 虚拟分页）。
- **本机 AI CLI（可选）**：已安装 `codebuddy`、`claude`、`codex`、`gemini` 或 `ollama` 即可自动识别直连。
- **本地 SoundBox 生成（可选）**：运行 Mirli 推荐 6 GB 以上显存 NVIDIA GPU。

### 五分钟上手
1. **极速导入 / 插盘即用**：把音效文件夹拖进窗口，或插入带有 `.soundbin\catalog.sbcat` 的移动硬盘一键恢复整盘资料库。
2. **多模态精准寻声**：`Ctrl+F` 秒搜、`Ctrl+Shift+F` 36 维 FFT 频谱找相似，或 `Ctrl+K` 用本机 Agent CLI / 云端 API / 纯本地离线做语义与看图检索。
3. **非破坏性实时塑形**：打开 `防爆` / `去静音`，按 `F`/`G` 拉出可弯折淡入淡出，调 **12 节点 Pro-Q 3 EQ** / **原厂 VST3 边听边改** / **4 面板 XY 联控** / `变调`，随时 `Ctrl+Z` 撤回。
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
| `Ctrl+Shift+E` | 内置效果器 / 原厂 VST3 机架 | `Ctrl+Shift+B` | 旁通 / 启用效果器 |
| `T` / `R` | 波形放大 ×2 / 缩小 ÷2 | `I` / `O` / `Ctrl+E` | 修剪起终点 / 导出选区 WAV |
| `F` / `G` | 淡入到播放指针 / 从指针淡出 | `Shift+F` / `Shift+G` | 清除淡入 / 清除淡出 |
| `L` / `M` / `S` | 循环 / 静音 / 单声道 | `Tab` | 多轨对比轮切 Solo |
| `B` | 加入声音收集篮 | `Delete` / `Backspace` | 移除所选（可 `Ctrl+Z` 撤回） |
| `F9`（全局） | 跨窗口一键直贴当前前台 DAW（Pro Tools / REAPER / Wwise；备用 `Alt+Shift+V`） | `Ctrl+Shift+D` / `C` | 窗口内一键异步直导 / 烘焙至剪贴板 |
| `Ctrl+Alt+Enter` | 三端一键异步投递面板（含 Pro Tools 一键撤回与并行/顺次切换） | `P` / `Shift+P` | 设置 / 清除 Sync Point 撞击同步点 |
| `1–5` / `0` | 快速打星 / 清除评分（含虚拟子片段） | `Ctrl+J` | 悬浮 AI 副驾驶助手开关 |
| `Ctrl+Alt+C` | 四边吸附拉帘窗开关 | `Esc` | 逐层关闭弹窗 / 模态窗 / 多选 → 停止 |

> macOS 上 `Ctrl` 自动对应 `Cmd`。

---

## 支持的格式与元数据

| 格式 | 波形解析 | 试听与处理 |
| --- | --- | --- |
| WAV / BWF / RF64 / W64（8/16/24/32-bit PCM、32/64-bit Float、A-law、μ-law） | 原生零依赖手写解析 | 实时试听、修剪、淡入淡出、变调、EQ/FX/VST3、无损单轨拆分 |
| AIFF / AIFC（含 80-bit extended 采样率） | 原生手写解析 | 首次点击自动转临时 WAV 试听与完整处理 |
| MP3 / FLAC / OGG / Opus / M4A / AAC | 浏览器 Web Audio 解码 | 试听、频谱相似、非 PCM 裁剪、淡入淡出/变调/效果链烘焙 |
| Quad / 5.1 / 7.1 多声道 WAV | 按 `dwChannelMask` 分泳道绘制 | 单声道居中独听 + 无损单轨拖拽/批量导出 |

默认严格只读解析 WAV `cue ` / `LIST adtl`、BWF `bext`、iXML（`<UCS>` / `<SYNC_POINT_LIST>`）、LIST-INFO、ID3、Vorbis/FLAC、MP4 标签与内嵌/同目录封面；支持经用户显式确认后的工业级 BWF `bext` + `iXML` 无损写回（强制保留 `.wav.bak` 备份）。

---

## 数据存储、跨版本继承与隐私

- **便携数据目录（`data\`）**：包含 `library.db`（SQLite WAL + FTS5 + 36 维频谱特征 + `art_index` 封面索引）、`library.json`、加密 `agent.json` / `gen-profiles.json`、`perf-prefs.json`、`import-session.json`、`generated\` 与可随时清理的 `cache\`。
- **移动硬盘便携记录（`.soundbin\catalog.sbcat`）**：可选在各盘符根目录自动保存相对路径分类与元数据，换电脑插盘一键恢复。
- **跨版本自动继承 & 加密密钥保险库（`src/vault.js`）**：升级新版自动从 `%APPDATA%\SoundBin\shared\`（macOS：`~/Library/Application Support/SoundBin/shared/`）继承主题、语言与经 **Windows DPAPI / macOS Keychain + AES-256-GCM** 加密保护的 AI 配置。
- **隐私可控**：离线语义、36 维 FFT 相似、本地 Ollama / SoundBox 与音频内容查重零数据上传。

---

## 从源码运行与项目结构

零第三方 npm 依赖，只需准备 Windows x64 Electron 运行时（Node 22+ 含内置 `node:sqlite`）放入 `runtime\`（可选将嵌入式 Python 3.12 + `pedalboard` 放入 `pyrt\`）：

```powershell
# 开发运行（独立临时数据目录，不污染正式库）
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
runtime\electron.exe . --user-data-dir=$env:TEMP\soundbin-dev

# 打包 Windows 便携版（输出 dist\SoundBin\SoundBin.exe）
powershell -ExecutionPolicy Bypass -File .\build_dist.ps1
```

```text
SoundBin/
  src/
    main.js                     主进程、IPC、RAM 峰值 LRU、AI 预热、VST3 实时宿主、内容查重与硬盘便携记录
    preload.js                  contextBridge 安全白名单
    db.js                       SQLite WAL + FTS5（中文 Bigram）+ 虚拟拆条 subclips + 36 维频谱 + 封面索引
    daw-bridge.js               零依赖 Wwise WAAPI WebSocket、REAPER 真贴轨与 Pro Tools 25.6 PTSL gRPC 桥接
    codebuddy.js                本机 CodeBuddy / WorkBuddy CLI HTTP 桥接（模型列表与积分遥测）
    local-agents.js             本机 Agent CLI 统一自动发现与免密钥适配层（CodeBuddy/Claude/Codex/Gemini/Ollama）
    updater.js                  应用内增量热更新引擎（GitHub Releases + SHA-256 强制校验）
    vault.js                    系统 DPAPI / Keychain + AES-256-GCM 加密密钥保险库
    ucs.js                      UCS v8.2.1 五语种分类表解析与自定义表支持
    peaks-worker.js             后台波形峰值、响度与 36 维 FFT 频谱分析 Worker
    soundbox.js / records.js    本地 Mirli/SoundBox 桥接与派生血缘台账
    audio/audio.js              原生 WAV/BWF/AIFF 解析、音频载荷指纹、无损声道提取、封面与 FFT
    vst/vst_render.py           隔离 VST3/AU 实时监听与离线渲染宿主（Python + pedalboard）
    locales/                    五语种词典、动态模式规则与统一主进程错误码表
    assets/                     UCS v8.2.1 五语种表（753 CatID）、16 款品牌图标与 app.ico
    renderer/
      index.html / curtain-bar.html   主工作台、居中大模态窗与四边吸附拉帘悬浮小窗
      style.css / studio-theme.css    9 套主题、5 种质感、视口钳制弹窗与窄宽贴边响应式布局
      app.js                          虚拟列表、波形、淡入淡出、变调、AI/CLI 控台、历史与多选拖出
      fx.js / fx-studio-ui.js         12 节点 Pro-Q 3 EQ、11 模块 DSP 链与分标签原厂 VST3 机架
      xy-config.js / xy-rack.js       1–4 面板对称 XY Control 同屏联控
      ai.js / offline-search.js       流式 AI 检索、多模型协作、看图接力与纯本地离线语义
      brand-icons.js                  主流 AI 模型与 CLI 引擎官方品牌 SVG 图标
      v36-tools.js                    纯音频内容查重弹窗与移动硬盘便携记录管理
      phase3-studio.js                虚拟拆条 Subclips、彩色频谱热力图、Sync Point、三端一键投递与 BWF/iXML 写回 UI
      audio-output.js                 外接声卡 / 虚拟声卡音频输出热切换（setSinkId）
      sampler.js / synth.js           13 键采样器与离线底噪合成
      i18n.js                         零依赖五语种实时翻译引擎
      spectral-studio.js              36 维 FFT 频谱相似与双源融合
      ucs-engine.js / ucs-hub.js      UCS v8.2.1 归类与安全复制重命名整理中心
      ab-compare.js / ab-render.js    6 轨 A–F 对比器与六色实时频谱视图
      import-manager.js               背压流式导入、常驻悬浮球、快捷工具箱与断点续传
      workflow-studio.js / studio-enhancements.js  收集篮、智能集合、组合筛选、评分与智能重定位
      ui-studio.js                    主题图标、三态窗口、实时频谱仪与 OUT 电平表
  docs/                         多语言文档（zh-CN / zh-TW / ja-JP / ko-KR）
  packaging/homebrew/           Homebrew Cask 安装描述（soundbin.rb）
  scripts/build_mac.sh          macOS arm64 / x64 打包与 DMG 构建脚本
  build_dist.ps1 / set_exe_icon.ps1
```

---

## 常见问题

- **Windows 双击无反应或启动闪退（`0xc0000005`）**：解压路径含中文或非 ASCII 字符，移至 `D:\SoundBin` 等纯英文路径即可。
- **没有云端 API Key 也能用 AI 检索吗？**：可以。只要本机已安装并登录 CodeBuddy / WorkBuddy、Claude Code、Codex、Gemini CLI 或 Ollama，在 `设置 → AI 与插件` 选 **本机 Agent CLI** 即可免密钥直连；也可直接在 AI 面板切为 **纯本地离线** 模式。
- **为什么鼠标滑过列表不会自动试听？**：v3.6.1 起「悬停试听」默认关闭，避免浏览时误触发；如需开启请到 `设置 → 常规 → 试听` 打开开关即可。
- **多选拖入 DAW 只拖了一条**：请按住**任意一条已高亮选中的行**直接拖拽，或拖动底部 `⠿ 拖入 DAW` 胶囊，顺序严格按列表排列。
- **把音效移动硬盘插到另一台电脑需要重扫吗？**：在 `设置 → 数据与存储` 保持开启 `.soundbin\catalog.sbcat` 便携记录，新电脑插盘后软件会自动识别并提示一键载入，免去重扫。
- **VST3 扫描或挂载说明**：仅支持 64 位 VST3/AU 音频**效果器**（纯虚拟乐器如 Kontakt 会自动过滤），Waves WaveShell 首次扫描稍慢，后续自动走缓存。

---

## License 与第三方声明

本项目基于 **GNU General Public License v3.0（[LICENSE](../LICENSE)）** 开源发布，第三方许可与致谢见 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
