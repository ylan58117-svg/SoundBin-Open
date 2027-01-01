# SoundBin

<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <b>繁體中文</b> |
  <a href="README.ja-JP.md">日本語</a> |
  <a href="README.ko-KR.md">한국어</a>
</p>

> **專為聲音設計師打造的開源音效資產管理、本機 CLI / 雲端 AI 語意檢索、即時 Pro-Q 3 / 原廠 VST3 塑形、UCS v8.2.1 規範整理與 DAW 無縫交接工作台。**
> 將散落於多顆硬碟中的 TB 級海量音效匯入同一座高速工作台——支援**本機 Agent CLI 免金鑰直連**、雲端 API、多模型分工協作、純本機離線語意與 36 維 FFT 聽感比對；支援 **12 節點 Pro-Q 3 動態 EQ** 與**原廠 VST3/AU 邊聽邊調**；支援**外接硬碟可攜式檔案跨機免重掃**；選取後直接拖進 DAW 時間軸。
> **匯入絕不複製檔案，編輯絕不改寫原檔**——SoundBin 始終守護你的原始素材庫。

[![Version](https://img.shields.io/badge/version-3.7.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#安裝與快速上手)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](../LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-五語系智慧整理與安全匯出)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-介面美學五語系即時切換與應用內熱更新)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#從原始碼執行與專案結構)

<p align="center">
  <img src="screenshots/01-workbench-hero.png" alt="SoundBin 主工作台" width="100%" />
</p>

---

## 核心優勢一覽

| 面向 | SoundBin 開箱即用的核心能力 |
| --- | --- |
| **三引擎 AI 檢索** | **本機 Agent CLI 免金鑰直連**（CodeBuddy / WorkBuddy、Claude Code、Codex、Gemini CLI、Ollama）+ **雲端 OpenAI 相容 API** + **100% 純本機離線多語語意** + **多模型分工協作**（識圖 / 擴詞路由 / 精排獨立指派模型） |
| **即時音訊塑形與外掛宿主** | **Pro-Q 3 風格 12 節點 7 形態動態 EQ**、**11 模組內建效果鏈**、**原廠 VST3/AU 真·即時邊聽邊調宿主**（Windows 可攜版內建嵌入式 Python 3.12 + `pedalboard 0.9.26`，零設定）、**1–4 面板同步 XY Control 聯控**、**波形削波標註 + 護耳防爆監聽** |
| **多 TB 機械硬碟極速體驗** | **6–8 TB / 百萬筆 SQLite WAL + FTS5** 虛擬分頁、主程序記憶體峰值 LRU + AI 結果背景預熱、`<5 ms` SQLite 封面縮圖秒開、**純音訊內容指紋跨名查重**、**外接硬碟可攜式檔案（`.soundbin\catalog.sbcat`）插碟即用** |
| **DAW 與遊戲音訊直連** | **⚡ Wwise WAAPI / REAPER 真貼軌 / Pro Tools 25.6 PTSL 三端非同步一鍵投遞**、**長錄音虛擬拆條 Subclips & WAV Cue**、**20Hz–奈奎斯特彩色頻譜熱力圖（含 96k/192k 超聲）**、**分級安全 BWF `bext` + `iXML <UCS>` 寫回（強制留存 `.bak`）**、6 軌 A–F 對比、5.1/7.1 無損直通與 **Ed25519 驗簽 ~2.7 MB 熱更新** |
| **架構與隱私** | **零第三方 npm 執行期相依**（Electron 44 + Node 24 原生 `node:sqlite`），100% 非破壞性編輯，系統 DPAPI / Keychain 加密金鑰保險庫，GNU GPL-3.0 開源 |

---

## 1. AI 語意檢索、本機 Agent CLI 免金鑰直連與多模型協作

<p align="center">
  <img src="screenshots/02-ai-cli-multi-agent.png" alt="SoundBin AI 語意檢索與多模型協作" width="100%" />
</p>

按頂欄 **「AI 工具」** 或 `Ctrl+K` 開啟（亦可在主搜尋欄按 `Shift+Enter` 進入 AI 檢索）：

- **⚡ 本機 Agent CLI（免金鑰直連）**：一鍵自動偵測本機已安裝的 **CodeBuddy / WorkBuddy CLI**、**Claude Code CLI**、**Codex CLI**、**Gemini CLI** 與 **Ollama**。CodeBuddy 透過本機 HTTP 橋接（`src/codebuddy.js`）即時讀取可用模型、倍率並顯示**單次與累計積分 / Token 消耗**；切換至本機 CLI 時完整保留你的雲端 API 金鑰與設定檔。
- **✦ 雲端 API（OpenAI 相容）**：支援 DeepSeek、OpenAI、OpenRouter、Moonshot、SiliconFlow、Claude 閘道等，內建系統 DPAPI/Keychain 加密金鑰保險庫、系統代理自動回退，並支援 DeepSeek / OpenRouter / Moonshot / SiliconFlow **即時餘額查詢**。
- **⚡ 純本機離線多語語意（免 API、零聯網）**：內建中英日韓跨語系聲學詞典、UCS v8.2.1 同義詞擴展、`-排除詞` 與 `"精確片語"` 搜尋。
- **多模型分工協作 & 內聯直調**：可為**看圖拆解**、**擴詞選庫**、**串流精排**分別指派不同模型（含一鍵三模型預設）；面板內直接切換模型、調節**思考強度**（`預設 / 低 / 中 / 高 / 極致 / 關`）與編輯分工，搭配官方品牌 SVG 圖示。
- **串流逐筆顯示、波形自動預熱與完整檢索歷史**：NDJSON 串流逐筆輸出（上限 `20 / 36 / 60 / 100` 筆可選），自動批次補齊時長/取樣率/聲道並低優先權預熱前 12 筆波形至記憶體 LRU + `.bin` 快取；檢索歷史清楚顯示**原始搜尋詞 + 時間 + 模式 + 筆數 + 看圖徽標**，多筆絕不壓扁並支援重啟後跨分頁還原。
- **36 維離線 FFT 頻譜相似 & 雙源融合（`Ctrl+Shift+F`）**、**AI 音效生成**（本機免費 [Mirli / SoundBox](https://github.com/HamSanders/soundbox) 與雲端 Stability AI / ElevenLabs）。

---

## 2. Pro-Q 3 動態 EQ、原廠 VST3/AU 即時宿主、多面板 XY 與波形工作台

<p align="center">
  <img src="screenshots/03-fx-proq3-eq.png" alt="Pro-Q 3 12 節點動態 EQ" width="100%" />
</p>
<p align="center">
  <img src="screenshots/04-vst3-live-host.png" alt="原廠 VST3/AU 即時宿主" width="100%" />
</p>
<p align="center">
  <img src="screenshots/05-multi-xy-rack.png" alt="4 面板同步 XY Control" width="100%" />
</p>

- **Pro-Q 3 風格 12 節點動態 EQ**：支援 12 個彩色可拖曳節點與 **7 種濾波形態**（`鐘形 / 低頻擱架 / 低切 / 高頻擱架 / 高切 / 陷波 / 帶通`），點擊曲線新增節點、右鍵切換形態/旁通/刪除。
- **11 模組內建即時 DSP + 11 套預設**：動態 EQ、壓縮器、M/S 寬度、卷積殘響、回饋延遲、飽和、合唱、環形調變、Lo-Fi，逐筆獨立記憶與 ~12ms 單通道離線預烘焙。
- **原廠 VST3 / AU 即時邊聽邊調宿主**：Windows 可攜版內建嵌入式 **Python 3.12 + `pedalboard 0.9.26`**；支援多分類外掛瀏覽、Waves WaveShell 子外掛搜尋快取、自動過濾純虛擬樂器，開著原廠介面按空白鍵即可邊調邊聽、切歌免關窗。
- **對稱多面板 XY Control（1–4 面板同屏）**：一次開啟最多 4 塊獨立 XY 觸控板同時調控不同效果維度。
- **波形削波標註 + 護耳防爆監聽（`防爆`）**：峰值 `≥ -0.1 dBFS` 顯示紅線與 `CLIP` 徽標；播控欄三段開關（關閉 / 限幅 -1 dBFS / 護耳均響）線性保護聽力不破壞失真質感。
- **音訊輸出裝置熱切換（`setSinkId`）**、游標 `F`/`G` 四種可彎折曲線淡入淡出與批次套用、`去靜音`、`-12..+12 st` Varispeed 變調、Quad/5.1/7.1 單軌獨聽與無損拆軌、13 鍵取樣器、即時對數頻譜儀、非 PCM 裁剪與一鍵 WAV/AIFF 轉檔。

---

## 3. 多 TB 大庫引擎、純音訊內容查重與外接硬碟可攜式記錄

- **6–8 TB / 百萬筆 SQLite WAL + FTS5 虛擬分頁**：自動分頁、斷點續傳懸浮球、低配防卡頓保護、SQLite 封面持久索引（`<5 ms` 冷啟動縮圖秒開）與機械硬碟互動優先排程。
- **純音訊載荷內容查重**：抽樣純音訊內容（`~56 KB` I/O，`<2 ms/檔`），無視檔名、資料夾與標籤差異，於匯入時批次確認去重或於設定頁執行全庫查重清理。
- **外接硬碟可攜式記錄（`.soundbin\catalog.sbcat`）**：自動將該磁碟的分類、重新命名、中繼資料與可選檢索歷史存成相對路徑檔案，插到另一台電腦時自動偵測並**一鍵免重掃還原**。

---

## 4. 6 軌多軌對比、三態視窗與 DAW 交接

<p align="center">
  <img src="screenshots/06-multitrack-compare.png" alt="6 軌即時疊聽對比" width="100%" />
</p>
<p align="center">
  <img src="screenshots/07-subclips-spectrogram.png" alt="長錄音虛擬拆條 Subclips 與 96kHz 彩色頻譜熱力圖" width="100%" />
</p>
<p align="center">
  <img src="screenshots/08-daw-wwise-deliver.png" alt="Wwise / REAPER / Pro Tools 三端非同步一鍵投遞" width="100%" />
</p>

- **6 軌即時疊聽對比（A–F）**：分軌/六色疊畫波形、`Tab` 輪切獨聽、`-2s..+2s` 偏移、一鍵峰值響度拉平與六色即時 FFT。
- **雙態視窗**：標準三欄工作台 / **四邊磁吸拉簾小窗（`Ctrl+Alt+C`）**（收起浮條內建 `⚡` 一鍵直貼 DAW 按鈕）。
- **⚡ Wwise / REAPER / Pro Tools 三端非同步一鍵投遞（全域 `F9` / `Ctrl+Alt+Enter` / `Ctrl+Shift+D`）**：零相依 WebSocket 直連 **Wwise WAAPI** 匯入 Sound SFX、Web Remote / 單實例 Lua 橋接 **REAPER 真貼軌**、原生 HTTP/2 Protobuf 直連 **Pro Tools 25.6+ PTSL**（遵循 Pro Tools 原生軌道聲道規範、立體聲/多聲道自動拆入相鄰單聲道軌且單步原子撤回、預設多選同起點縱向並行鋪軌，並支援游標/BWF Timecode/自訂 Sync Point `P` 對齊）。
- **長錄音虛擬拆條（Subclips）、彩色頻譜熱力圖與 BWF/iXML 安全寫回**：解析內嵌 WAV `cue ` / `LIST adtl` 並支援毫秒級自動拆條（0 位元組改動原檔，獨立打星與批次編號匯出）；波形台一鍵切換 `20 Hz – 96k/192k` 彩色頻譜熱力圖；分級保護 BWF `bext` + `iXML <UCS>` 寫回預設僅寫 `.soundbin.meta.json`，二次確認寫回原 WAV 時強制保留 `.wav.bak` 備份。
- **多選直拖進 DAW & 聲音收集籃（`B`）**：支援 Pro Tools / Reaper / Cubase / Nuendo / Ableton Live 等，逐筆雜湊隔離烘焙 24-bit WAV。**懸停試聽自 v3.6.1 起預設關閉**，可在 `設定 → 常規` 隨時開啟。

---

## 5. UCS v8.2.1 五語系智慧整理與安全匯出

按 `Ctrl+U` 開啟：內建官方 **UCS v8.2.1 五語系 753 筆 CatID 與同義詞表**，支援 AI + 本機批次歸類與安全複製重新命名匯出（附 CSV 清單，原檔零改動）。

---

## 6. 介面美學、五語系即時切換與應用內熱更新

- **9 套聲學與蘋果風主題**（含 macOS 淺色 / 深色）、7 組強調色、16 款圖示、視口邊界鉗制彈窗與自訂下拉選單。
- **五語系免重啟即時切換**：`English / 简体中文 / 繁體中文 / 日本語 / 한국어`，使用者檔名、路徑、檢索詞與備註 100% 原樣隔離。
- **應用內一鍵熱更新**：於 `設定 → 關於與開源` 僅下載 `~2.7 MB` 的 `AppPatch.zip` 並強制 SHA-256 驗證，2 秒內原地重啟升級。

---

## 安裝與快速上手

- **Windows x64 可攜版**：自 [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) 下載 `SoundBin-3.7.0-Windows-x64.zip`，解壓至純英文路徑（如 `D:\SoundBin`）後執行 `SoundBin.exe`（已內建 Electron 44.9.1 與嵌入式 Python 3.12 + `pedalboard 0.9.26`）。
- **macOS（`arm64` / `x64`）**：
  - Homebrew：`brew install --cask ./packaging/homebrew/soundbin.rb`
  - 或下載 `SoundBin-3.7.0-macOS-arm64.dmg` / `SoundBin-3.7.0-macOS-x64.dmg`，拖入 `/Applications` 後執行 `xattr -cr /Applications/SoundBin.app` 即可啟動。

---

## 從原始碼執行與專案結構

零第三方 npm 相依；完整原始碼結構與開發指令請見 [English README](../README.md#running-from-source--project-structure) 或 [简体中文文档](README.zh-CN.md#从源码运行与项目结构)。

---

## License 與第三方聲明

本專案採用 **GNU General Public License v3.0（[LICENSE](../LICENSE)）** 授權，第三方授權與致謝見 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)。
