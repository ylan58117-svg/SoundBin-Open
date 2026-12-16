# Third-Party Notices & License Boundaries

SoundBin's own source code is licensed under the [GNU General Public License v3.0](LICENSE).
The project builds upon or optionally integrates with the following open standards, runtimes, icons, and third-party tools. Each component remains governed by its own license terms:

## 1. Universal Category System (UCS v8.2.1)
- **Files**: `src/assets/ucs-v8.2.1.json`
- **Attribution**: Created and maintained by Tim Nielsen, Justin Drury, Kai Paquin, and the Universal Category System community (<https://universalcategorysystem.com/>).
- **Notes**: SoundBin bundles the public UCS v8.2.1 bilingual category table to help sound designers classify and rename audio assets cleanly without modifying source files.

## 2. Electron & Chromium / Node.js / SQLite
- **Electron**: MIT License (<https://www.electronjs.org/>)
- **Node.js**: MIT License (<https://nodejs.org/>)
- **SQLite** (via Node.js built-in `node:sqlite`): Public Domain (<https://www.sqlite.org/copyright.html>)

## 3. Mirli (formerly SoundBox) — Optional Local AI Audio Generation
- **Project**: <https://github.com/HamSanders/soundbox> (MIT License)
- **Integration**: SoundBin communicates optionally with a locally running Mirli / SoundBox instance over localhost HTTP (`127.0.0.1:17494`).
- **Model Weights Notice**: Audio generation models downloaded inside Mirli (such as Stable Audio Open / Stable Audio 3) are distributed under their respective upstream licenses (e.g., Stability AI Community License). Users are responsible for reviewing model license terms before commercial use.

## 4. Spotify `pedalboard` — Optional VST3/AU Rendering & Live Audition Sidecar
- **Project**: <https://github.com/spotify/pedalboard> (GNU General Public License v3.0)
- **Integration**: When the bundled embedded Python 3.12 runtime (`pyrt\` → `resources\py\`) is present, `src/vst/vst_render.py` invokes `pedalboard` across an isolated external process boundary to host native 64-bit VST3/AU plugin UIs with live audition and offline rendering.

## 5. AI Brand Vector Icons (`src/renderer/brand-icons.js`)
- **LobeHub Icons (`@lobehub/icons-static-svg`)**: MIT License (<https://github.com/lobehub/lobe-icons>) — used for AI model provider icons (DeepSeek, Hunyuan, MiniMax, Z.ai/GLM, Kimi, Qwen, Claude, OpenAI, Gemini, StepFun, Doubao, Ollama).
- **Simple Icons (`simple-icons`)**: CC0 1.0 Universal (<https://github.com/simple-icons/simple-icons>) — used for Xiaomi MiMo brand mark.
- All trademarks remain the property of their respective owners and are used strictly for model identification.

## 6. User Assets & External AI Services
- Audio files imported into SoundBin remain on the user's disk under their original rights and licenses.
- Cloud AI APIs and optional local Agent CLIs (CodeBuddy / Claude Code / Codex / Gemini CLI) are subject to each provider's terms of service.
