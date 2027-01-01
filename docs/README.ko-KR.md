# SoundBin

<p align="center">
  <a href="../README.md">English</a> |
  <a href="README.zh-CN.md">简体中文</a> |
  <a href="README.zh-TW.md">繁體中文</a> |
  <a href="README.ja-JP.md">日本語</a> |
  <b>한국어</b>
</p>

> **사운드 디자이너를 위한 오픈소스 SFX 자산 관리·로컬 CLI / 클라우드 AI 검색·실시간 Pro-Q 3 / 네이티브 VST3 사운드 셰이핑·UCS v8.2.1 정리·DAW 직접 연동 워크벤치.**
> 여러 드라이브에 흩어진 수 TB 규모의 사운드 라이브러리를 하나의 고속 워크스페이스로 통합하세요. **API 키 없는 로컬 Agent CLI**, 클라우드 API, 멀티 모델 협업, 100% 오프라인 다국어 검색, 36차원 FFT 스펙트럼 매칭을 지원하며, 비파괴로 가공해 DAW 타임라인으로 바로 드래그할 수 있습니다.
> **제로 카피 가져오기 · 원본 파일 무변경**으로 마스터 라이브러리를 항상 안전하게 지킵니다.

[![Version](https://img.shields.io/badge/version-3.7.0-25c2a0)](https://github.com/ylan58117-svg/SoundBin-Open/releases)
[![Platform](https://img.shields.io/badge/platform-Windows%20x64%20%7C%20macOS%20arm64%2Fx64-0078d4)](#설치-및-빠른-시작)
[![License](https://img.shields.io/badge/license-GPL--3.0-blue)](../LICENSE)
[![Standard](https://img.shields.io/badge/UCS-v8.2.1%205--Lang-f59e0b)](#5-ucs-v821-5개국어-정리-및-안전-내보내기)
[![i18n](https://img.shields.io/badge/i18n-EN%20%7C%20简中%20%7C%20繁中%20%7C%20日本語%20%7C%20한국어-6366f1)](#6-스튜디오-테마-5개국어-실시간-전환-및-인앱-핫-업데이트)
[![Dependencies](https://img.shields.io/badge/npm%20deps-0-10b981)](#소스-실행-및-프로젝트-구조)

<p align="center">
  <img src="screenshots/01-workbench-hero.png" alt="SoundBin 메인 스튜디오 워크스테이션" width="100%" />
</p>

---

## 핵심 강점 한눈에 보기

| 영역 | SoundBin 기본 제공 기능 |
| --- | --- |
| **3-엔진 AI 검색** | **API 키 없는 로컬 Agent CLI** (CodeBuddy / WorkBuddy, Claude Code, Codex, Gemini CLI, Ollama) + **클라우드 OpenAI 호환 API** + **100% 오프라인 다국어 검색** + **멀티 에이전트 역할 분담** (이미지 분석 / 쿼리 확장 / 최종 랭킹 개별 모델 지정) |
| **실시간 셰이핑 & 플러그인 호스트** | **Pro-Q 3 스타일 12밴드 7형태 다이내믹 EQ**, **11모듈 내장 DSP**, **네이티브 VST3/AU 실시간 청취 호스트** (Windows 포터블에 내장 Python 3.12 + `pedalboard 0.9.26` 기본 탑재), **1–4패널 동시 XY 컨트롤**, **클립 감지 + 청력 보호 리미터** |
| **멀티 TB HDD 초고속 엔진** | **6–8 TB / 100만 건 SQLite WAL + FTS5** 가상 페이징, RAM 피크 LRU + AI 결과 사전 워밍업, `<5 ms` SQLite 커버 썸네일, **순수 오디오 내용 기반 중복 검사**, **외장 드라이브 휴대용 카탈로그 (`.soundbin\catalog.sbcat`)로 다른 PC에서 재스캔 없이 즉시 복원** |
| **DAW · 게임 오디오 직결** | **⚡ Wwise WAAPI / REAPER 타임라인 배치 / Pro Tools 25.6 PTSL 3단 비동기 원클릭 전송**, **장시간 녹음 가상 서브클립 & WAV Cue/Regions**, **20Hz–나이퀴스트 컬러 스펙트로그램 (96k/192k 초음파 대응)**, **단계별 안전 BWF `bext` + `iXML <UCS>` 기록 (`.bak` 필수 보존)**, 6트랙 비교, 5.1/7.1 무손실 베이크, **Ed25519 서명 검증 핫 업데이트** |
| **아키텍처 & 프라이버시** | **서드파티 npm 런타임 의존성 0** (Electron 44 + Node 24 내장 `node:sqlite`), 100% 비파괴 편집, OS DPAPI/Keychain 암호화 키 볼트, GNU GPL-3.0 오픈소스 |

---

## 1. AI 의미 검색 · 로컬 Agent CLI · 멀티 모델 협업 (`Ctrl+K`)

<p align="center">
  <img src="screenshots/02-ai-cli-multi-agent.png" alt="SoundBin 로컬 Agent CLI 및 멀티 모델 협업" width="100%" />
</p>

- **⚡ 로컬 Agent CLI (API 키 불필요 · 자동 탐색)**: PC에 설치된 **CodeBuddy / WorkBuddy CLI**, **Claude Code CLI**, **Codex CLI**, **Gemini CLI**, **Ollama**를 원클릭 스캔으로 바로 연동합니다. CodeBuddy는 로컬 HTTP 브리지(`src/codebuddy.js`)로 실시간 모델 목록·배율·**크레딧/토큰 사용량**을 표시하며, CLI 전환 시 기존 클라우드 API 키는 삭제되지 않습니다.
- **✦ 클라우드 API (OpenAI 호환)**: DeepSeek, OpenAI, OpenRouter, Moonshot, SiliconFlow 등 다중 프로필, OS DPAPI/Keychain 암호화 저장, 시스템 프록시 자동 폴백 및 **실시간 잔액 조회** 지원.
- **⚡ 100% 오프라인 다국어 검색**: 한/중/일/영 음향 사전 + UCS v8.2.1 동의어 + `-제외어` + `"정확한 구문"`으로 네트워크 없이 밀리초 검색.
- **멀티 모델 분담 & 인라인 컨트롤**: **비전(이미지로 효과음 찾기)** · **확장/폴더 라우팅** · **스트리밍 랭킹**에 각각 다른 모델 지정 가능(원클릭 3모델 프리셋 포함). 검색 패널 안에서 바로 모델·**추론 강도(`Default/Low/Medium/High/Max/Off`)**·역할을 바꿀 수 있으며 공식 브랜드 SVG 아이콘을 제공합니다.
- **실시간 스트리밍 · 파형 사전 워밍업 · 검색 기록**: NDJSON 스트리밍으로 결과가 하나씩 즉시 표시(`20/36/60/100` 상한), 메타데이터 자동 보강 및 상위 12개 파형 피크를 RAM LRU + `.bin` 캐시에 저우선 사전 예열. 검색 기록 카드에 **입력 검색어 + 시각 + 모드 + 개수 + 이미지 분석 배지**를 선명하게 표시하고 재시작 후에도 SQLite 페이징 모드에서 복원합니다.
- **36차원 오프라인 FFT 스펙트럼 유사 검색 & 듀얼 시드 블렌드 (`Ctrl+Shift+F`)**, **AI SFX 생성** (로컬 무료 [Mirli / SoundBox](https://github.com/HamSanders/soundbox) / Stability AI / ElevenLabs).

---

## 2. Pro-Q 3 다이내믹 EQ · 네이티브 VST3/AU 라이브 호스트 · 4패널 XY

<p align="center">
  <img src="screenshots/03-fx-proq3-eq.png" alt="Pro-Q 3 스타일 12밴드 다이내믹 EQ" width="100%" />
</p>
<p align="center">
  <img src="screenshots/04-vst3-live-host.png" alt="네이티브 VST3/AU 라이브 호스트" width="100%" />
</p>
<p align="center">
  <img src="screenshots/05-multi-xy-rack.png" alt="4패널 동시 XY 컨트롤" width="100%" />
</p>

- **Pro-Q 3 스타일 12밴드 다이내믹 EQ**: 최대 12개 컬러 노드, **7가지 필터 형태**(`Bell / Low Shelf / Low Cut / High Shelf / High Cut / Notch / Bandpass`), 커브 클릭으로 노드 추가 및 우클릭 형태 전환·바이패스·삭제.
- **11모듈 내장 실시간 DSP + 11개 프리셋**: 다이내믹 EQ, 컴프레서, M/S 폭, 컨볼루션 리버브, 딜레이, 새추레이션, 코러스, 링모드, 비트크러셔를 항목별 독립 저장 및 ~12ms 단일 패스 사전 베이크.
- **네이티브 VST3 / AU 실시간 청취 호스트**: Windows 포터블에 **임베디드 Python 3.12 + `pedalboard 0.9.26`** 기본 내장. 제조사 원본 플러그인 창을 열어둔 채 스페이스바로 실시간 청취하고, 창을 닫지 않고 트랙 전환 및 플러그인 자동 교체 가능. 카테고리 분류·Waves WaveShell 하위 플러그인 검색·순수 가상악기 자동 필터링 지원.
- **대칭 멀티 패널 XY 컨트롤 (1–4패널 동시 조작)**: 최대 4개 XY 패드를 나란히 띄워 여러 이펙트 파라미터를 동시에 제어.
- **파형 클립 감지 + 청력 보호 리미터**: `≥ -0.1 dBFS` 피크를 빨간선과 `CLIP` 배지로 표시하며, 3모드 보호(꺼짐 / 리미터 -1 dBFS / 오토 레벨)로 갑작스러운 폭음으로부터 청력을 보호합니다.
- **오디오 출력 장치 실시간 전환 (`setSinkId`)**, 플레이헤드 `F`/`G` 4곡선 페이드(일괄 적용), 앞 무음 건너뛰기, `-12..+12 st` Varispeed, 5.1/7.1 채널 솔로 및 무손실 분리 드래그, 13키 샘플러, 실시간 로그 스펙트럼, 원클릭 WAV/AIFF 포맷 변환.

---

## 3. 멀티 TB 라이브러리 · 순수 오디오 중복 검사 · 휴대용 드라이브 카탈로그

- **6–8 TB / 100만 건 SQLite WAL + FTS5 엔진**: 가상 페이징, 크래시 이어받기 지원 플로팅 진행 오브, 저사양 보호, `<5 ms` SQLite 커버 썸네일, HDD 대화형 우선 스케줄링.
- **순수 오디오 페이로드 중복 검사**: 파일명·폴더명·메타데이터 헤더 차이를 무시하고 순수 오디오 데이터(`~56 KB` I/O)로 동일 음원을 판별해 가져오기 시 일괄 확인 또는 전체 라이브러리 중복 정리 지원.
- **외장 드라이브 휴대용 카탈로그 (`.soundbin\catalog.sbcat`)**: 드라이브 루트에 분류·이름 변경·메타데이터·선택적 검색 기록을 상대 경로로 자동 저장. 다른 PC에 연결하면 자동 감지하여 **재스캔 없이 원클릭 즉시 복원**.

---

## 4. 6트랙 멀티 비교 · 3상태 창 · DAW 연동

<p align="center">
  <img src="screenshots/06-multitrack-compare.png" alt="6트랙 실시간 멀티 비교" width="100%" />
</p>
<p align="center">
  <img src="screenshots/07-subclips-spectrogram.png" alt="가상 서브클립 및 96kHz 컬러 스펙트로그램" width="100%" />
</p>
<p align="center">
  <img src="screenshots/08-daw-wwise-deliver.png" alt="Wwise / REAPER / Pro Tools 3단 비동기 원클릭 전송" width="100%" />
</p>

- **6트랙 실시간 비교 (A–F)**: 분할/6색 오버레이 파형, `Tab` 솔로 순환, `-2s..+2s` 오프셋, 피크 음량 맞춤, 6색 실시간 FFT.
- **2상태 창 워크플로**: 일반 워크벤치 / **4면 자석 커튼 바 (`Ctrl+Alt+C`)** (접힌 바에 `⚡` 원클릭 DAW 직행 버튼 내장).
- **⚡ Wwise / REAPER / Pro Tools 3단 비동기 베이크 & 전송 (전역 `F9` / `Ctrl+Alt+Enter` / `Ctrl+Shift+D`)**: 의존성 0 WebSocket 기반 **Wwise WAAPI** 직접 가져오기, Web Remote / 단일 인스턴스 ReaScript Lua 브리지 기반 **REAPER 타임라인 배치**, Pro Tools 25.6+ **PTSL gRPC** 직접 배치 (Pro Tools 네이티브 트랙 폭 규칙 준수 · 스테레오/멀티채널 인접 모노 트랙 자동 분할 및 1단계 원자 Undo · 기본 동시 시작 세로 병렬 배치 · 커서/BWF 타임코드/사용자 Sync Point `P` 정렬 지원).
- **가상 서브클립(Subclips) · 컬러 스펙트로그램 · BWF/iXML 안전 기록**: 내장 WAV `cue ` / `LIST adtl` 파싱 및 밀리초 자동 분할(원본 0바이트 변경·독립 별점·연번 WAV 일괄 내보내기), 파형 바에서 `20 Hz – 96k/192k` 컬러 스펙트로그램 전환, 기본 DB + `.soundbin.meta.json` 저장 및 명시적 확인 시 `.wav.bak` 백업을 유지하며 표준 BWF `bext` + `iXML <UCS>` 무손실 기록.
- **다중 선택 DAW 직접 드래그 & 사운드 바스켓 (`B`)**: Pro Tools / Reaper / Cubase / Nuendo / Ableton Live 등으로 순서 그대로 드래그. **호버 미리듣기는 v3.6.1부터 기본 꺼짐**(`설정 → 일반`에서 언제든 켤 수 있음).

---

## 5. UCS v8.2.1 5개국어 정리 및 안전 내보내기

`Ctrl+U`로 열기: 공식 **UCS v8.2.1 5개국어 753 CatID** 내장. AI + 로컬 분류 후 원본 무변경으로 안전 복사·이름 변경 및 CSV 출력.

---

## 6. 스튜디오 테마 · 5개국어 실시간 전환 및 인앱 핫 업데이트

- **9종 어쿠스틱 & Apple 테마** (macOS 라이트 / 다크 포함), 7가지 강조색, 16종 아이콘, 창 경계 클램핑 팝오버 및 커스텀 드롭다운.
- **5개국어 재시작 없는 즉시 전환**: `English / 简体中文 / 繁體中文 / 日本語 / 한국어`.
- **인앱 원클릭 증분 핫 업데이트**: `설정 → 정보 및 오픈소스`에서 약 `2.7 MB` `AppPatch.zip`만 SHA-256 검증 후 2초 만에 재시작 적용.

---

## 설치 및 빠른 시작

- **Windows x64 포터블**: [GitHub Releases](https://github.com/ylan58117-svg/SoundBin-Open/releases)에서 `SoundBin-3.7.0-Windows-x64.zip`을 내려받아 `D:\SoundBin` 같은 순수 ASCII 경로에 압축 해제 후 `SoundBin.exe` 실행 (Electron 44.9.1 + 내장 Python 3.12 + `pedalboard 0.9.26` 포함).
- **macOS (`arm64` / `x64`)**:
  - Homebrew: `brew install --cask ./packaging/homebrew/soundbin.rb`
  - 직접 설치: `SoundBin-3.7.0-macOS-arm64.dmg` 또는 `SoundBin-3.7.0-macOS-x64.dmg`를 `/Applications`로 옮긴 뒤 최초 1회 터미널에서 `xattr -cr /Applications/SoundBin.app` 실행.

---

## 소스 실행 및 프로젝트 구조

서드파티 npm 패키지가 필요 없습니다. 전체 폴더 구조와 빌드 명령은 [English README](../README.md#running-from-source--project-structure)를 참고하세요.

---

## 라이선스

**GNU General Public License v3.0 ([LICENSE](../LICENSE))** 라이선스를 따릅니다. 서드파티 고지는 [THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md)를 참고하세요.
