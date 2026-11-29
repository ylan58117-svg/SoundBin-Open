# Third-Party Notices & License Boundaries

SoundBin's own source code is licensed under the [GNU General Public License v3.0](LICENSE).
The project builds upon or optionally integrates with the following open standards, runtimes, and third-party tools. Each component remains governed by its own license terms:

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

## 4. Spotify `pedalboard` — Optional VST3 Rendering Sidecar
- **Project**: <https://github.com/spotify/pedalboard> (GNU General Public License v3.0)
- **Integration**: SoundBin's GPL-3.0-licensed source code does **not** link against `pedalboard` and runs completely without it. When the optional portable `pyrt\` Python environment is present, `src/vst/vst_render.py` invokes `pedalboard` strictly across an isolated external process boundary to render user-installed VST3 effects. If you redistribute a bundled portable archive containing `pyrt\` with `pedalboard`, ensure compliance with GPLv3 obligations for that Python component.

## 5. User Assets & Generated Audio
- Audio files imported into SoundBin remain on the user's disk under their original rights and licenses.
- Cloud AI outputs (e.g., DeepSeek, OpenAI, Stability AI, ElevenLabs, or custom endpoints) are subject to each provider's terms of service.
