# SoundBin

<p align="center">
  <b>English</b> |
  <a href="docs/README.zh-CN.md">简体中文</a> |
  <a href="docs/README.zh-TW.md">繁體中文</a> |
  <a href="docs/README.ja-JP.md">日本語</a> |
  <a href="docs/README.ko-KR.md">한국어</a>
</p>

> **An open-source SFX asset manager, real-time sound-shaping workbench, UCS v8.2.1 organizer, and seamless DAW handoff tool built for sound designers.**
> Bring scattered audio libraries from any drive into one fast workspace—search in milliseconds, audition & shape non-destructively, organize by UCS, and drag straight onto your DAW timeline.
> **Zero-copy import. Zero modification to original files.** SoundBin always protects your master library.

[![Version](https://img.shields.io/badge/version-3.2.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#installation--quick-start)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#ucs-v821-organizer--safe-export)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#interface-themes--5-language-i18n)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#running-from-source--project-structure)

---

## Table of Contents

- [Why SoundBin?](#why-soundbin)
- [1. Library Engine, Streaming Import & Low-Spec Protection](#1-library-engine-streaming-import--low-spec-protection)
- [2. Instant Search, Compound Filters, Spectral Match & AI](#2-instant-search-compound-filters-spectral-match--ai)
- [3. Waveform Audition, Non-Destructive Shaping & Multi-Channel Split](#3-waveform-audition-non-destructive-shaping--multi-channel-split)
- [4. 6-Track Multi-Compare, Curtain Window & DAW Handoff](#4-6-track-multi-compare-curtain-window--daw-handoff)
- [5. UCS v8.2.1 Organizer & Safe Export](#5-ucs-v821-organizer--safe-export)
- [6. Interface, Themes & 5-Language i18n](#6-interface-themes--5-language-i18n)
- [Installation & Quick Start](#installation--quick-start)
- [Keyboard Shortcuts & 50-Step Global Undo](#keyboard-shortcuts--50-step-global-undo)
- [Supported Formats & Metadata](#supported-formats--metadata)
- [Data Storage, Inheritance & Privacy](#data-storage-inheritance--privacy)
- [Running from Source & Project Structure](#running-from-source--project-structure)
- [FAQ](#faq)
- [License & Third-Party Notices](#license--third-party-notices)
- [Screenshots](#screenshots)

---

## Screenshots

| Library & UCS | Multi-Compare |
| --- | --- |
| ![ Library & UCS ](assets/screenshots/01-library.png) | ![ Multi-Compare ](assets/screenshots/02-multi-compare.png) |
| UCS Smart Organize | AI Studio |
| --- | --- |
| ![ UCS Smart Organize ](assets/screenshots/03-ucs-organize.png) | ![ AI Studio ](assets/screenshots/04-ai-studio.png) |

## Why SoundBin?

- **Zero npm dependencies**: Built on Electron 44 + Node 24 native `node:sqlite` (WAL + FTS5) and custom PCM/WAV/AIFF/FFT parsers—no ffmpeg required for waveform analysis or lossless trimming/channel splitting.
- **100% Non-Destructive**: Importing indexes files in place without copying; trims, fades, Varispeed pitch, FX, and channel splits are auditioned live and baked on the fly into 24-bit WAV cache files only when dragged into your DAW or exported.
- **Built for Real DAW Sessions**: Free-floating 4-edge magnetic curtain bar, 6-track A–F waveform/spectrum compare, playhead `F`/`G` fades with bendable curves, multi-select batch DAW drag, and 50-step global Undo/Redo.

---

## 1. Library Engine, Streaming Import & Low-Spec Protection

- **Multi-TB (6–8 TB / Million-Row) Streaming SQLite WAL + FTS5 Engine**: Built for massive SFX libraries with chunked streaming load, direct-to-SQLite ingest & automatic virtual paging (`≥ 50k` items), 128 MB cache / 512 MB mmap / composite covering indexes, two-phase ultra-fast import, live folder incremental sync & optional real-time folder watch, and 256-bucket 2 ms waveform peak cache.
- **Sidebar-Docked Floating Orb & Quick Toolbox**:
  - Docks right next to the **Categories** sidebar edge by default (freely draggable with saved position).
  - Pulses 3 times with an auto-popping progress tip when import begins, showing a live circular progress ring, scan-stage pause, and **crash/interrupted-exit auto-recovery** (amber `!` badge to resume remaining files with one click).
  - When idle, click to open the **Quick Studio Toolbox**: instant FX preset switcher/bypass, Skip Silence / Fade / Pitch toggles, one-click library backup, cache cleaner with live size readout, background spectral toggle, and Low-Spec Guard switch.
- **Low-Spec Anti-Freeze Protection**: Automatically detects systems with `≤8 GB RAM` or `≤4 CPU cores` (also manually selectable in Settings: Auto / On / Off), dynamically throttling probe & peak workers, using viewport lazy probing on startup instead of full-library storms, adding 5.5 s bad-sector/sleeping-drive timeout breakers, and pausing background spectral indexing during imports.
- **1–5★ Ratings, Notes & Optional Sidecar Sync**: Click stars inline or edit notes in the Inspector (with `Ctrl+Z` undo). Optionally enable `.soundbin.meta.json` folder sidecars to sync ratings and notes across machines without ever touching audio files.
- **Smart Prefix Relink**: When a drive letter changes or a library folder moves, relink missing assets across entire libraries via relative subpath/prefix matching—automatically migrating SQLite spectral indexes, derivation history, and Sound Basket entries.
- **Customizable Columns & Inspector**: Right-click table headers to show/hide any of the 12 columns; click `⚙` in the Inspector to toggle metadata sections and drag its left splitter to resize.

---

## 2. Instant Search, Compound Filters, Spectral Match & AI

- **Compound Technical Filter Bar**: Filter in milliseconds by duration range, channel count, sample rate, bit depth, file format, star rating, and UCS top category. Filters sync seamlessly with Smart Collections and AI Search (which also parses natural-language tech constraints).
- **36-Dim Offline FFT Spectral Similarity & Dual-Seed Blend (`Ctrl+Shift+F`)**: Silently extracts 36-dim acoustic features into SQLite for millisecond offline cosine matching—plus **Dual-Seed Acoustic Blending** (mix two reference sounds with a weighted slider to find in-between textures).
- **Prominent Offline Multilingual Search & BYO Cloud AI (`Ctrl+K`)**:
  - **1-Click Offline Multilingual Search (`⚡ Offline Semantic`)**: Built-in cross-lingual CN/EN/JA/KO acoustic dictionary + `-exclude` negation works 100% locally with zero API key.
  - **Open Cloud AI Endpoints**: Connects to **any OpenAI-compatible API** (DeepSeek, OpenAI, Claude gateways, local Ollama, etc.) with multi-profile switching, OS DPAPI/Keychain encrypted key vault, and automatic OS system-proxy fallback (`net.fetch`).
  - **Zero-Typing "✦ AI Find Similar / Variants"** & **Image-to-SFX Search**.
- **AI SFX Generation (`AI Tools → Generate`)**:
  - **Local · SoundBox (Free & Offline)**: Bridges to local [Mirli / SoundBox](https://github.com/HamSanders/soundbox) (`127.0.0.1:17494`) with automatic GPU/model detection and seamless SQLite mega-library ingest.
  - **Cloud · API**: Supports **Stability AI**, **ElevenLabs**, and custom OpenAI-compatible APIs (with automatic non-English prompt translation and OS proxy fallback).

---

## 3. Waveform Audition, Non-Destructive Shaping & Multi-Channel Split

- **Clean Two-Tier Deck Layout & Full-Bright Waveform Above Drawers**: Waveform header focuses on view, analysis & direct DAW handoff (`⠿ Drag to DAW`, `Zoom`, `Wave Auto`, `Live Spectrum`, `Export Selection`, `Find Similar`, `XY Control`, `Multi-Compare`), while the bottom transport strip holds playback & shaping controls (`Loop`, `Mono`, `Skip Silence`, `Fade`, `Pitch`). Even when AI Search, Find Similar, or Sound Basket drawers are open, the waveform deck stays **100% full-bright and interactive** above the drawer scrim.
- **Auto-Skip Leading Silence (`Skip Sil`)**: Sub-millisecond peak-envelope attack detector with 6 ms pre-roll protection and translucent amber skip zone—jumps straight to the transient on play/loop and automatically yields to manual trim selections.
- **Playhead `F / G` Fades, 4 Independent Curves & Direct Bend**:
  - Click waveform to position playhead → press **`F`** to fade-in from start (or selection start) to playhead; press **`G`** to fade-out from playhead to end (auto-compressing the opposite fade if they cross); **`Shift+F` / `Shift+G`** clear fade-in / fade-out individually.
  - Top-corner square handles drag fade duration freely; when a fade is ≥ 20 px wide, a midpoint control dot appears—**drag vertically for 1:1 continuous curvature bending**, double-click to reset, or right-click the fade region to pick a preset.
  - **4 Independent Curve Presets** for Fade-In and Fade-Out separately: **Convex (Equal-Power)**, **Linear**, **Concave (Exponential Tail)**, and **S-Curve** (plus Link Both toggle).
  - **Adaptive Proportional Presets & Multi-Select Batch Apply**: Click the `Fade` chip to open `#fadePop` with `De-click (15ms)`, `5%`, `15%`, and `30%` showing live durations for the active clip. With multiple rows selected, tick **Apply to all N selected** to apply proportional fades across every selected clip (with single-step `Ctrl+Z` undo) and drag them all into your DAW simultaneously—backed by silent background pre-baking.
- **Tape-Linked Varispeed (`Pitch`)**: Real-time `-12 st .. +12 st` (`0.50× .. 2.00×`) audition slider with semitone presets and right-click reset. Automatically bakes via `OfflineAudioContext` into 24-bit WAV on DAW drag or selection export (applying fade *before* Varispeed so baked timing matches live audition 100%).
- **Multi-Channel (Quad / 5.1 / 7.1) Single-Channel Solo & Lossless Split**:
  - Multi-channel WAVs render per-channel lanes using `dwChannelMask` (`L/R/C/LFE/Ls/Rs/Lb/Rb`) and reveal a dedicated channel bar.
  - **Click** any channel pill to solo it centered in stereo (highlighting its lane); **drag** any pill straight into your DAW as a lossless mono WAV; or use **Drag All Split** / **Export Split…** to extract every channel losslessly.
- **11-Stage FX Rack, Per-Item XY Control, Non-PCM Trim, Format Conversion & VST3 WaveShell**:
  - Built-in 11-module real-time DSP chain (HPF, LPF, Mid EQ, Compressor, Convolution Reverb, Feedback Delay, Soft-Clip Saturation, **Stereo Width M/S**, **Chorus/Mod**, **Sci-Fi RingMod**, **Bitcrusher/Lo-Fi** with lazy zero-idle oscillators) and **11 studio presets**, remembered independently per item with unified **`Edited`** badge sync & one-click `Reset All Edits`.
  - **Single-Pass Unified Pre-Bake**: Combined trim + FX + fade + Varispeed renders in one fast pass (~12 ms) with idle pre-bake for instant DAW drag-out—plus seamless WebAudio trim fallback for MP3/FLAC/OGG/M4A and **one-click WAV/AIFF format & sample-rate conversion** (context menu, Inspector, and UCS Organizer export).
  - **Free-Floating Per-Item XY Control**: Auto-closes when switching to another audio; stays cleanly above all right drawers; 11 orthogonal mappings + 4 room scenes + custom presets.
  - **64-bit VST3 Support**: Scans local `.vst3` effects including **Waves WaveShell** with cached sub-plugin search filter & `★` favorites, rendered via isolated Python/pedalboard sidecar.
  - **Hover Audition Takeover**: Hovering over another row seamlessly previews it even while a previous clip is playing.
  - **13-Key Sampler**, **Live 20 Hz – 20 kHz Log Spectrum** overlay, and **Peak-Hold OUT Meter**.

---

## 4. 6-Track Multi-Compare, Curtain Window & DAW Handoff

- **6-Track Real-Time Multi-Compare (A–F)**: Select 2–6 sounds (or add dynamically up to 6 tracks) to compare in split-lane or color-overlaid waveform mode. Includes per-track `Solo` / `Mute` / Gain / `-2s..+2s` transient offset, **`Tab`** to cycle Solo, Play All Stacked, one-click Peak Loudness Match, and 6-color live FFT overlay.
- **Three-State Window Workflow**:
  - **Normal Window**: Full 3-column workstation with resizable Inspector (`Ctrl+I`).
  - **4-Edge Magnetic Curtain Bar (`Ctrl+Alt+C`)**: Stays above your DAW; collapses to a minimal pill that drags freely and snaps to the nearest **Top / Bottom / Left / Right** screen edge (switching to a vertical capsule on left/right edges) and expands back from that exact edge.
  - **Auto-Hide Side Dock (`Ctrl+Alt+S`)**: Slides out on screen-edge hover and tucks away cleanly in 2-row compact transport layout.
- **Direct Multi-Select Drag to DAW & Sound Basket (`B`)**:
  - Multi-select rows (`Shift` / `Ctrl` / `Ctrl+A` / `Shift+↑↓`) and drag any highlighted row (or the bottom floating `⠿ Drag to DAW` pill) straight into Pro Tools, Reaper, Cubase, Nuendo, Ableton Live, or Explorer in exact list order.
  - Per-item isolation: untouched files pass their original path instantly; items with trims, fades, Varispeed, FX, or channel solo automatically bake into independent hashed 24-bit WAVs (same filenames from different folders never collide).
  - **Sound Basket (`B`)**: Stage picks across multiple libraries/searches and batch-drag or copy paths together.

---

## 5. UCS v8.2.1 Organizer & Safe Export

Open via top-bar **UCS Organize** or `Ctrl+U`:
- Ships with the official **UCS v8.2.1 5-Language Table (753 CatIDs + synonyms)** in EN / zh-CN / zh-TW / ja-JP / ko-KR, plus custom CSV/JSON table import.
- Organize by natural-language query or send items directly from the list / AI search results; audition, override CatID / creator / source IDs, and **copy-rename safely** to a destination folder (optionally grouped by category) with a handoff CSV—original files are never touched.

---

## 6. Interface, Themes & 5-Language i18n

- **Full-Height Left Sidebar, Category Search & Anti-Misdrop Drag**: Full-height category tree with pinned **All Audio** at top, collapsible Libraries/Smart Collections, real-time category search & sort, and 3-zone anti-misdrop drag-and-drop (top/bottom 35% reorder, center 30% + 250 ms dwell to nest).
- **5 Languages, Live Restart-Free Switching**: Defaults to **English (`en-US`)** on fresh installs; switch anytime in `Settings → General → Interface Language` between **English / 简体中文 / 繁體中文 / 日本語 / 한국어** with 100% localized UI & tooltips. User filenames, paths, custom libraries/categories, and notes remain 100% untouched.
- **Studio Pro & Apple macOS Personalization**: **9 acoustic & Apple themes**—including **macOS Light** (Finder Vibrancy frosted sidebar, pure white list, Apple Blue `#007AFF` pills) and **macOS Dark** (Logic-inspired charcoal vibrancy & `#0A84FF` accents)—plus 7 accent colors, 5 background textures, Rack / Glass surfaces, 16 brand icons, and JSON preference import/export (auto-strips keys and library paths).

---

## Installation & Quick Start

### Windows x64 Portable (Recommended)
1. Download `SoundBin-3.2.0-Windows-x64.zip` from [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases).
2. **Extract to a pure ASCII path** such as `D:\SoundBin` (non-ASCII characters in the executable path can cause Electron startup error `0xc0000005`).
3. Double-click `SoundBin.exe`. No Node.js or external runtime installation is needed.

### macOS (Apple Silicon `arm64` & Intel `x64`)
SoundBin for macOS is built cleanly via GitHub Actions with free open-source Ad-hoc signing (no \$99/yr Apple Developer paywall):

- **Option A — Homebrew Cask (One-Command, Auto-Unquarantine)**:
  ```bash
  brew install --cask ./packaging/homebrew/soundbin.rb
  ```
- **Option B — Direct Download (`.zip` / `.dmg` from Releases)**:
  1. Download `SoundBin-3.2.0-macOS-arm64.zip` (M1/M2/M3/M4) or `SoundBin-3.2.0-macOS-x64.zip` (Intel) from [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases).
  2. Unzip and move `SoundBin.app` into `/Applications`.
  3. On first launch, clear the macOS Gatekeeper quarantine flag in Terminal (required once for unsigned open-source apps):
     ```bash
     xattr -cr /Applications/SoundBin.app
     ```
  4. Double-click `SoundBin.app` to launch.

### System Requirements
- **OS**: 64-bit Windows 10 / 11, or macOS 12+ (Apple Silicon & Intel).
- **RAM**: 8 GB+ recommended (4 GB / 4-core systems are supported automatically via **Low-Spec Anti-Freeze Mode**; tested up to 250,000+ / multi-TB libraries via SQLite virtual paging).
- **Optional Local SoundBox**: NVIDIA GPU with 6 GB+ VRAM if running Mirli locally.

### 5-Minute Workflow
1. **Import**: Drag any SFX folder into the window (or click `Import ▾ → Import Folder…`). Audition immediately while the floating orb scans in the background.
2. **Search & Filter**: Press `Ctrl+F` for instant search, use the compound filter bar, `Ctrl+Shift+F` for offline FFT spectral match, or `Ctrl+K` for AI semantic search.
3. **Shape Non-Destructively**: Toggle `Skip Sil`, press `F` / `G` at the playhead for fades (drag curve midpoint to bend), adjust `Pitch`, solo a 5.1 channel, or dial `XY Control` / `FX`. Undo anything with `Ctrl+Z`.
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
| `Ctrl+Shift+E` | Built-in FX Rack | `Ctrl+Shift+B` | Bypass / Enable FX |
| `T` / `R` | Zoom waveform ×2 / ÷2 | `I` / `O` / `Ctrl+E` | Set trim In/Out / Export WAV |
| `F` / `G` | Fade-In to / Fade-Out from playhead | `Shift+F` / `Shift+G` | Clear Fade-In / Fade-Out |
| `L` / `M` / `S` | Loop / Mute / Mono | `Tab` | Cycle Solo in Multi-Compare |
| `B` | Add to Sound Basket | `Delete` / `Backspace` | Remove from list (undoable) |
| `Ctrl+Alt+C` | Toggle 4-Edge Curtain Bar | `Ctrl+Alt+S` | Toggle Auto-Hide Side Dock |
| `Esc` | Close popovers/drawers/selection → Stop | `Home` / `End` | Jump to first / last row |

> On macOS, `Ctrl` shortcuts map to `Cmd`. Full mouse & shortcut reference: [快捷键.md](快捷键.md).

---

## Supported Formats & Metadata

| Format | Waveform Engine | Audition & Processing |
| --- | --- | --- |
| WAV / BWF / RF64 / W64 (8/16/24/32-bit PCM, 32/64-bit Float, A-law, μ-law) | Native zero-dependency parser | Live audition, trim, fade, Varispeed, FX, lossless channel split |
| AIFF / AIFC (including 80-bit extended sample rates) | Native parser | Auto temp-WAV transcode for playback & processing |
| MP3 / FLAC / OGG / Opus / M4A / AAC | Browser Web Audio decode | Live audition, spectral match, fade/Varispeed/FX baking |
| Quad / 5.1 / 7.1 Multi-Channel WAV | Per-channel lanes via `dwChannelMask` | Single-channel centered mono solo + lossless split drag/export |

Reads BWF `bext`, iXML, LIST-INFO, ID3, Vorbis/FLAC, MP4 tags, and embedded/folder cover art strictly read-only.

---

## Data Storage, Inheritance & Privacy

- **Portable `data\` Folder**: Stores `soundbin.db` (SQLite WAL + FTS5 + 36-dim spectral features), `library.json`, encrypted `agent.json` / `gen-profiles.json`, `perf-prefs.json`, `import-session.json`, `generated\`, and disposable `cache\` (clearing cache never harms original files).
- **Cross-Version Auto-Inheritance & Encrypted Key Vault (`src/vault.js`)**: Upgrading to a newer release automatically inherits themes, language, and encrypted AI profiles from `%APPDATA%\SoundBin\shared\` (macOS: `~/Library/Application Support/SoundBin/shared/`), protected by **Windows DPAPI / macOS Keychain + AES-256-GCM** so keys survive every upgrade without re-entering.
- **Privacy First**: Local FFT spectral search, local SoundBox generation, and Offline AI mode send zero data over the network.

---

## Running from Source & Project Structure

Zero third-party npm packages are required. Place a Windows x64 Electron runtime (Node 22+ with built-in `node:sqlite`) in `runtime\`:

```powershell
# Run in development with an isolated user-data directory
Remove-Item Env:ELECTRON_RUN_AS_NODE -ErrorAction SilentlyContinue
runtime\electron.exe . --user-data-dir=$env:TEMP\soundbin-dev

# Build portable Windows distribution (outputs dist\SoundBin\SoundBin.exe)
powershell -ExecutionPolicy Bypass -File .\build_dist.ps1
```

> Keep `build_dist.ps1` saved as **UTF-8 BOM** and exit any running SoundBin instance before packaging. Cross-platform notes: [打包与跨平台说明.md](打包与跨平台说明.md).

```text
SoundBin/
  src/
    main.js                     Main process, IPC, batch scan, low-spec guard, curtain/dock window, channel split
    preload.js                  Strict contextBridge IPC allowlist
    db.js                       SQLite WAL + FTS5 + 36-dim spectral feature store
    ucs.js                      UCS v8.2.1 5-language parser & custom table support
    peaks-worker.js             Background waveform peaks & 36-dim FFT worker
    soundbox.js / records.js    Local Mirli/SoundBox bridge & derivation ledger
    audio/audio.js              Native WAV/BWF/AIFF parser, lossless channel extractor, cover art & FFT
    vst/vst_render.py           Optional isolated VST3 offline renderer (Python + pedalboard)
    locales/                    5-language dictionaries, patterns & unified main-process ERR_* table
    assets/                     UCS v8.2.1 5-lang JSON (753 CatIDs), 16 brand icons, app.ico
    renderer/
      index.html                Main workbench & drawers
      curtain-bar.html          4-edge magnetic draggable curtain bar window
      style.css / studio-theme.css  Base styles, 7 themes, 5 surfaces, responsive & 460px docked layout
      app.js                    Virtual list, waveform, playhead F/G fades, curve bending, Varispeed, undo, multi-drag
      fx.js / sampler.js / synth.js  Real-time & offline Web Audio DSP (curves, Varispeed, 7-stage FX, sampler)
      i18n.js                   Zero-dependency 5-language live DOM & runtime translator
      ai.js                     Multilingual semantic search, library routing, negation & visual search
      spectral-studio.js        36-dim FFT spectral similarity & throttled background indexer
      ucs-engine.js / ucs-hub.js  UCS matcher & safe copy-rename organizer
      ab-compare.js / ab-render.js  6-track A–F multi-compare & 6-color live FFT
      import-manager.js         Backpressure streaming import, persistent orb, quick toolbox & crash resume
      workflow-studio.js        Sound Basket & Smart Collections
      studio-enhancements.js    Compound filters, custom columns/inspector, ratings/notes & smart relink
      ui-studio.js / xy-config.js  Themes, icons, 3-state window, live spectrum, OUT meter & XY Control
  docs/                         Localized READMEs (zh-CN, zh-TW, ja-JP, ko-KR)
  build_dist.ps1 / set_exe_icon.ps1
```

---

## FAQ

- **App fails to start (`0xc0000005`)**: Move the folder to a pure ASCII path (e.g., `D:\SoundBin`).
- **Multi-select drag only drags one file**: Drag from any *highlighted* selected row (or the bottom `⠿ Drag to DAW` pill). Order strictly matches the current list.
- **No AI API key configured**: Add DeepSeek / OpenAI / Ollama credentials under `Settings → AI & Plugins`, or switch AI Search to **Offline** mode.
- **Missing files banner**: Reconnect the external drive or use **Smart Relink** (banner or library right-click) to remap moved folders automatically.
- **VST3 scan / render issues**: Only 64-bit VST3 *effects* are supported; initial Waves shell scans may take a moment.

---

## License & Third-Party Notices

Licensed under the **GNU General Public License v3.0 ([LICENSE](LICENSE))**. See [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md) for third-party licenses and acknowledgments.
