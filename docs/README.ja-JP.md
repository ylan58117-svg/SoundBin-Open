# SoundBin

<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.zh-TW.md">繁體中文</a> |
  <b>日本語</b> |
  <a href="README.ko-KR.md">한국어</a>
</p>

> **サウンドデザイナー向けのオープンソース効果音アセット管理・ローカル CLI / クラウド AI 検索・リアルタイム Pro-Q 3 / ネイティブ VST3 サウンドシェイピング・UCS v8.2.1 整理・DAW 直接連携ワークベンチ。**
> 複数ドライブに散らばる数 TB 規模のサウンドライブラリを高速ワークスペースに統合——**ローカル Agent CLI（API キー不要）**・クラウド API・マルチモデル分担・完全オフライン多言語辞書・36 次元 FFT スペクトル検索に対応し、非破壊で加工してそのまま DAW タイムラインへドラッグ＆ドロップできます。
> **ゼロコピー取り込み・元ファイル完全不変**でマスターライブラリを安全に保護します。

[![Version](https://img.shields.io/badge/version-3.7.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#インストール--クイックスタート)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](../LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-5-言語整理--安全書き出し)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-テーマ5-言語リアルタイム切替--アプリ内ホットアップデート)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#ソースからの実行と構成)

<p align="center">
  <img src="screenshots/01-workbench-hero.png" alt="SoundBin メインワークステーション" width="100%" />
</p>

---

## 主な強み一覧

| カテゴリ | SoundBin に標準搭載されている機能 |
| --- | --- |
| **3 エンジン AI 検索** | **API キー不要のローカル Agent CLI**（CodeBuddy / WorkBuddy、Claude Code、Codex、Gemini CLI、Ollama）+ **クラウド OpenAI 互換 API** + **完全オフライン多言語検索** + **マルチエージェント分担**（画像解析 / 語句展開 / 精選ランキングを別モデルに割当） |
| **リアルタイム加工 & プラグインホスト** | **Pro-Q 3 風 12 バンド 7 形状ダイナミック EQ**、**11 モジュール内蔵 DSP**、**ネイティブ VST3/AU リアルタイム試聴ホスト**（Windows 版に組込 Python 3.12 + `pedalboard 0.9.26` 同梱）、**1–4 パネル同時 XY コントロール**、**クリップ検出 + 耳保護リミッター** |
| **数 TB HDD 高速エンジン** | **6–8 TB / 100 万件対応 SQLite WAL + FTS5** 仮想ページング、RAM ピーク LRU + AI 検索結果の事前ウォームアップ、`<5 ms` SQLite カバーサムネイル、**純音声ペイロード重複検出**、**ポータブルドライブ記録（`.soundbin\catalog.sbcat`）で他 PC でも再スキャン不要** |
| **DAW・ゲーム音声直接連携** | **⚡ Wwise WAAPI / REAPER タイムライン配置 / Pro Tools 25.6 PTSL 3端非同期ワンクリック送出**、**仮想サブクリップ & WAV Cue/Regions**、**20Hz–ナイキストカラー・スペクトログラム（96k/192k 超高域対応）**、**段階保護 BWF `bext` + `iXML <UCS>` 安全書戻し（`.bak` 必須保持）**、6 トラック比較、5.1/7.1 無劣化ベイク、**Ed25519 署名検証付ホットアップデート** |
| **設計とプライバシー** | **npm 実行時依存ゼロ**（Electron 44 + Node 24 標準 `node:sqlite`）、100% 非破壊、OS DPAPI/Keychain 暗号化キー保管庫、GNU GPL-3.0 オープンソース |

---

## 1. AI 意味検索・ローカル Agent CLI・マルチモデル分担（`Ctrl+K`）

<p align="center">
  <img src="screenshots/02-ai-cli-multi-agent.png" alt="SoundBin ローカル Agent CLI & マルチモデル分担" width="100%" />
</p>

- **⚡ ローカル Agent CLI（キー不要・自動検出）**：マシンに導入済みの **CodeBuddy / WorkBuddy CLI**、**Claude Code CLI**、**Codex CLI**、**Gemini CLI**、**Ollama** をワンクリックで検出。CodeBuddy はローカル HTTP ブリッジ（`src/codebuddy.js`）経由で利用可能モデル一覧・倍率・**リアルタイム消費クレジット / トークン**を表示。モード切替時もクラウド API 設定やキーは消去されません。
- **✦ クラウド API（OpenAI 互換）**：DeepSeek / OpenAI / OpenRouter / Moonshot / SiliconFlow 等のマルチプロファイル管理、DPAPI/Keychain 暗号化保存、システムプロキシ自動フォールバック、**リアルタイム残高照会**に対応。
- **⚡ 完全オフライン多言語検索（API 不要）**：日中韓英の音響シソーラス・UCS v8.2.1 同義語展開・`-除外語`・`"完全一致"` により、オフラインでミリ秒検索。
- **マルチモデル分担 & インライン操作**：**画像解析（画像から効果音検索）**・**語句展開＆ディレクトリルーティング**・**ストリーミング精選**に別々のモデルを割当可能。パネル内で直接モデル・**思考強度**（`Default / Low / Medium / High / Max / Off`）・役割分担を変更でき、公式ブランド SVG アイコン付きで視認性も抜群です。
- **ストリーミング表示・波形キャッシュ事前ウォーム・検索履歴**：NDJSON で 1 件ずつリアルタイム表示（上限 `20 / 36 / 60 / 100`）、メタデータ自動補完＆上位 12 件の波形ピークを低優先で RAM LRU + `.bin` へ事前ウォーム。検索履歴カードは**入力クエリ＋時刻＋モード＋件数＋画像解析バッジ**を見やすく表示し、再起動後も SQLite 仮想ページング下で復元可能。
- **36 次元オフライン FFT 類似検索 & デュアルシードブレンド（`Ctrl+Shift+F`）**、**AI 効果音生成**（ローカル無料 [Mirli / SoundBox](https://github.com/HamSanders/soundbox) / Stability AI / ElevenLabs）。

---

## 2. Pro-Q 3 風ダイナミック EQ・ネイティブ VST3/AU ライブホスト・4 パネル XY

<p align="center">
  <img src="screenshots/03-fx-proq3-eq.png" alt="Pro-Q 3 風 12 バンド EQ" width="100%" />
</p>
<p align="center">
  <img src="screenshots/04-vst3-live-host.png" alt="ネイティブ VST3/AU ライブホスト" width="100%" />
</p>
<p align="center">
  <img src="screenshots/05-multi-xy-rack.png" alt="4 パネル同時 XY コントロール" width="100%" />
</p>

- **Pro-Q 3 風 12 バンド EQ**：最大 12 個のカラーノードと **7 形状**（`ベル / ローシェルフ / ローカット / ハイシェルフ / ハイカット / ノッチ / バンドパス`）。カーブクリックでノード追加、右クリックで形状変更・バイパス・削除。
- **11 モジュール内蔵 DSP & 11 プリセット**：EQ、コンプレッサー、M/S 幅、畳み込みリバーブ、ディレイ、サチュレーション、コーラス、リングモジュレーター、ビットクラッシャーをトラック毎に独立記憶し、~12ms で単一パス事前ベイク。
- **ネイティブ VST3 / AU リアルタイム試聴ホスト**：Windows ポータブル版は組込 **Python 3.12 + `pedalboard 0.9.26`** を標準搭載。メーカー純正 UI を開いたままスペースキーでリアルタイム試聴、ウィンドウを閉じずに曲切替＆プラグイン自動切替が可能。カテゴリ分類・Waves WaveShell サブプラグイン検索・インストゥルメント自動除外に対応。
- **対称マルチパネル XY コントロール（1–4 パネル同時操作）**：最大 4 つの XY パッドを並べて複数パラメータを同時操作。
- **クリップ検出 + 耳保護モニターリミッター**：`≥ -0.1 dBFS` のピークを赤線＆`CLIP` バッジで表示し、3 モード保護（オフ / リミッター -1 dBFS / オートレベル）で爆音から聴覚を保護。
- **オーディオ出力デバイス熱切替**、`F`/`G` 4 曲線フェード（一括適用対応）、先頭無音スキップ、`-12..+12 st` Varispeed、5.1/7.1 単チャンネルソロ＆無劣化書き出し、13 鍵サンプラー、リアルタイム対数スペアナ、一括 WAV/AIFF 変換。

---

## 3. 数 TB ライブラリ・純音声重複検出・ポータブルドライブ記録

- **6–8 TB / 100 万件 SQLite WAL + FTS5 エンジン**：仮想ページング、クラッシュ再開対応フローティング進捗オーブ、低スペック保護、`<5 ms` SQLite カバー索引、HDD 対話優先スケジューリング。
- **純音声ペイロード重複検出**：ファイル名やタグの違いを無視して純音声データ（`~56 KB` I/O）から同一音源を検出し、取り込み時バッチ確認やライブラリ全体整理が可能。
- **ポータブルドライブ記録（`.soundbin\catalog.sbcat`）**：外付けドライブの分類・リネーム・メタデータ・任意検索履歴を相対パス保存。別 PC へ接続すると自動検出し**ワンクリックで再スキャン不要復元**。

---

## 4. 6 トラック比較・3 状態ウィンドウ・DAW 連携

<p align="center">
  <img src="screenshots/06-multitrack-compare.png" alt="6 トラックリアルタイム比較" width="100%" />
</p>
<p align="center">
  <img src="screenshots/07-subclips-spectrogram.png" alt="仮想サブクリップ & 96kHz カラー・スペクトログラム" width="100%" />
</p>
<p align="center">
  <img src="screenshots/08-daw-wwise-deliver.png" alt="Wwise / REAPER / Pro Tools 3端非同期ワンクリック送出" width="100%" />
</p>

- **6 トラック同時比較（A–F）**：分割/6 色重ね波形、`Tab` ソロ切替、`-2s..+2s` オフセット、ピーク音量揃え、6 色 FFT。
- **2 状態ウィンドウ**：通常ワークベンチ / **4 辺マグネットカーテンバー（`Ctrl+Alt+C`）**（折りたたみバーに `⚡` ワンクリック DAW 送出ボタン搭載）。
- **⚡ Wwise / REAPER / Pro Tools 3 端非同期ベイク＆送出（グローバル `F9` / `Ctrl+Alt+Enter` / `Ctrl+Shift+D`）**：依存ゼロ WebSocket による **Wwise WAAPI** 直接インポート、Web Remote / 単一インスタンス ReaScript Lua ブリッジによる **REAPER タイムライン配置**、Pro Tools 25.6+ **PTSL gRPC** 直接配置（Pro Tools ネイティブトラック幅ルール準拠・ステレオ/マルチチャンネルの隣接モノトラック自動分割＆1 ステップ原子 Undo・デフォルト同時開始縦並列配置・カーソル/BWF タイムコード/カスタム Sync Point `P` 同期対応）。
- **長時間録音の仮想サブクリップ・カラー・スペクトログラム・BWF/iXML 安全書戻し**：埋込 WAV `cue ` / `LIST adtl` 解析とミリ秒自動分割（元ファイル無改変・個別星評価・連番 WAV 一括書出）、波形バーで `20 Hz – 96k/192k` スペクトログラム切替、デフォルトは DB＋`.soundbin.meta.json` のみ保存し明示確認時のみ `.wav.bak` バックアップ付きで標準 BWF `bext` + `iXML <UCS>` を無損失書戻し。
- **複数選択 DAW 直接ドラッグ & サウンドバスケット（`B`）**：Pro Tools / Reaper / Cubase / Nuendo / Ableton Live へ順序通りドラッグ。**ホバー試聴は v3.6.1 からデフォルト OFF**（`設定 → 一般` でいつでも ON 可能）。

---

## 5. UCS v8.2.1 5 言語整理 & 安全書き出し

`Ctrl+U` で起動：公式 **UCS v8.2.1 5 言語 753 CatID** 収録。AI＋ローカル分類で元ファイルを変更せず安全にコピーリネーム＆ CSV 出力。

---

## 6. テーマ・5 言語リアルタイム切替 & アプリ内ホットアップデート

- **9 種の音響 & Apple テーマ**（macOS ライト / ダーク含む）、7 アクセントカラー、16 アイコン、ウィンドウ内境界クランプ済みメニュー。
- **5 言語再起動不要切替**：`English / 简体中文 / 繁體中文 / 日本語 / 한국어`。
- **アプリ内ワンクリック増分更新**：`設定 → 情報とオープンソース` から約 `2.7 MB` の `AppPatch.zip` のみを SHA-256 検証付きで適用し約 2 秒で再起動。

---

## インストール & クイックスタート

- **Windows x64 ポータブル版**：[GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases) から `SoundBin-3.7.0-Windows-x64.zip` をダウンロードし、`D:\SoundBin` 等の ASCII パスへ展開して `SoundBin.exe` を起動（Electron 44.9.1 + 組込 Python 3.12 + `pedalboard 0.9.26` 同梱）。
- **macOS（`arm64` / `x64`）**：
  - Homebrew：`brew install --cask ./packaging/homebrew/soundbin.rb`
  - 直接インストール：`SoundBin-3.7.0-macOS-arm64.dmg` または `SoundBin-3.7.0-macOS-x64.dmg` を `/Applications` へコピー後、初回のみターミナルで `xattr -cr /Applications/SoundBin.app` を実行。

---

## ソースからの実行と構成

サードパーティ npm パッケージ不要。詳細なフォルダ構成とビルド手順は [English README](../README.md#running-from-source--project-structure) をご参照ください。

---

## ライセンス

**GNU General Public License v3.0 ([LICENSE](../LICENSE))**。サードパーティ表記は [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) をご覧ください。
