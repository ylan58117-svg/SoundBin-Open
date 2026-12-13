# -*- coding: utf-8 -*-
"""SoundBin 的 VST3 离线渲染器。

由 Electron 主进程以 sidecar 方式调用：

    python.exe vst_render.py --job "<json 文件路径>"

job JSON：
{
  "mode": "params" | "render",
  "plugin": "C:/Program Files/Common Files/VST3/xxx.vst3",
  "in":     "C:/temp/in.wav",       # render 必填
  "out":    "C:/temp/out.wav",      # render 必填
  "paramValues": {"参数名": 0.5},   # 可选
  "tailSeconds": 1.5                # 可选，给混响类收尾
}

输出：stdout 打印一行 JSON（result 字段），出错时 ok=false + error。
"""
import json
import sys
import threading
import traceback

try:
    sys.stdout.reconfigure(encoding="utf-8", errors="replace")
except Exception:
    pass

_EMIT_LOCK = threading.Lock()


def emit(payload):
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    with _EMIT_LOCK:
        sys.stdout.write(line)
        sys.stdout.flush()


def start_win32_editor_helper(owner_hwnd=0, initial_pinned=False):
    """3.5.0 Windows 插件原厂窗口增强助手：
    1) 将插件顶层窗口绑定为 SoundBin 主窗口的 Owned Floating Window（永不沉底、切 DAW 自动退后）；
    2) 监听 stdin 指令支持主程序一键优雅关闭 (WM_CLOSE) 与 Pin 置顶切换；
    3) 仅当插件窗为前台且非系统文本输入控件时，安全透传 Space / ↑ / ↓ / Ctrl+L / Ctrl+Shift+B 回 SoundBin。
    """
    if sys.platform != "win32":
        return None
    import os
    import threading
    import time
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        # 嵌入式精简 Python (pyrt) 可能不含 _ctypes；此时由 Electron 主进程 Win32 助手接管浮窗绑定与热键透传
        return None

    stop_evt = threading.Event()
    state = {"hwnd": 0, "hook_tid": 0}
    try:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
    except Exception:
        return None
    pid = os.getpid()

    GWLP_HWNDPARENT = -8
    WM_CLOSE = 0x0010
    WM_QUIT = 0x0012
    WH_KEYBOARD_LL = 13
    WM_KEYDOWN = 0x0100
    WM_SYSKEYDOWN = 0x0104
    HWND_TOPMOST = -1
    HWND_NOTOPMOST = -2
    SWP_NOSIZE = 0x0001
    SWP_NOMOVE = 0x0002
    SWP_NOACTIVATE = 0x0010

    class KBDLLHOOKSTRUCT(ctypes.Structure):
        _fields_ = [
            ("vkCode", wintypes.DWORD),
            ("scanCode", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("time", wintypes.DWORD),
            ("dwExtraInfo", ctypes.c_size_t),
        ]

    class GUITHREADINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("hwndActive", wintypes.HWND),
            ("hwndFocus", wintypes.HWND),
            ("hwndCapture", wintypes.HWND),
            ("hwndMenuOwner", wintypes.HWND),
            ("hwndMoveSize", wintypes.HWND),
            ("hwndCaret", wintypes.HWND),
            ("rcCaret", wintypes.RECT),
        ]

    try:
        SetWindowLongPtr = user32.SetWindowLongPtrW
    except AttributeError:
        SetWindowLongPtr = user32.SetWindowLongW
    SetWindowLongPtr.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_size_t]
    SetWindowLongPtr.restype = ctypes.c_size_t

    CallNextHookEx = user32.CallNextHookEx
    CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
    CallNextHookEx.restype = ctypes.c_ssize_t

    def find_plugin_hwnd():
        found = []
        WNDENUMPROC = ctypes.WINFUNCTYPE(wintypes.BOOL, wintypes.HWND, wintypes.LPARAM)

        def cb(hwnd, _lp):
            if not user32.IsWindowVisible(hwnd):
                return True
            wpid = wintypes.DWORD(0)
            user32.GetWindowThreadProcessId(hwnd, ctypes.byref(wpid))
            if wpid.value == pid:
                found.append(hwnd)
            return True

        user32.EnumWindows(WNDENUMPROC(cb), 0)
        return found[0] if found else 0

    def apply_pin(hwnd, on):
        try:
            user32.SetWindowPos(
                hwnd,
                wintypes.HWND(HWND_TOPMOST if on else HWND_NOTOPMOST),
                0, 0, 0, 0,
                SWP_NOMOVE | SWP_NOSIZE | SWP_NOACTIVATE,
            )
        except Exception:
            pass

    def is_edit_focused(hwnd):
        try:
            tid = user32.GetWindowThreadProcessId(hwnd, None)
            if not tid:
                return False
            gti = GUITHREADINFO()
            gti.cbSize = ctypes.sizeof(GUITHREADINFO)
            if not user32.GetGUIThreadInfo(tid, ctypes.byref(gti)):
                return False
            fh = gti.hwndFocus or gti.hwndCaret
            if not fh:
                return False
            buf = ctypes.create_unicode_buffer(128)
            user32.GetClassNameW(fh, buf, 128)
            cls = (buf.value or "").lower()
            return ("edit" in cls) or ("richedit" in cls) or ("textbox" in cls)
        except Exception:
            return False

    def stdin_loop():
        try:
            for raw in sys.stdin:
                cmd = raw.strip().lower()
                if not cmd:
                    continue
                if cmd == "close":
                    h = state["hwnd"] or find_plugin_hwnd()
                    if h:
                        user32.PostMessageW(h, WM_CLOSE, 0, 0)
                    break
                elif cmd == "pin:1":
                    h = state["hwnd"] or find_plugin_hwnd()
                    if h:
                        apply_pin(h, True)
                elif cmd == "pin:0":
                    h = state["hwnd"] or find_plugin_hwnd()
                    if h:
                        apply_pin(h, False)
        except Exception:
            pass

    def hook_thread():
        # 等待 JUCE 创建并显示原厂插件窗口
        deadline = time.time() + 10.0
        hwnd = 0
        while not stop_evt.is_set() and time.time() < deadline:
            hwnd = find_plugin_hwnd()
            if hwnd:
                break
            time.sleep(0.04)
        if not hwnd or stop_evt.is_set():
            return
        state["hwnd"] = hwnd
        state["hook_tid"] = kernel32.GetCurrentThreadId()

        if owner_hwnd:
            try:
                SetWindowLongPtr(hwnd, GWLP_HWNDPARENT, int(owner_hwnd))
            except Exception:
                pass
        if initial_pinned:
            apply_pin(hwnd, True)

        HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)

        def ll_proc(nCode, wParam, lParam):
            try:
                if nCode >= 0 and wParam in (WM_KEYDOWN, WM_SYSKEYDOWN):
                    fg = user32.GetForegroundWindow()
                    cur_h = state["hwnd"]
                    if cur_h and (fg == cur_h or user32.GetAncestor(fg, 2) == cur_h):
                        kb = ctypes.cast(lParam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                        vk = int(kb.vkCode)
                        ctrl = bool(user32.GetAsyncKeyState(0x11) & 0x8000)
                        shift = bool(user32.GetAsyncKeyState(0x10) & 0x8000)
                        alt = bool(user32.GetAsyncKeyState(0x12) & 0x8000)
                        if not is_edit_focused(cur_h):
                            action = None
                            if vk == 0x20 and not ctrl and not shift and not alt:
                                action = "play-toggle"
                            elif vk == 0x26 and not ctrl and not shift and not alt:
                                action = "prev-track"
                            elif vk == 0x28 and not ctrl and not shift and not alt:
                                action = "next-track"
                            elif vk == 0x4C and ctrl and not shift and not alt:
                                action = "loop-toggle"
                            elif vk == 0x42 and ctrl and shift and not alt:
                                action = "fx-bypass"
                            if action:
                                emit({"event": "hotkey", "action": action})
                                return 1
            except Exception:
                pass
            return CallNextHookEx(None, nCode, wParam, lParam)

        cb = HOOKPROC(ll_proc)
        hhook = user32.SetWindowsHookExW(WH_KEYBOARD_LL, cb, None, 0)
        if not hhook:
            return
        try:
            msg = wintypes.MSG()
            while not stop_evt.is_set() and user32.GetMessageW(ctypes.byref(msg), None, 0, 0) > 0:
                user32.TranslateMessage(ctypes.byref(msg))
                user32.DispatchMessageW(ctypes.byref(msg))
        finally:
            try:
                user32.UnhookWindowsHookEx(hhook)
            except Exception:
                pass

    # 3.5.0 Windows 下由主进程 SbVstHelperV2 接管窗口与 stdin 控制，避免双线程争抢 sys.stdin
    t_hk = threading.Thread(target=hook_thread, daemon=True)
    t_hk.start()

    def cleanup():
        stop_evt.set()
        tid = state.get("hook_tid")
        if tid:
            try:
                user32.PostThreadMessageW(tid, WM_QUIT, 0, 0)
            except Exception:
                pass

    return cleanup


def start_live_audio_bridge(plugin, job):
    """3.5.0 原厂 VST3 实时边听边改音频流桥接（零 socket / 零 ctypes / 零第三方音频库）：
    直接复用 stdin（控制 JSON 行）与 stdout（live_pcm base64 块）管道，兼容最精简的嵌入式 pyrt。
    与 plugin.show_editor() 并行运行，按 2048-sample 块实时过插件处理并回传 Electron Web Audio 播放。
    """
    import base64
    import os
    import threading
    import time
    import numpy as np
    from pedalboard.io import AudioFile

    target_sr = int(job.get("targetSampleRate") or 48000)
    if target_sr < 8000 or target_sr > 192000:
        target_sr = 48000
    block_size = 2048

    stop_evt = threading.Event()
    lock = threading.Lock()
    state = {
        "audio": None,       # shape (2, N) float32 at target_sr
        "wav_path": None,    # 当前加载的源 WAV 路径（用于关窗直接渲染）
        "total": 0,
        "pos": 0,
        "playing": bool(job.get("initPlaying", False)),
        "loop": bool(job.get("initLoop", False)),
        "wet_dry": max(0.0, min(1.0, float(job.get("wetDry", 1.0)))),
        "bypass": bool(job.get("initBypass", False)),
        "skip_render": False,
        "clip_start": 0,
        "clip_end": 0,
        "need_reset": True,
    }

    def load_wav_stereo(wav_path):
        if not wav_path or not os.path.isfile(wav_path):
            return None
        try:
            with AudioFile(wav_path) as f:
                sr = int(f.samplerate or target_sr)
                data = f.read(f.frames)
        except Exception:
            return None
        if data is None or data.size == 0:
            return None
        arr = np.asarray(data, dtype=np.float32)
        if arr.ndim == 1:
            arr = np.stack([arr, arr], axis=0)
        elif arr.shape[0] == 1:
            arr = np.vstack([arr, arr])
        elif arr.shape[0] > 2:
            arr = arr[:2, :]
        if sr != target_sr and arr.shape[1] > 1:
            n_src = arr.shape[1]
            n_dst = max(1, int(round(n_src * (target_sr / float(sr)))))
            x_old = np.linspace(0.0, 1.0, n_src, dtype=np.float64)
            x_new = np.linspace(0.0, 1.0, n_dst, dtype=np.float64)
            l_ch = np.interp(x_new, x_old, arr[0]).astype(np.float32)
            r_ch = np.interp(x_new, x_old, arr[1]).astype(np.float32)
            arr = np.vstack([l_ch, r_ch])
        return np.ascontiguousarray(arr, dtype=np.float32)

    def apply_load(wav_path, pos_sec=0.0, playing=None, loop=None, clip_start=0.0, clip_end=0.0):
        arr = load_wav_stereo(wav_path)
        with lock:
            state["audio"] = arr
            state["wav_path"] = wav_path if arr is not None else None
            n = int(arr.shape[1]) if arr is not None else 0
            state["total"] = n
            cs = max(0, min(n, int(round(float(clip_start or 0.0) * target_sr))))
            ce = max(0, min(n, int(round(float(clip_end or 0.0) * target_sr))))
            if ce <= cs:
                cs, ce = 0, n
            state["clip_start"] = cs
            state["clip_end"] = ce
            p = max(cs, min(max(cs, ce - 1), int(round(float(pos_sec or 0.0) * target_sr)))) if n > 0 else 0
            state["pos"] = p
            if playing is not None:
                state["playing"] = bool(playing)
            if loop is not None:
                state["loop"] = bool(loop)
            state["need_reset"] = True

    if job.get("in"):
        apply_load(
            job.get("in"),
            pos_sec=float(job.get("initPos") or 0.0),
            playing=bool(job.get("initPlaying", False)),
            loop=bool(job.get("initLoop", False)),
            clip_start=float(job.get("clipStart") or 0.0),
            clip_end=float(job.get("clipEnd") or 0.0),
        )

    def handle_cmd(msg):
        cmd = str(msg.get("cmd") or "").lower()
        if cmd == "load":
            apply_load(
                msg.get("path"),
                pos_sec=msg.get("pos", 0.0),
                playing=msg.get("playing", None),
                loop=msg.get("loop", None),
                clip_start=msg.get("clipStart", 0.0),
                clip_end=msg.get("clipEnd", 0.0),
            )
        elif cmd == "play":
            with lock:
                if "pos" in msg and msg["pos"] is not None:
                    n = state["total"]
                    cs, ce = state["clip_start"], state["clip_end"] or n
                    p = int(round(float(msg["pos"]) * target_sr))
                    state["pos"] = max(cs, min(max(cs, ce - 1), p)) if n > 0 else 0
                if "loop" in msg and msg["loop"] is not None:
                    state["loop"] = bool(msg["loop"])
                state["playing"] = True
        elif cmd == "pause":
            with lock:
                state["playing"] = False
        elif cmd == "stop":
            with lock:
                state["playing"] = False
                state["pos"] = state["clip_start"]
                state["need_reset"] = True
        elif cmd == "seek":
            with lock:
                n = state["total"]
                cs, ce = state["clip_start"], state["clip_end"] or n
                p = int(round(float(msg.get("pos") or 0.0) * target_sr))
                state["pos"] = max(cs, min(max(cs, ce - 1), p)) if n > 0 else 0
                state["need_reset"] = True
        elif cmd == "mix":
            with lock:
                if "wetDry" in msg and msg["wetDry"] is not None:
                    state["wet_dry"] = max(0.0, min(1.0, float(msg["wetDry"])))
                if "bypass" in msg and msg["bypass"] is not None:
                    state["bypass"] = bool(msg["bypass"])
        elif cmd == "loop":
            with lock:
                state["loop"] = bool(msg.get("loop", False))
        elif cmd == "skip_render":
            with lock:
                state["skip_render"] = True
                state["playing"] = False
        elif cmd == "clip":
            with lock:
                n = state["total"]
                cs = max(0, min(n, int(round(float(msg.get("clipStart") or 0.0) * target_sr))))
                ce = max(0, min(n, int(round(float(msg.get("clipEnd") or 0.0) * target_sr))))
                if ce <= cs:
                    cs, ce = 0, n
                state["clip_start"] = cs
                state["clip_end"] = ce
                if state["pos"] < cs or state["pos"] >= ce:
                    state["pos"] = cs

    def stdin_cmd_loop():
        try:
            for raw in sys.stdin:
                if stop_evt.is_set():
                    break
                s = raw.strip()
                if not s or not s.startswith("{"):
                    continue
                try:
                    handle_cmd(json.loads(s))
                except Exception:
                    pass
        except Exception:
            pass

    def audio_loop():
        block_dur = block_size / float(target_sr)
        next_t = time.perf_counter()
        while not stop_evt.is_set():
            with lock:
                playing = state["playing"]
                arr = state["audio"]
                n = state["total"]
                cs = state["clip_start"]
                ce = state["clip_end"] or n
                pos = state["pos"]
                loop_on = state["loop"]
                wet_dry = state["wet_dry"]
                bypass = state["bypass"]
                need_reset = state["need_reset"]
                state["need_reset"] = False

            if not playing or arr is None or n <= 0 or ce <= cs:
                next_t = time.perf_counter()
                time.sleep(0.012)
                continue

            dry = np.zeros((2, block_size), dtype=np.float32)
            filled = 0
            cur = pos
            ended = False
            while filled < block_size:
                if cur >= ce:
                    if loop_on:
                        cur = cs
                    else:
                        ended = True
                        break
                take = min(block_size - filled, ce - cur)
                dry[:, filled:filled + take] = arr[:, cur:cur + take]
                filled += take
                cur += take

            with lock:
                if state["pos"] == pos and state["audio"] is arr:
                    if ended:
                        state["pos"] = cs
                        state["playing"] = False
                    else:
                        state["pos"] = cur

            try:
                if bypass:
                    out = dry
                else:
                    if need_reset:
                        try:
                            plugin.reset()
                        except Exception:
                            pass
                    wet = plugin.process(dry, target_sr, reset=False)
                    wet = np.asarray(wet, dtype=np.float32)
                    if wet.ndim == 1:
                        wet = np.stack([wet, wet], axis=0)
                    elif wet.shape[0] == 1:
                        wet = np.vstack([wet, wet])
                    elif wet.shape[0] > 2:
                        wet = wet[:2, :]
                    if wet.shape[1] != block_size:
                        tmp = np.zeros((2, block_size), dtype=np.float32)
                        m = min(block_size, wet.shape[1])
                        tmp[:, :m] = wet[:, :m]
                        wet = tmp
                    if wet_dry >= 0.999:
                        out = wet
                    elif wet_dry <= 0.001:
                        out = dry
                    else:
                        out = dry * (1.0 - wet_dry) + wet * wet_dry
                out = np.clip(out, -4.0, 4.0)
                inter = np.empty(block_size * 2, dtype=np.float32)
                inter[0::2] = out[0]
                inter[1::2] = out[1]
                pos_sec = (cs if ended else cur) / float(target_sr)
                emit({
                    "event": "live_pcm",
                    "pos": pos_sec,
                    "frames": block_size,
                    "sr": target_sr,
                    "b64": base64.b64encode(inter.tobytes()).decode("ascii"),
                })
                if ended:
                    emit({"event": "live_ended"})
            except Exception:
                time.sleep(0.02)
                continue

            now = time.perf_counter()
            next_t += block_dur
            if next_t < now - block_dur * 2.0:
                next_t = now
            wait = next_t - now
            if wait > 0.002:
                time.sleep(wait)

    t_in = threading.Thread(target=stdin_cmd_loop, daemon=True)
    t_aud = threading.Thread(target=audio_loop, daemon=True)
    t_in.start()
    t_aud.start()
    emit({"event": "live_ready", "sr": target_sr})

    def stop_live():
        stop_evt.set()
        try:
            t_aud.join(timeout=0.6)
        except Exception:
            pass
        with lock:
            return {
                "wav_path": state["wav_path"],
                "wet_dry": state["wet_dry"],
                "bypass": state["bypass"],
                "skip_render": state["skip_render"],
            }

    return stop_live


def load_board(plugin_path, param_values, plugin_name=None, raw_state_b64=None, apply_params=True):
    import base64
    from pedalboard import Pedalboard
    import pedalboard

    # 壳插件（比如 Waves WaveShell）一个 .vst3 里装了好几百个，必须指定具体哪一个
    if plugin_name:
        plugin = pedalboard.load_plugin(plugin_path, plugin_name=plugin_name)
    else:
        plugin = pedalboard.load_plugin(plugin_path)
    if raw_state_b64:
        try:
            plugin.raw_state = base64.b64decode(raw_state_b64)
        except Exception:
            pass
    if param_values and (apply_params or not raw_state_b64):
        for name, value in param_values.items():
            try:
                setattr(plugin, name, float(value))
            except Exception:
                pass
    if getattr(plugin, "is_instrument", False) and not getattr(plugin, "is_effect", False):
        raise ValueError("INSTRUMENT_PLUGIN")
    try:
        board = Pedalboard([plugin])
    except Exception as exc:
        if "instrument plugin" in str(exc).lower():
            raise ValueError("INSTRUMENT_PLUGIN")
        raise
    return board, plugin


def describe(plugin):
    params = []
    for name in getattr(plugin, "parameters", {}).keys():
        api = plugin.parameters[name]
        item = {"name": name}
        try:
            item["value"] = float(getattr(plugin, name))
        except Exception:
            item["value"] = None
        for attr in ("min_value", "max_value"):
            try:
                item[attr] = float(getattr(api, attr))
            except Exception:
                pass
        try:
            item["label"] = str(api.label)
        except Exception:
            pass
        try:
            item["is_discrete"] = bool(api.is_discrete) if hasattr(api, "is_discrete") else False
        except Exception:
            pass
        params.append(item)
    return params


def main():
    job_path = None
    for i, arg in enumerate(sys.argv):
        if arg == "--job" and i + 1 < len(sys.argv):
            job_path = sys.argv[i + 1]
    if not job_path:
        emit({"ok": False, "error": "缺少 --job 参数"})
        return 2

    with open(job_path, "r", encoding="utf-8") as fh:
        job = json.load(fh)

    plugin_path = job.get("plugin")
    if not plugin_path:
        emit({"ok": False, "error": "缺少 plugin 路径"})
        return 2

    # 3.5.0 names 模式必须在 load_board 之前执行，否则 WaveShell 多插件壳会因缺少 plugin_name 直接抛错
    if job.get("mode") == "names":
        from pedalboard import VST3Plugin

        try:
            names = VST3Plugin.get_plugin_names_for_file(plugin_path)
            emit({"ok": True, "names": names})
        except Exception as exc:
            emit({"ok": False, "error": "\u8bfb\u53d6\u58f3\u63d2\u4ef6\u5b50\u63d2\u4ef6\u5931\u8d25\uff1a%s" % exc})
            return 4
        return 0

    try:
        board, plugin = load_board(
            plugin_path,
            job.get("paramValues") or {},
            job.get("pluginName") or None,
            job.get("rawStateBase64") or None,
            bool(job.get("applyParamValues", not bool(job.get("rawStateBase64")))),
        )
    except Exception as exc:
        msg = str(exc)
        low_path = str(job.get("plugin") or "").lower()
        if msg == "INSTRUMENT_PLUGIN" or "instrument plugin" in msg.lower():
            emit({
                "ok": False,
                "isInstrument": True,
                "error": "该插件为虚拟乐器/合成器（不接受音频输入），无法作为音频效果器使用，已自动从效果器列表隐藏",
                "stage": "load",
            })
            return 3
        if "waveshell" in low_path and not job.get("pluginName"):
            emit({
                "ok": False,
                "error": "这是 Waves 壳插件，请先点「列子插件」选择具体效果器（如 CLA-76 / H-Delay）后再打开",
                "stage": "load",
            })
            return 3
        if ("unsupported plugin format or scan failure" in msg.lower()) and (
            "(x86)" in low_path or "synth" in low_path or "instrument" in low_path
        ):
            msg = "该插件可能是 32 位插件或乐器/合成器插件，64 位效果器槽仅支持 64 位效果类 VST3（原始报错：%s）" % msg
        emit({"ok": False, "error": "加载插件失败：%s" % msg, "stage": "load"})
        return 3

    if job.get("mode") == "params":
        try:
            emit({
                "ok": True,
                "name": getattr(plugin, "name", ""),
                "params": describe(plugin),
            })
        except Exception as exc:
            emit({"ok": False, "error": "读取参数失败：%s" % exc, "stage": "params"})
            return 4
        return 0

    if job.get("mode") == "editor":
        import base64
        import os
        import time

        cleanup_helper = None
        stop_live = None
        live_snap = None
        try:
            if not hasattr(plugin, "show_editor"):
                emit({"ok": False, "error": "该插件格式暂不支持弹出原厂界面", "stage": "editor"})
                return 4
            cleanup_helper = start_win32_editor_helper(
                owner_hwnd=int(job.get("ownerHwnd") or 0),
                initial_pinned=bool(job.get("pinned", False)),
            )
            if job.get("liveAudio"):
                stop_live = start_live_audio_bridge(plugin, job)
            plugin.show_editor()
            # 3.5.0 立即通知主进程：原厂窗口已正常关闭，即将进入离线直渲（避免被关窗短超时误杀）
            emit({"event": "editor_closed"})
            if stop_live:
                try:
                    live_snap = stop_live()
                except Exception:
                    live_snap = None
                stop_live = None
            raw_b64 = ""
            try:
                raw_bytes = getattr(plugin, "raw_state", None)
                if raw_bytes:
                    raw_b64 = base64.b64encode(bytes(raw_bytes)).decode("ascii")
            except Exception:
                raw_b64 = ""

            # 3.5.0 直接使用刚刚调好的内存中活体原厂插件实例渲染音频（绝不经过参数快调二次覆盖！）
            rendered_path = ""
            rendered_bytes = 0
            render_err = ""
            src_wav = (live_snap and live_snap.get("wav_path")) or job.get("in") or ""
            final_wet_dry = float(live_snap["wet_dry"]) if (live_snap and "wet_dry" in live_snap) else float(job.get("wetDry", 1.0))
            final_bypass = bool(live_snap["bypass"]) if (live_snap and "bypass" in live_snap) else bool(job.get("initBypass", False))
            skip_render = bool(live_snap and live_snap.get("skip_render"))
            out_dir = job.get("renderOutDir") or ""
            if out_dir and src_wav and os.path.isfile(src_wav) and not final_bypass and not skip_render:
                try:
                    import numpy as np
                    from pedalboard.io import AudioFile

                    os.makedirs(out_dir, exist_ok=True)
                    base_name = os.path.splitext(os.path.basename(src_wav))[0][:48]
                    plug_tag = "".join(c if c.isalnum() or c in " -_." else "_" for c in str(getattr(plugin, "name", None) or job.get("pluginName") or "vst"))[:32].strip() or "vst"
                    dest = os.path.join(out_dir, "%s (vst %s %d).wav" % (base_name, plug_tag, int(time.time() * 1000) % 10000000))

                    with AudioFile(src_wav) as f:
                        sr = f.samplerate
                        audio = f.read(f.frames)
                    if audio.ndim == 2 and audio.shape[0] == 1:
                        audio = np.repeat(audio, 2, axis=0)
                    tail = float(job.get("tailSeconds", 0.6) or 0.0)
                    if tail > 0:
                        pad = np.zeros((audio.shape[0], int(sr * tail)), dtype=audio.dtype)
                        audio = np.concatenate([audio, pad], axis=1)
                    try:
                        plugin.reset()
                    except Exception:
                        pass
                    out = board(audio, sr)
                    wd = max(0.0, min(1.0, final_wet_dry))
                    if wd < 0.999 and out.shape == audio.shape:
                        out = (out * wd + audio * (1.0 - wd)).astype(out.dtype, copy=False)
                    with AudioFile(dest, "w", sr, out.shape[0]) as f:
                        f.write(out)
                    st_sz = os.path.getsize(dest)
                    if st_sz > 44:
                        rendered_path = dest
                        rendered_bytes = st_sz - 44
                except Exception as r_exc:
                    render_err = str(r_exc)

            emit({
                "ok": True,
                "name": getattr(plugin, "name", ""),
                "rawStateBase64": raw_b64,
                "renderedPath": rendered_path,
                "renderedBytes": rendered_bytes,
                "renderError": render_err,
                "wetDry": final_wet_dry,
                "bypass": final_bypass,
            })
        except Exception as exc:
            emit({"ok": False, "error": "打开原厂界面失败：%s" % exc, "stage": "editor"})
            return 4
        finally:
            if stop_live:
                try:
                    stop_live()
                except Exception:
                    pass
            if cleanup_helper:
                try:
                    cleanup_helper()
                except Exception:
                    pass
        return 0

    try:
        import numpy as np
        from pedalboard.io import AudioFile

        with AudioFile(job["in"]) as f:
            sr = f.samplerate
            audio = f.read(f.frames)

        # 很多效果器（比如 CLA-76 Stereo）只接立体声，单声道料先复制一份
        if audio.ndim == 2 and audio.shape[0] == 1:
            audio = np.repeat(audio, 2, axis=0)

        tail = float(job.get("tailSeconds") or 0.0)
        if tail > 0:
            pad = np.zeros((audio.shape[0], int(sr * tail)), dtype=audio.dtype)
            audio = np.concatenate([audio, pad], axis=1)

        out = board(audio, sr)
        wet_dry = float(job.get("wetDry", 1.0))
        if wet_dry < 0.0:
            wet_dry = 0.0
        elif wet_dry > 1.0:
            wet_dry = 1.0
        if wet_dry < 0.999 and out.shape == audio.shape:
            out = (out * wet_dry + audio * (1.0 - wet_dry)).astype(out.dtype, copy=False)

        with AudioFile(job["out"], "w", sr, out.shape[0]) as f:
            f.write(out)

        emit({"ok": True, "out": job["out"], "samplerate": sr, "frames": int(out.shape[1])})
        return 0
    except Exception as exc:
        detail = traceback.format_exc(limit=3).splitlines()[-1]
        emit({"ok": False, "error": "渲染失败：%s" % exc, "detail": detail, "stage": "render"})
        return 5


if __name__ == "__main__":
    import os

    # 部分 VST3 在解释器退出时会崩（返回 0xC0000005），这里直接硬退出
    code = main()
    sys.stdout.flush()
    sys.stderr.flush()
    os._exit(code if isinstance(code, int) else 0)
