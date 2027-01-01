# SoundBin

<p align="center">
  <b>English</b> |
  <a href="docs/README.zh-CN.md">简体中文</a> |
  <a href="docs/README.zh-TW.md">繁體中文</a> |
  <a href="docs/README.ja-JP.md">日本語</a> |
  <a href="docs/README.ko-KR.md">한국어</a>
</p>

> **An open-source, zero-dependency SFX asset manager, local-CLI & cloud AI search studio, real-time Pro-Q 3 / VST3 sound-shaping workbench, UCS v8.2.1 organizer, and DAW handoff workstation built for sound designers.**
> Bring multi-terabyte audio libraries from any drive into one fast workspace—search via local Agent CLIs (keyless), cloud APIs, offline multilingual dictionaries, or 36-dim FFT spectrum; audition & shape non-destructively with live VST3 plugins and 12-band EQ; carry your catalog across machines on external drives; and drag straight onto your DAW timeline.
> **Zero-copy import. Zero modification to original files.** SoundBin always protects your master library.

[![Version](https://img.shields.io/badge/version-3.7.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#installation--quick-start)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-organizer--safe-export)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-pro-studio-themes-5-language-i18n--in-app-hot-updates)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#running-from-source--project-structure)

<p align="center">
  <img src="docs/screenshots/01-workbench-hero.png" alt="SoundBin Studio Workstation — Library, Waveform Trim & Bendable Fades" width="100%" />
</p>

---

## Why SoundBin? (At a Glance)

| Area | What SoundBin Gives You Out of the Box |
| --- | --- |
| **AI Search (3 Engines)** | **Keyless Local Agent CLIs** (CodeBuddy / WorkBuddy, Claude Code, Codex, Gemini CLI, Ollama) + **BYO Cloud APIs** + **100% Offline Multilingual Search** + **Multi-Agent Role Collaboration** (separate models for Vision, Expansion, Ranking) |
| **Real-Time Sound Shaping** | **Pro-Q 3 Style 12-Band 7-Shape EQ**, **11-Module Built-in DSP**, **Live-Audition Native VST3/AU Host** (embedded Python 3.12 + `pedalboard 0.9.26` bundled on Windows), **1–4 Simultaneous XY Control Panels**, **Full-Nyquist Color Spectrogram (20 Hz–96k/192k)**, **1-Click Reverse**, **Clip Detector + Ear-Safe Limiter** |
| **Multi-TB HDD & Long Recordings** | **6–8 TB / Million-Row SQLite WAL + FTS5** (CJK Bigram instant search), **Virtual Subclips & WAV Cue/Regions** (zero-copy transient/silence slicing with independent ratings & numbered batch WAV export), `<5 ms` SQLite cover-art thumbnails, **Pure Audio Content Deduplication**, and **Portable Drive Catalog (`.soundbin\catalog.sbcat`)** |
| **DAW & Game Audio Handoff** | **⚡ Unified 3-End Async Delivery** (**Wwise WAAPI** zero-dep WebSocket, **REAPER Timeline Spot**, **Pro Tools 25.6+ PTSL gRPC**), **Custom Sync Point (`P`)**, **Tiered BWF `bext` + `iXML <UCS>` Safe Writeback** (mandatory `.bak`), **6-Track A–F Compare**, **4-Edge Curtain Bar**, multi-channel 5.1/7.1 lossless pass-through & split, and **Ed25519-Verified ~2.7 MB In-App Hot Updates** |
| **Architecture & Privacy** | **Zero npm runtime dependencies** (Electron 44 + Node 24 native `node:sqlite`), 100% non-destructive, OS DPAPI/Keychain encrypted key vault, and GNU GPL-3.0 open source |

---

## Table of Contents

- [1. AI Semantic Search, Local Agent CLI & Multi-Agent Collaboration](#1-ai-semantic-search-local-agent-cli--multi-agent-collaboration)
- [2. Pro-Q 3 Dynamic EQ, Live VST3/AU Host, 4-Panel XY & Waveform Workbench](#2-pro-q-3-dynamic-eq-live-vst3au-host-4-panel-xy--waveform-workbench)
- [3. Multi-TB Library Engine, Content Deduplication & Portable Drive Catalog](#3-multi-tb-library-engine-content-deduplication--portable-drive-catalog)
- [4. 6-Track Multi-Compare, Curtain Bar & DAW Handoff](#4-6-track-multi-compare-curtain-bar--daw-handoff)
- [5. UCS v8.2.1 Organizer & Safe Export](#5-ucs-v821-organizer--safe-export)
- [6. Pro Studio Themes, 5-Language i18n & In-App Hot Updates](#6-pro-studio-themes-5-language-i18n--in-app-hot-updates)
- [Installation & Quick Start](#installation--quick-start)
- [Keyboard Shortcuts & 50-Step Global Undo](#keyboard-shortcuts--50-step-global-undo)
- [Supported Formats & Metadata](#supported-formats--metadata)
- [Data Storage, Inheritance & Privacy](#data-storage-inheritance--privacy)
- [Running from Source & Project Structure](#running-from-source--project-structure)
- [FAQ](#faq)
- [License & Third-Party Notices](#license--third-party-notices)

---

## 1. AI Semantic Search, Local Agent CLI & Multi-Agent Collaboration

Open via top-bar **AI Tools** or `Ctrl+K` (or press `Shift+Enter` directly in the main search bar):

### Three Cleanly Separated Search Engines
Switch freely between **Local Agent CLI**, **Cloud API**, and **Offline Semantic**—switching modes **never erases** your saved cloud keys or profiles.

- **⚡ Local Agent CLI (Keyless Direct Connect)**:
  - **One-Click Auto-Discovery**: Automatically scans your machine for installed CLIs—**CodeBuddy / WorkBuddy CLI**, **Claude Code CLI**, **Codex CLI**, **Gemini CLI**, and **Ollama**—and lets you pick built-in or custom models directly without configuring any cloud API key.
  - **Deep CodeBuddy / WorkBuddy Bridge**: Connects via local HTTP bridge (`src/codebuddy.js`), reads live available models, credit multipliers, and displays **per-search & session credit / token telemetry** right below the model bar.
- **✦ Cloud API (BYO OpenAI-Compatible)**:
  - Connects to **DeepSeek, OpenAI, OpenRouter, Moonshot, SiliconFlow, Claude gateways**, or any custom OpenAI-compatible endpoint with multi-profile switching, OS DPAPI/Keychain encrypted key vault, and automatic OS proxy fallback (`net.fetch`).
  - **Live Balance & Usage Telemetry**: One-click real-time API balance readout for DeepSeek, OpenRouter, Moonshot, and SiliconFlow, plus per-search & cumulative token tracking.
- **⚡ 100% Offline Multilingual Search (Zero API / Zero Network)**:
  - Built-in CN/EN/JA/KO acoustic dictionary + UCS v8.2.1 synonym expansion + `-exclude` negation + `"exact phrase"` search finds English SFX libraries from Chinese/Japanese/Korean queries in milliseconds.

### Multi-Agent Collaboration, Inline Controls & Instant Waveforms

<p align="center">
  <img src="docs/screenshots/02-ai-cli-multi-agent.png" alt="SoundBin AI Semantic Search — Local CodeBuddy CLI, Brand Icons & Multi-Agent Role Collaboration" width="100%" />
</p>
- **Multi-Agent Role Splitting**: Assign different models independently to **Vision (Image-to-SFX)**, **Query Expansion & Folder Routing**, and **Final Streaming Ranking** (includes a 1-click 3-model preset). In Vision workflows, the vision model extracts scene + target sound tags and relays structured briefs downstream so text-only rankers never misreport missing images.
- **Inline Controls & Brand Icons**: Switch models, adjust **Reasoning Effort** (`Default / Low / Medium / High / Max / Off`), and edit multi-agent roles right inside the AI Search modal—complete with crisp official brand SVG icons (`DeepSeek`, `Hunyuan`, `GLM`, `MiniMax`, `Kimi`, `Claude`, `OpenAI`, `Gemini`, `Qwen`, `Ollama`).
- **Live Streaming Picks & Bilingual Directory Routing**: Results stream into the list one-by-one via NDJSON (configurable limit: `20 / 36 / 60 / 100`), prioritizing both Chinese and English subdirectories across massive libraries—plus optional targeted library sampling and full-library **Deep Scan**.
- **Instant Waveform Pre-Warm & Full Search History**:
  - Newly returned AI results automatically batch-probe duration / sample rate / channels and silently pre-warm peak caches into RAM LRU + `.bin` disk cache (yielding immediately to any user click) so auditioning search hits opens waveforms almost instantaneously.
  - Automatic **Search History** & manual **Saved Searches** display each original query prominently alongside timestamp, engine mode, match count, and `Vision` badge—and restore seamlessly even after restarting in multi-TB SQLite mode.
- **36-Dim Offline FFT Spectral Match & Dual-Seed Blend (`Ctrl+Shift+F`)**: Silently extracts 36-dim acoustic features into SQLite for millisecond offline cosine similarity, plus a **Dual-Seed Blend** slider to morph between two reference sounds and **zero-typing "✦ AI Find Similar / Variants"**.

### AI SFX Generation (`AI Tools → Generate`)
- **Local · SoundBox (Free & Offline)**: Bridges to local [Mirli / SoundBox](https://github.com/HamSanders/soundbox) (`127.0.0.1:17494`) with automatic GPU/model detection and seamless SQLite ingest.
- **Cloud · API**: Supports **Stability AI**, **ElevenLabs** (with live credit/balance display), and custom OpenAI-compatible APIs, automatically translating non-English prompts into studio SFX English.

---

## 2. Pro-Q 3 Dynamic EQ, Live VST3/AU Host, 4-Panel XY & Waveform Workbench

### Unified Studio FX Rack (`Ctrl+Shift+E`)

<p align="center">
  <img src="docs/screenshots/03-fx-proq3-eq.png" alt="SoundBin Audio FX Rack — Pro-Q 3 Style 12-Band Dynamic Parametric EQ & Compressor" width="100%" />
</p>

- **Pro-Q 3 Style 12-Band Dynamic Parametric EQ**:
  - Up to **12 draggable color-coded nodes** with real-time RBJ biquad curve and per-band highlight fill.
  - **7 Filter Shapes**: `Bell`, `Low Shelf`, `Low Cut`, `High Shelf`, `High Cut`, `Notch`, and `Bandpass`.
  - Click on the frequency curve to add a node; drag horizontally/vertically for freq/gain; scroll or drag Q; right-click any node to change shape, bypass, or remove.
- **11-Module Built-in Real-Time DSP Chain + 11 Studio Presets**: Dynamic EQ, Compressor (live transfer graph + GR meter), M/S Stereo Width, Convolution Reverb, Feedback Delay, Soft-Clip Saturation, Chorus/Mod, Sci-Fi RingMod, and Bitcrusher/Lo-Fi (lazy zero-idle oscillators). Per-item memory, unified `Edited` badge across all lists, single-pass ~12 ms offline pre-bake, and one-click `Reset All Edits`.
- **Live-Audition Native VST3 / AU Host**:
  - **Zero-Setup Embedded Engine**: Official Windows portable releases bundle **embedded Python 3.12 + `pedalboard 0.9.26`**—no separate Python install required.
  - **Real-Time Live Monitoring**: Open any scanned 64-bit VST3/AU effect's **native manufacturer GUI**, tweak parameters while pressing `Space` to hear changes live, switch audio tracks without closing the plugin window, and switch plugins automatically without extra clicks.
  - **Categorized Plugin Browser**: Organizes plugins into `All / EQ / Dynamics / Reverb & Delay / Saturation / Modulation / Spatial / Utility / Favorites`, supports **Waves WaveShell** sub-plugin caching & search, and filters out non-effect instruments (e.g., Kontakt) cleanly.

<p align="center">
  <img src="docs/screenshots/04-vst3-live-host.png" alt="SoundBin Native VST3/AU Live-Audition Plugin Host & Categorized Browser" width="100%" />
</p>

- **Symmetric Multi-Panel XY Control Rack (1–4 Simultaneous Panels)**: Launch up to **4 independent XY pads side by side** simultaneously (controlling Filter, Reverb, Delay, Texture, Pan/Gain, Compressor, Distance, Mod, Lo-Fi, RingMod, and EQ at once) with custom dark preset pickers and 4-corner live readouts.

<p align="center">
  <img src="docs/screenshots/05-multi-xy-rack.png" alt="SoundBin Symmetric 4-Panel Simultaneous XY Control Rack" width="100%" />
</p>

### Waveform Audition, Subclips, Spectrogram & Multi-Channel Processing

<p align="center">
  <img src="docs/screenshots/07-subclips-spectrogram.png" alt="SoundBin v3.7 — Virtual Subclips, WAV Cue Markers, Sync Point & 96kHz Full-Nyquist Color Spectrogram" width="100%" />
</p>

- **Full-Nyquist Color Spectrogram View (`20 Hz → Nyquist`)**: Toggle `Off / Overlay / Pure` right on the waveform bar with 60 fps offscreen Magma rendering, hybrid log-ultrasonic axis (`50 Hz` AC hum through `40 kHz / 80 kHz` 96k/192k ultrasonic bands), and live cursor `Hz + dBFS` probe.
- **Virtual Subclips & Embedded WAV Cue / Regions**: Parses WAV `cue ` + `LIST adtl` (`labl`/`note`/`ltxt`) into clickable waveform flags/regions, and slices long multi-event recordings in milliseconds (`-42 dBFS / 180 ms / 80 ms / 8 ms pre-roll / 60 ms tail`) with **0 bytes changed on original files**. Expand `▸ N clips` right in the main list for independent audition, star ratings (`1–5`), `↑/↓` stepping, single-clip DAW drag / Wwise delivery, and batch numbered WAV export (`_01.wav ~ _NN.wav`).
- **1-Click Reverse, Unified WYSIWYG Offline Bake & 180 ms Drag Pre-Bake**: Matches real-time audition order 1:1 (`Trim → Dry Fade → Reverse → Varispeed → Multichannel DSP → Live VST3 Snapshot`), preserves full `5.0 / 5.1 / 7.1 / Ambisonics` channels without stereo downmixing, supports MP3/FLAC/OGG into VST3, and offers optional target SR/bit-depth & clean filename templates.
- **Waveform Clip Detection & Ear-Safe Monitor Limiter (`Safe Limiter`)**:
  - Automatically flags audio peaking at `≥ -0.1 dBFS` with red clip markers and a `CLIP` badge on the waveform bar.
  - 3-mode output protection toggle on the transport bar (**Off / Limiter -1 dBFS / Auto-Level Ear-Safe**): linearly attenuates dangerously loud SFX on audition without coloring or crushing intentional distortion.
- **Hot-Swappable Audio Output Device Selector**: Switch between external audio interfaces, studio monitors, headphones, or virtual audio cables live via native `setSinkId()` (unified across Main Player, Multi-Compare, and Sampler) with automatic USB hot-plug fallback.
- **Playhead `F / G` Fades, 4 Independent Bendable Curves & Batch Apply**:
  - Press **`F`** to fade-in to playhead, **`G`** to fade-out from playhead (`Shift+F` / `Shift+G` clear). Drag the midpoint dot vertically for 1:1 curvature bending across **Convex (Equal-Power)**, **Linear**, **Concave**, and **S-Curve** presets.
  - Adaptive proportional presets (`De-click 15 ms / 5% / 15% / 30%`) can be batch-applied across all selected clips (single-step `Ctrl+Z` undo) and dragged straight to your DAW together.
- **Skip Leading Silence (`Skip Sil`) & Tape Varispeed (`Pitch`)**: Sub-millisecond transient jump with 6 ms pre-roll protection; real-time `-12 st .. +12 st` (`0.50× .. 2.00×`) tape pitch/speed slider baked cleanly into 24-bit WAV on DAW drag.
- **Quad / 5.1 / 7.1 Multi-Channel Solo & Lossless Split**: Renders per-channel lanes via `dwChannelMask` (`L/R/C/LFE/Ls/Rs/Lb/Rb`). Click any channel pill to solo centered mono, drag any pill straight into your DAW as a lossless mono WAV, or batch-export all split stems.
- **13-Key Sampler**, **Live 20 Hz – 20 kHz Log Spectrum**, **Peak-Hold OUT Meter**, **Non-PCM Trim Fallback (MP3/FLAC/OGG/M4A)**, and **1-Click WAV (16/24/32F) & AIFF Format / Sample-Rate Conversion**.

---

## 3. Multi-TB Library Engine, Content Deduplication & Portable Drive Catalog

- **6–8 TB / Million-Row SQLite WAL + FTS5 Engine**: Chunked streaming load, automatic virtual paging (`≥ 50k` items), 128 MB cache / 512 MB mmap, two-phase ultra-fast import, live folder incremental sync & optional watch, and clean category clear / single-delete with zero orphan categories.
- **Mechanical HDD Priority & Instant-Wake Caching**:
  - Interactive clicks and scrolling immediately preempt background spectral/backfill jobs; viewport metadata probes skip redundant seeks (`4×` faster).
  - **RAM Peak LRU + 256-Bucket `.bin` Disk Cache** + adaptive stride for huge 96 kHz surround WAVs.
  - **SQLite Persistent Cover-Art Index (`art_index`) + 96×96 Thumbnails**: Cold-start list thumbnails appear in `<5 ms`.
- **Pure Audio Content Deduplication**:
  - Samples pure audio payload (`~56 KB` I/O, `<2 ms/file`)—completely ignoring filenames, folder names, and BWF/ID3 metadata headers—to catch exact duplicate sounds even across differently named SFX libraries.
  - Works both **during import** (batch confirmation dialog with keep-existing / import-all / side-by-side audition) and via **full-library dedupe cleanup** in Settings.
- **Portable Drive Catalog (`.soundbin\catalog.sbcat`) — Cross-Machine Plug-and-Play**:
  - Automatically maintains a lightweight relative-path catalog on external/portable drives storing your categories, renames, metadata, ratings/notes, and optional search history.
  - Plug that drive into another PC running SoundBin and it auto-detects `.soundbin\catalog.sbcat` for **1-click full library restoration with zero re-scanning**.
- **Sidebar Floating Orb, Quick Toolbox & Low-Spec Anti-Freeze Guard**:
  - Shows live import progress ring, scan-stage pause, and **crash/interrupted-import auto-resume**; opens a Quick Studio Toolbox when idle.
  - Automatically throttles workers on `≤ 8 GB RAM` or `≤ 4 CPU cores` (manually switchable Auto / On / Off) with bad-sector/sleeping-drive timeout breakers.
- **Compound Technical Filter Bar**, **1–5★ Ratings & Notes** (with optional `.soundbin.meta.json` sidecar sync), **Smart Prefix Relink**, and **Customizable 12 Columns & Inspector**.

---

## 4. 6-Track Multi-Compare, Curtain Bar & DAW Handoff

<p align="center">
  <img src="docs/screenshots/06-multitrack-compare.png" alt="SoundBin 6-Track Real-Time Multi-Compare (A–F) with Color-Coded Envelopes" width="100%" />
</p>

- **6-Track Real-Time Multi-Compare (A–F)**: Split-lane or 6-color overlaid waveforms, per-track `Solo` / `Mute` / Gain / `-2s..+2s` transient offset, **`Tab`** to cycle Solo, Play All Stacked, 1-click Peak Loudness Match, and 6-color live FFT overlay.
- **Dual-Mode Window Workflow**:
  - **Normal Window**: Full 3-column studio layout with centered zero-scroll modals and a **100% full-bright interactive waveform deck** pinned above all overlays.
  - **4-Edge Magnetic Curtain Bar (`Ctrl+Alt+C`)**: Stays above your DAW; collapses to a pill that snaps to the nearest **Top / Bottom / Left / Right** edge and remembers its expanded size.
- **⚡ Unified 3-End Async Delivery (`F9` Global / `Ctrl+Alt+Enter` / `Ctrl+Shift+D` / `Ctrl+Shift+C`)**: Bypasses Windows 200 ms OLE drag timeout for multi-select queues, Subclips, long files, and live VST3 snapshots with optional target SR/bit-depth unification, instant non-focus-stealing floating HUD feedback, and a 1-click `⚡` quick-deliver button on the collapsed Curtain Bar:

<p align="center">
  <img src="docs/screenshots/08-daw-wwise-deliver.png" alt="SoundBin v3.7 — Unified 3-End Async Delivery (Wwise WAAPI, REAPER Timeline Spot & Pro Tools 25.6 PTSL)" width="100%" />
</p>
  - **Wwise WAAPI (Zero-Dependency Native WebSocket)**: Connects to `ws://127.0.0.1:8080/waapi` (`wamp.2.json`), detects active project & selected container (`ak.wwise.ui.getSelectedObjects`), stages WAVs to `Originals\SFX\SoundBin\`, and creates Sound SFX objects via `ak.wwise.core.audio.import`.
  - **REAPER Timeline Spot**: Connects via REAPER Web Remote HTTP API or single-instance `-nonewinst` ReaScript Lua bridge (`AddMediaItemToTrack` + `D_SNAPOFFSET`) supporting default **parallel vertical stacking** across adjacent tracks at the same cursor start (or sequential gap chaining), single-block Undo, and custom Sync Point alignment.
  - **Pro Tools 25.6+ PTSL gRPC**: Native HTTP/2 protobuf client aligned to Pro Tools 25.6 `PTSL.dll` (`ImportAudioToClipList` + `SpotClipsByID` + `CreateNewTracks` + `Undo`) with lossless Chinese/Unicode path staging, **native Pro Tools track-width enforcement**, **automatic Stereo/multi-channel split across adjacent Mono tracks in 1 atomic Undo step** (`Ctrl+Z` or in-modal 1-click Undo), default **parallel vertical stacking** (or sequential), and Edit Cursor / Original BWF Timecode / Custom Sync Point (`P`) alignment.
- **Tiered Industrial BWF `bext` + `iXML (<UCS> & <SYNC_POINT_LIST>)` Safe Writeback**: Saves metadata to SQLite + `.soundbin.meta.json` sidecar by default (0 bytes modified on original audio); writes standard `bext` + `LIST-INFO` + `iXML` directly into WAV files only after explicit user confirmation, preserving embedded `cue `/`adtl` chunks, bit-identical PCM audio, and a mandatory `.wav.bak` original backup.
- **Direct Multi-Select Drag to DAW & Sound Basket (`B`)**:
  - Select multiple tracks (`Shift` / `Ctrl` / `Ctrl+A` / `Shift+↑↓`) and drag straight into Pro Tools, Reaper, Cubase, Nuendo, Ableton Live, or Explorer in exact list order.
  - Untouched files pass original paths instantaneously; edited items bake into isolated hashed 24-bit WAVs (no filename collisions).
  - **Hover Audition (Off by Default)**: Enable optionally in `Settings → General` with customizable dwell delay (`0.1s – 3.0s`).

---

## 5. UCS v8.2.1 Organizer & Safe Export

Open via top-bar **UCS Organize** or `Ctrl+U`:
- Ships with the official **UCS v8.2.1 5-Language Table (753 CatIDs + synonyms)** in EN / zh-CN / zh-TW / ja-JP / ko-KR, plus custom CSV/JSON table import.
- Organize by natural-language query or send items directly from the list / AI Search results; audition, batch-classify via AI or local rules, override CatID / Creator / Source IDs, and **copy-rename safely** to a destination folder (optionally grouped by category) with a CSV handoff sheet—original files are never touched.

---

## 6. Pro Studio Themes, 5-Language i18n & In-App Hot Updates

- **9 Studio & Apple Themes**: Includes Obsidian Acoustic, Aurora Synth, Warm Console, Modern Minimal, Cyber Audio, Light Studio, **macOS Light** (Finder vibrancy & `#007AFF`), and **macOS Dark** (Logic charcoal vibrancy & `#0A84FF`)—plus 7 accent palettes, 5 surfaces, 16 brand icons, viewport-clamped popovers & custom selects, and JSON preference import/export (keys & library paths auto-stripped).
- **5 Languages, Live Restart-Free Switching**: Defaults to **English (`en-US`)**; switch anytime between **English / 简体中文 / 繁體中文 / 日本語 / 한국어** with 100% calibrated UI and complete isolation of user filenames, paths, queries, custom categories, and notes.
- **1-Click In-App Incremental Hot Update (GitHub Releases)**: From `Settings → About & Open Source`, check for updates and download only the ~2.7 MB `AppPatch.zip` with mandatory SHA-256 verification and atomic ~2 s restart—never re-downloading the ~200 MB Electron/Python runtime or touching your `data\` folder.

---

## Installation & Quick Start

### Windows x64 Portable (Recommended)
1. Download `SoundBin-3.7.0-Windows-x64.zip` from [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases).
2. **Extract to a pure ASCII path** such as `D:\SoundBin` (non-ASCII characters in the executable path can trigger Electron startup error `0xc0000005`).
3. Double-click `SoundBin.exe`. Electron 44.9.1 and embedded Python 3.12 + `pedalboard 0.9.26` are already bundled—zero external installs required.
4. Already on v3.3.0+? Update in place via `Settings → About & Open Source → Check for Updates` (~2.7 MB patch).

### macOS (Apple Silicon `arm64` & Intel `x64`)
Built cleanly via GitHub Actions with open-source Ad-hoc signing:

- **Option A — Homebrew Cask (One-Command, Auto-Unquarantine)**:
  ```bash
  brew install --cask ./packaging/homebrew/soundbin.rb
  ```
- **Option B — Direct Download (`.dmg` / `.zip` from Releases)**:
  1. Download `SoundBin-3.7.0-macOS-arm64.dmg` (M1/M2/M3/M4) or `SoundBin-3.7.0-macOS-x64.dmg` (Intel) from [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases).
  2. Drag `SoundBin.app` into `/Applications`.
  3. On first launch, clear the macOS Gatekeeper quarantine flag in Terminal (required once for unsigned open-source builds):
     ```bash
     xattr -cr /Applications/SoundBin.app
     ```
  4. Double-click `SoundBin.app` to launch.

### System Requirements
- **OS**: 64-bit Windows 10 / 11, or macOS 12+ (Apple Silicon & Intel).
- **RAM**: 8 GB+ recommended (4 GB / 4-core systems automatically enable **Low-Spec Anti-Freeze Mode**; tested on multi-TB / 150k+–250k+ libraries via SQLite virtual paging).
- **Optional Local AI CLI**: Any installed `codebuddy`, `claude`, `codex`, `gemini`, or `ollama` CLI is detected automatically.
- **Optional Local SoundBox**: NVIDIA GPU with 6 GB+ VRAM if running Mirli locally.

### 5-Minute Workflow
1. **Import**: Drag any SFX folder into the window (or plug in a drive with `.soundbin\catalog.sbcat` for 1-click instant load). Audition immediately while the orb scans in the background.
2. **Search & Discover**: Press `Ctrl+F` for instant search, `Ctrl+Shift+F` for offline 36-dim FFT spectral match, or `Ctrl+K` for keyless Local CLI / Cloud / Offline AI search.
3. **Shape Non-Destructively**: Toggle `Limiter` / `Skip Sil`, press `F` / `G` for bendable fades, dial `Pro-Q 3 EQ` / live native `VST3` / 4-panel `XY Control` / `Pitch`, or solo a 5.1 channel. Undo anything with `Ctrl+Z`.
4. **Handoff to DAW**: Multi-select your picks and drag straight onto your DAW timeline.

---

## Keyboard Shortcuts & 50-Step Global Undo

SoundBin includes a **50-step global Undo/Redo stack** (`Ctrl+Z` / `Ctrl+Y` / `Ctrl+Shift+Z`) covering fades, curves, Varispeed pitch, trims, FX, XY Control, ratings/notes, list removals, and library/category moves.

| Shortcut | Action | Shortcut | Action |
| --- | --- | --- | --- |
| `Space` / `K` | Play / Pause | `Ctrl+Z` | Undo last action |
| `↑` / `↓` | Previous / Next item | `Ctrl+Y` / `Ctrl+Shift+Z` | Redo |
| `Shift+↑` / `↓` | Extend selection | `Ctrl+A` | Select all in view |
| `Ctrl+F` / `/` | Focus search (`Shift+Enter` → AI) | `Ctrl+C` | Copy selected file path(s) |
| `Ctrl+I` | Toggle Inspector panel | `Ctrl+K` | AI Search & Generator |
| `Ctrl+U` | UCS v8.2.1 Organizer | `Ctrl+Shift+F` | 36-Dim FFT Spectral Match |
| `Ctrl+Shift+E` | Built-in FX / VST3 Rack | `Ctrl+Shift+B` | Bypass / Enable FX |
| `T` / `R` | Zoom waveform ×2 / ÷2 | `I` / `O` / `Ctrl+E` | Set trim In/Out / Export WAV |
| `F` / `G` | Fade-In to / Fade-Out from playhead | `Shift+F` / `Shift+G` | Clear Fade-In / Fade-Out |
| `L` / `M` / `S` | Loop / Mute / Mono | `Tab` | Cycle Solo in Multi-Compare |
| `B` | Add to Sound Basket | `Delete` / `Backspace` | Remove from list (undoable) |
| `F9` (Global) | Instant Direct Spot to Active DAW (Pro Tools / REAPER / Wwise; backup `Alt+Shift+V`) | `Ctrl+Shift+D` / `C` | In-App Quick Async Deliver / Copy Baked Files |
| `Ctrl+Alt+Enter` | Unified 3-End Delivery Panel (Wwise / REAPER / PT + 1-Click Undo) | `P` / `Shift+P` | Set / Clear Custom Sync Point Anchor |
| `1–5` / `0` | Rate Item / Subclip (1–5★ / Clear) | `Ctrl+J` | Toggle AI Copilot Floating Assistant |
| `Ctrl+Alt+C` | Toggle 4-Edge Curtain Bar | `Esc` | Close popovers/modals/selection → Stop |

> On macOS, `Ctrl` shortcuts map to `Cmd`.

---

## Supported Formats & Metadata

| Format | Waveform Engine | Audition & Processing |
| --- | --- | --- |
| WAV / BWF / RF64 / W64 (8/16/24/32-bit PCM, 32/64-bit Float, A-law, μ-law) | Native zero-dependency parser | Live audition, trim, fade, Varispeed, EQ/FX/VST3, lossless channel split |
| AIFF / AIFC (including 80-bit extended sample rates) | Native parser | Auto temp-WAV transcode for first-click playback & full processing |
| MP3 / FLAC / OGG / Opus / M4A / AAC | Browser Web Audio decode | Live audition, spectral match, non-PCM trim, fade/Varispeed/FX baking |
| Quad / 5.1 / 7.1 Multi-Channel WAV | Per-channel lanes via `dwChannelMask` | Single-channel centered mono solo + lossless split drag/export |

Reads WAV `cue ` / `LIST adtl`, BWF `bext`, iXML (`<UCS>` / `<SYNC_POINT_LIST>`), LIST-INFO, ID3, Vorbis/FLAC, MP4 tags, and embedded/folder cover art strictly read-only by default; supports optional user-confirmed BWF `bext` + `iXML` lossless WAV writeback with mandatory `.wav.bak` backup.

---

## Data Storage, Inheritance & Privacy

- **Portable `data\` Folder**: Stores `library.db` (SQLite WAL + FTS5 + 36-dim spectral features + `art_index`), `library.json`, encrypted `agent.json` / `gen-profiles.json`, `perf-prefs.json`, `import-session.json`, `generated\`, and disposable `cache\` (clearing cache never harms original files).
- **Portable Drive Catalog (`.soundbin\catalog.sbcat`)**: Optional per-drive relative-path catalog for zero-rescan cross-machine use.
- **Cross-Version Auto-Inheritance & Encrypted Key Vault (`src/vault.js`)**: Upgrading inherits themes, language, and encrypted AI profiles from `%APPDATA%\SoundBin\shared\` (macOS: `~/Library/Application Support/SoundBin/shared/`), protected by **Windows DPAPI / macOS Keychain + AES-256-GCM**.
- **Privacy First**: Offline semantic search, 36-dim FFT spectral match, local Ollama/SoundBox, and audio deduplication send zero data over the network.

---

## Running from Source & Project Structure

Zero third-party npm packages are required. Place a Windows x64 Electron runtime (Node 22+ with built-in `node:sqlite`) in `runtime\` (and optional embedded Python 3.12 + `pedalboard` in `pyrt\`):

```powershell
# Run in development with an isolated user-data directory
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
runtime\electron.exe . --user-data-dir=$env:TEMP\soundbin-dev

# Build portable Windows distribution (outputs dist\SoundBin\SoundBin.exe)
powershell -ExecutionPolicy Bypass -File .\build_dist.ps1
```

```text
SoundBin/
  src/
    main.js                     Main process, IPC, RAM Peak LRU, AI pre-warm, VST3 live host, dedupe & portable catalog
    preload.js                  Strict contextBridge IPC allowlist
    db.js                       SQLite WAL + FTS5 (CJK Bigram) + subclips + 36-dim spectral + art_index + catalog
    daw-bridge.js               Zero-dep Wwise WAAPI WebSocket, REAPER Web/Lua Spot & Pro Tools 25.6 PTSL gRPC bridge
    codebuddy.js                Local CodeBuddy / WorkBuddy CLI HTTP bridge (keyless models & credit telemetry)
    local-agents.js             Unified auto-discovery & adapter for CodeBuddy / Claude / Codex / Gemini / Ollama CLIs
    updater.js                  In-app incremental hot-update engine (GitHub Releases + SHA-256 verification)
    vault.js                    OS DPAPI / Keychain + AES-256-GCM encrypted key vault
    ucs.js                      UCS v8.2.1 5-language parser & custom table support
    peaks-worker.js             Background waveform peaks, loudness & 36-dim FFT worker
    soundbox.js / records.js    Local Mirli/SoundBox bridge & derivation ledger
    audio/audio.js              Native WAV/BWF/AIFF parser, audio payload fingerprint, channel split, art & FFT
    vst/vst_render.py           Isolated VST3/AU live-audition & offline renderer (Python + pedalboard)
    locales/                    5-language dictionaries, patterns & unified main-process ERR_* table
    assets/                     UCS v8.2.1 5-lang JSON (753 CatIDs), 16 brand icons, app.ico
    renderer/
      index.html / curtain-bar.html   Main workbench, centered modals & 4-edge curtain bar
      style.css / studio-theme.css    9 themes, 5 surfaces, bounded popovers & narrow-dock responsive layout
      app.js                          Virtual list, waveform, fades, Varispeed, AI/CLI controls, history & multi-drag
      fx.js / fx-studio-ui.js         12-band Pro-Q 3 EQ, 11-module DSP chain & live VST3 categorized rack UI
      xy-config.js / xy-rack.js       1–4 simultaneous symmetric XY Control panels
      ai.js / offline-search.js       Streaming AI search, multi-agent roles, vision relay & offline multilingual search
      brand-icons.js                  Official brand SVG icons for AI models & CLI engines
      v36-tools.js                    Audio content dedupe modal & portable drive catalog manager
      phase3-studio.js                Virtual Subclips, Color Spectrogram, Sync Point, 3-End Delivery & BWF/iXML UI
      audio-output.js                 Hot-swappable audio interface selector (setSinkId)
      sampler.js / synth.js           13-key sampler & offline synth
      i18n.js                         Zero-dependency 5-language live DOM & runtime translator
      spectral-studio.js              36-dim FFT spectral similarity & dual-seed blending
      ucs-engine.js / ucs-hub.js      UCS v8.2.1 matcher & safe copy-rename organizer
      ab-compare.js / ab-render.js    6-track A–F multi-compare & 6-color live FFT
      import-manager.js               Streaming import, floating orb, quick toolbox & crash resume
      workflow-studio.js / studio-enhancements.js  Sound Basket, Smart Collections, compound filters & smart relink
      ui-studio.js                    Themes, icons, 3-state window, live spectrum & OUT meter
  docs/                         Localized READMEs (zh-CN, zh-TW, ja-JP, ko-KR)
  packaging/homebrew/           Homebrew Cask formula (soundbin.rb)
  scripts/build_mac.sh          macOS arm64 / x64 build & DMG packager
  build_dist.ps1 / set_exe_icon.ps1
```

---

## FAQ

- **App fails to start on Windows (`0xc0000005`)**: Move the extracted folder to a pure ASCII path (e.g., `D:\SoundBin`).
- **Want AI Search without buying an API key**: Install or log into a supported local CLI (CodeBuddy / WorkBuddy, Claude Code, Codex, Gemini CLI, or Ollama) and select **Local Agent CLI** in `Settings → AI & Plugins`, or switch AI Search to **Offline** mode.
- **Hover audition didn't play automatically**: Hover Audition is **OFF by default** as of v3.6.1 to prevent accidental playback; enable it anytime under `Settings → General → Audition`.
- **Multi-select drag only drags one file**: Drag from any *highlighted* selected row (or the bottom `⠿ Drag to DAW` pill). Order strictly matches the current list.
- **Moving a drive to another PC**: Enable `.soundbin\catalog.sbcat` under `Settings → Data & Storage`—SoundBin will detect the drive automatically on any other machine for 1-click load without rescanning.
- **VST3 scan / render notes**: Supports 64-bit VST3/AU audio *effects* (pure virtual instruments like Kontakt are automatically excluded). Initial Waves WaveShell scans may take a moment and are cached afterward.

---

## License & Third-Party Notices

Licensed under the **GNU General Public License v3.0 ([LICENSE](LICENSE))**. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party licenses and acknowledgments.
