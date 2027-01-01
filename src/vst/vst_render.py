# -*- coding: utf-8 -*-
"""SoundBin 的 VST3 实时/离线宿主与原生流式烘焙器（v3.7 Phase 2 加固版）。

由 Electron 主进程以 sidecar 方式调用：

    python.exe vst_render.py --job "<json 文件路径>"

核心安全与架构特性（P0-8 + 2.2 统一离线烘焙）：
1. 入口首行底层 C 级 FD 1 隔离（os.dup(1) + os.dup2(2, 1)），所有协议 JSON 仅写独立
   _PROTO_STREAM，彻底杜绝 Waves / iZotope / JUCE 等 C++ 插件向 stdout 打印日志粘连 JSON；
2. 监听 stdin EOF 与管道断开（BrokenPipeError），父进程被杀或退出时立即置位 stop_evt、
   关闭原厂窗口并在安全兜底时间内强制退出，彻底杜绝永生僵尸进程；
3. 独占 plugin_lock + 音频线程彻底 join 确认后才抓取 raw_state / 执行关窗渲染，彻底消除
   0xC0000005 并发 C++ 崩溃；支持开窗状态下通过 snapshot_render / get_state 在同一音频线程
   串行抓取活体状态与实时渲染（无需关窗即可秒拖 DAW）；
4. 补全 64 位 Win32 API 签名（wintypes.HWND），并与主进程 SbVstHelperV2 统一协调钩子，
   结合光标/输入法/近期打字检测确保 JUCE 自绘输入框内不吞空格键；
5. 全格式转码（transcode）、多声道无损直通/立体声分组流式 VST3 渲染（完整保留 5.0/5.1/7.1/
   Ambisonics 声道数）以及突破 480s/120MB 天花板的原生分块流式烘焙管线（bake_stream）。
"""
import os
import sys

# ===========================================================================
# P0-8: 底层 C 级 FD 1 隔离（必须在导入任何第三方 C++ 扩展/VST3 前执行）
# ===========================================================================
_PROTO_STREAM = None
try:
    _proto_fd = os.dup(1)
    os.dup2(2, 1)
    _PROTO_STREAM = os.fdopen(_proto_fd, "w", encoding="utf-8", errors="replace", buffering=1)
    sys.stdout = sys.stderr
except Exception:
    try:
        sys.stdout.reconfigure(encoding="utf-8", errors="replace")
    except Exception:
        pass
    _PROTO_STREAM = sys.stdout

import base64
import json
import math
import tempfile
import threading
import time
import traceback

_EMIT_LOCK = threading.Lock()
_PIPE_BROKEN = threading.Event()
_PARENT_GONE_CALLBACKS = []


def register_parent_gone(cb):
    if callable(cb):
        _PARENT_GONE_CALLBACKS.append(cb)


def _trigger_parent_gone():
    if _PIPE_BROKEN.is_set():
        return
    _PIPE_BROKEN.set()
    for cb in list(_PARENT_GONE_CALLBACKS):
        try:
            cb()
        except Exception:
            pass


def emit(payload, raise_on_broken=False):
    if _PIPE_BROKEN.is_set():
        if raise_on_broken:
            raise BrokenPipeError("protocol pipe already closed")
        return False
    line = json.dumps(payload, ensure_ascii=False) + "\n"
    try:
        with _EMIT_LOCK:
            _PROTO_STREAM.write(line)
            _PROTO_STREAM.flush()
        return True
    except (BrokenPipeError, OSError, ValueError):
        _trigger_parent_gone()
        if raise_on_broken:
            raise BrokenPipeError("protocol pipe broken")
        return False


def _flush_proto_and_exit(code):
    # 若父进程管道已断/正在紧急退出，严禁阻塞在 _EMIT_LOCK 或满载的 stdout 管道上，防止死锁成僵尸进程
    if not _PIPE_BROKEN.is_set():
        acquired = False
        try:
            acquired = _EMIT_LOCK.acquire(timeout=0.15)
            if acquired:
                _PROTO_STREAM.flush()
        except Exception:
            pass
        finally:
            if acquired:
                try:
                    _EMIT_LOCK.release()
                except Exception:
                    pass
    os._exit(code if isinstance(code, int) else 0)


# ===========================================================================
# Win32 原厂插件窗口与键盘钩子辅助（仅在无外部 SbVstHelperV2 时安装钩子）
# ===========================================================================
def start_win32_editor_helper(owner_hwnd=0, initial_pinned=False, enable_hook=True):
    """Windows 原厂窗口助手：
    - 显式声明 64 位 wintypes.HWND/WPARAM/LPARAM 签名，彻底消除 64 位句柄截断；
    - 当 Electron 主进程 SbVstHelperV2 接管时 (enable_hook=False)，不重复安装全局钩子，
      仅提供安全 close_window() 供 stdin EOF 紧急唤醒退出；
    - 识别 Win32 Edit/Caret/IME/I-Beam 光标及近期打字突发窗口，确保 JUCE 自绘输入框不吞空格。
    """
    if sys.platform != "win32":
        return None
    try:
        import ctypes
        from ctypes import wintypes
    except Exception:
        return None

    stop_evt = threading.Event()
    state = {"hwnd": 0, "hook_tid": 0, "last_typing_ts": 0.0}
    try:
        user32 = ctypes.windll.user32
        kernel32 = ctypes.windll.kernel32
        try:
            imm32 = ctypes.windll.imm32
        except Exception:
            imm32 = None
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
    GUI_CARETBLINKING = 0x0001
    IDC_IBEAM = 32513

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

    class CURSORINFO(ctypes.Structure):
        _fields_ = [
            ("cbSize", wintypes.DWORD),
            ("flags", wintypes.DWORD),
            ("hCursor", wintypes.HANDLE),
            ("ptScreenPos", wintypes.POINT),
        ]

    # 显式绑定全部 64 位 Win32 函数签名，防止指针/HWND 被按 32 位 c_int 截断
    try:
        SetWindowLongPtr = user32.SetWindowLongPtrW
    except AttributeError:
        SetWindowLongPtr = user32.SetWindowLongW
    SetWindowLongPtr.argtypes = [wintypes.HWND, ctypes.c_int, ctypes.c_size_t]
    SetWindowLongPtr.restype = ctypes.c_size_t

    user32.GetForegroundWindow.argtypes = []
    user32.GetForegroundWindow.restype = wintypes.HWND
    user32.GetAncestor.argtypes = [wintypes.HWND, wintypes.UINT]
    user32.GetAncestor.restype = wintypes.HWND
    user32.IsWindowVisible.argtypes = [wintypes.HWND]
    user32.IsWindowVisible.restype = wintypes.BOOL
    user32.GetWindowThreadProcessId.argtypes = [wintypes.HWND, ctypes.POINTER(wintypes.DWORD)]
    user32.GetWindowThreadProcessId.restype = wintypes.DWORD
    user32.GetGUIThreadInfo.argtypes = [wintypes.DWORD, ctypes.POINTER(GUITHREADINFO)]
    user32.GetGUIThreadInfo.restype = wintypes.BOOL
    user32.GetClassNameW.argtypes = [wintypes.HWND, wintypes.LPWSTR, ctypes.c_int]
    user32.GetClassNameW.restype = ctypes.c_int
    user32.PostMessageW.argtypes = [wintypes.HWND, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostMessageW.restype = wintypes.BOOL
    user32.PostThreadMessageW.argtypes = [wintypes.DWORD, wintypes.UINT, wintypes.WPARAM, wintypes.LPARAM]
    user32.PostThreadMessageW.restype = wintypes.BOOL
    user32.SetWindowPos.argtypes = [
        wintypes.HWND, wintypes.HWND, ctypes.c_int, ctypes.c_int, ctypes.c_int, ctypes.c_int, wintypes.UINT
    ]
    user32.SetWindowPos.restype = wintypes.BOOL
    user32.GetAsyncKeyState.argtypes = [ctypes.c_int]
    user32.GetAsyncKeyState.restype = ctypes.c_short
    user32.GetCursorInfo.argtypes = [ctypes.POINTER(CURSORINFO)]
    user32.GetCursorInfo.restype = wintypes.BOOL
    user32.LoadCursorW.argtypes = [wintypes.HINSTANCE, ctypes.c_void_p]
    user32.LoadCursorW.restype = wintypes.HANDLE
    user32.CallNextHookEx.argtypes = [wintypes.HHOOK, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM]
    user32.CallNextHookEx.restype = ctypes.c_ssize_t
    if imm32 is not None:
        try:
            imm32.ImmGetContext.argtypes = [wintypes.HWND]
            imm32.ImmGetContext.restype = wintypes.HANDLE
            imm32.ImmGetOpenStatus.argtypes = [wintypes.HANDLE]
            imm32.ImmGetOpenStatus.restype = wintypes.BOOL
            imm32.ImmReleaseContext.argtypes = [wintypes.HWND, wintypes.HANDLE]
            imm32.ImmReleaseContext.restype = wintypes.BOOL
        except Exception:
            imm32 = None

    ibeam_handle = None
    try:
        ibeam_handle = user32.LoadCursorW(None, ctypes.c_void_p(IDC_IBEAM))
    except Exception:
        ibeam_handle = None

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

    def close_plugin_window():
        try:
            h = state["hwnd"] or find_plugin_hwnd()
            if h:
                user32.PostMessageW(h, WM_CLOSE, 0, 0)
        except Exception:
            pass

    def is_typing_vk(vk, ctrl, alt):
        if alt:
            return False
        if ctrl:
            return vk in (0x56, 0x41, 0x58)  # Ctrl+V / Ctrl+A / Ctrl+X
        if 0x30 <= vk <= 0x39 or 0x41 <= vk <= 0x5A:
            return True
        if 0x60 <= vk <= 0x6F:  # Numpad
            return True
        if vk in (0x08, 0x2E, 0xBA, 0xBB, 0xBC, 0xBD, 0xBE, 0xBF, 0xC0, 0xDB, 0xDC, 0xDD, 0xDE):
            return True
        return False

    def is_edit_focused(hwnd):
        try:
            if (time.monotonic() - state["last_typing_ts"]) < 2.8:
                return True
            tid = user32.GetWindowThreadProcessId(hwnd, None)
            if tid:
                gti = GUITHREADINFO()
                gti.cbSize = ctypes.sizeof(GUITHREADINFO)
                if user32.GetGUIThreadInfo(tid, ctypes.byref(gti)):
                    if gti.hwndCaret or (gti.flags & GUI_CARETBLINKING):
                        return True
                    rc = gti.rcCaret
                    if (rc.right - rc.left) > 0 or (rc.bottom - rc.top) > 0:
                        return True
                    fh = gti.hwndFocus or gti.hwndCaret
                    if fh:
                        buf = ctypes.create_unicode_buffer(128)
                        user32.GetClassNameW(fh, buf, 128)
                        cls = (buf.value or "").lower()
                        if ("edit" in cls) or ("richedit" in cls) or ("textbox" in cls):
                            return True
            if imm32 is not None:
                fg = user32.GetForegroundWindow()
                if fg:
                    himc = imm32.ImmGetContext(fg)
                    if himc:
                        try:
                            if imm32.ImmGetOpenStatus(himc):
                                return True
                        finally:
                            imm32.ImmReleaseContext(fg, himc)
            if ibeam_handle:
                ci = CURSORINFO()
                ci.cbSize = ctypes.sizeof(CURSORINFO)
                if user32.GetCursorInfo(ctypes.byref(ci)) and (ci.flags & 1) and ci.hCursor == ibeam_handle:
                    return True
            return False
        except Exception:
            return False

    def hook_thread():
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

        if not enable_hook:
            return

        HOOKPROC = ctypes.WINFUNCTYPE(ctypes.c_ssize_t, ctypes.c_int, wintypes.WPARAM, wintypes.LPARAM)

        def ll_proc(nCode, wParam, lParam):
            try:
                if nCode >= 0 and wParam in (WM_KEYDOWN, WM_SYSKEYDOWN):
                    fg = user32.GetForegroundWindow()
                    cur_h = state["hwnd"]
                    if cur_h and fg and (fg == cur_h or user32.GetAncestor(fg, 2) == cur_h):
                        kb = ctypes.cast(lParam, ctypes.POINTER(KBDLLHOOKSTRUCT)).contents
                        vk = int(kb.vkCode)
                        ctrl = bool(user32.GetAsyncKeyState(0x11) & 0x8000)
                        shift = bool(user32.GetAsyncKeyState(0x10) & 0x8000)
                        alt = bool(user32.GetAsyncKeyState(0x12) & 0x8000)
                        if is_typing_vk(vk, ctrl, alt):
                            state["last_typing_ts"] = time.monotonic()
                        elif not is_edit_focused(cur_h):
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
            return user32.CallNextHookEx(None, nCode, wParam, lParam)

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

    if enable_hook:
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

    return {"cleanup": cleanup, "close_window": close_plugin_window, "apply_pin": lambda on: apply_pin(state["hwnd"] or find_plugin_hwnd(), on)}


# ===========================================================================
# 多声道流式 VST3 渲染 & 原生分块流式烘焙核心（突破 480s / 120MB 天花板）
# ===========================================================================
def _atomic_write_path(dest_path):
    parent = os.path.dirname(os.path.abspath(dest_path))
    os.makedirs(parent, exist_ok=True)
    return "%s.tmp.%d.%d.wav" % (dest_path, os.getpid(), int(time.time() * 1000) % 1000000)


def _open_audio_reader(in_path, target_sr=0):
    from pedalboard.io import AudioFile

    f = AudioFile(in_path)
    sr = int(f.samplerate or 48000)
    if target_sr and int(target_sr) > 0 and int(target_sr) != sr:
        return f.resampled_to(int(target_sr)), int(target_sr), int(f.num_channels)
    return f, sr, int(f.num_channels)


def _mix_wet_dry(dry, wet, wet_dry):
    if wet_dry >= 0.999:
        return wet
    if wet_dry <= 0.001:
        return dry
    if wet.shape == dry.shape:
        return (wet * wet_dry + dry * (1.0 - wet_dry)).astype(dry.dtype, copy=False)
    return wet


def _normalize_chunk_shape(arr, expect_ch, expect_frames):
    import numpy as np

    a = np.asarray(arr, dtype=np.float32)
    if a.ndim == 1:
        a = a[np.newaxis, :]
    if a.shape[0] < expect_ch:
        if a.shape[0] == 1:
            a = np.repeat(a, expect_ch, axis=0)
        else:
            pad_c = np.zeros((expect_ch - a.shape[0], a.shape[1]), dtype=np.float32)
            a = np.vstack([a, pad_c])
    elif a.shape[0] > expect_ch:
        a = a[:expect_ch, :]
    if a.shape[1] != expect_frames:
        tmp = np.zeros((expect_ch, expect_frames), dtype=np.float32)
        m = min(expect_frames, a.shape[1])
        tmp[:, :m] = a[:, :m]
        a = tmp
    return a


def _process_stream_direct(board, plugin, reader, total_frames, sr, in_ch, out_ch, tail_frames, wet_dry, writer, chunk_size=65536):
    """尝试直接按完整声道数流式过插件；单声道且 out_ch==2 时自动复制至立体声。"""
    import numpy as np

    try:
        plugin.reset()
    except Exception:
        pass
    rem = total_frames
    while rem > 0:
        take = min(chunk_size, rem)
        dry = reader.read(take)
        if dry is None or dry.size == 0:
            break
        dry = np.asarray(dry, dtype=np.float32)
        if dry.ndim == 1:
            dry = dry[np.newaxis, :]
        if dry.shape[0] == 1 and out_ch == 2:
            dry = np.repeat(dry, 2, axis=0)
        n = dry.shape[1]
        wet = board(dry, sr, reset=False)
        wet = np.asarray(wet, dtype=np.float32)
        if wet.ndim == 1:
            wet = wet[np.newaxis, :]
        if wet.shape[0] != out_ch:
            raise RuntimeError("CHANNEL_MISMATCH:%d!=%d" % (wet.shape[0], out_ch))
        if wet.shape[1] != n:
            wet = _normalize_chunk_shape(wet, out_ch, n)
        out = _mix_wet_dry(dry, wet, wet_dry)
        writer.write(out)
        rem -= n

    rem_tail = tail_frames
    while rem_tail > 0:
        take = min(chunk_size, rem_tail)
        dry = np.zeros((out_ch, take), dtype=np.float32)
        wet = board(dry, sr, reset=False)
        wet = _normalize_chunk_shape(wet, out_ch, take)
        out = _mix_wet_dry(dry, wet, wet_dry)
        writer.write(out)
        rem_tail -= take


def render_with_board_chunked(board, plugin, in_path, out_path, tail_sec=0.6, wet_dry=1.0, bit_depth=24, target_sr=0, preserve_mono=False):
    """分块流式 VST3 渲染：
    - 常数 O(64K) 内存，支持任意超长文件；
    - 完整保留 5.0 / 5.1 / 7.1 / Ambisonics 原始多声道数（优先插件原生多声道，若插件仅支持立体声，
      自动按声道对分轨过插件后无损重组全部原声道，绝不静默砍轨）；
    - 默认 24-bit PCM（支持 16/24/32-bit float），写临时文件校验后原子替换目标文件。
    """
    import numpy as np
    from pedalboard.io import AudioFile

    wd = max(0.0, min(1.0, float(wet_dry)))
    bd = 32 if int(bit_depth or 24) == 32 else (16 if int(bit_depth or 24) == 16 else 24)
    chunk_size = 65536

    with AudioFile(in_path) as probe:
        orig_sr = int(probe.samplerate or 48000)
        in_ch = max(1, int(probe.num_channels or 1))
        orig_frames = int(probe.frames or 0)

    sr = int(target_sr) if (target_sr and int(target_sr) > 0) else orig_sr
    total_frames = orig_frames if sr == orig_sr else max(1, int(round(orig_frames * (sr / float(orig_sr)))))
    tail_frames = max(0, int(round(sr * max(0.0, float(tail_sec or 0.0)))))

    # 决定输出声道数：多声道 (>2) 永远保留原声道数；单声道尝试原生 1ch 或兼容立体声效果器
    out_ch = in_ch
    if in_ch == 1 and not preserve_mono:
        # 探测插件是否原生接受 1ch；很多立体声插件（如 CLA-76 Stereo）只接受 2ch
        try:
            plugin.reset()
            probe_out = board(np.zeros((1, 64), dtype=np.float32), sr, reset=False)
            probe_out = np.asarray(probe_out, dtype=np.float32)
            out_ch = 2 if (probe_out.ndim == 2 and probe_out.shape[0] == 2) else 1
        except Exception:
            out_ch = 2

    tmp_out = _atomic_write_path(out_path)
    pair_temps = []
    try:
        direct_ok = False
        if out_ch <= 2:
            with _open_audio_reader(in_path, sr)[0] as reader:
                with AudioFile(tmp_out, "w", sr, out_ch, bit_depth=bd) as writer:
                    _process_stream_direct(board, plugin, reader, total_frames, sr, in_ch, out_ch, tail_frames, wd, writer, chunk_size)
            direct_ok = True
        else:
            # 多声道 (>2ch)：先探针检测插件是否原生支持 N 声道，支持则直接 N 声道流式渲染
            native_multi = False
            try:
                plugin.reset()
                test_out = board(np.zeros((in_ch, 128), dtype=np.float32), sr, reset=False)
                test_arr = np.asarray(test_out, dtype=np.float32)
                if test_arr.ndim == 2 and test_arr.shape[0] == in_ch:
                    native_multi = True
            except Exception:
                native_multi = False

            if native_multi:
                try:
                    with _open_audio_reader(in_path, sr)[0] as reader:
                        with AudioFile(tmp_out, "w", sr, in_ch, bit_depth=bd) as writer:
                            _process_stream_direct(board, plugin, reader, total_frames, sr, in_ch, in_ch, tail_frames, wd, writer, chunk_size)
                    direct_ok = True
                except Exception:
                    direct_ok = False
                    if os.path.exists(tmp_out):
                        try:
                            os.remove(tmp_out)
                        except Exception:
                            pass

            if not direct_ok:
                # 立体声分组流式回退：将 N 声道按 [0,1], [2,3], [4,5], ... 逐对过插件，再流式重组完整 N 声道
                groups = []
                idx = 0
                while idx < in_ch:
                    if idx + 1 < in_ch:
                        groups.append((idx, idx + 1))
                        idx += 2
                    else:
                        groups.append((idx,))
                        idx += 1

                for g_i, grp in enumerate(groups):
                    g_tmp = os.path.join(tempfile.gettempdir(), "sb_vst_grp_%d_%d_%d.wav" % (os.getpid(), g_i, int(time.time() * 1000) % 100000))
                    pair_temps.append((grp, g_tmp))
                    g_ch = len(grp)
                    try:
                        plugin.reset()
                    except Exception:
                        pass
                    with _open_audio_reader(in_path, sr)[0] as reader:
                        with AudioFile(g_tmp, "w", sr, g_ch, bit_depth=32) as gw:
                            rem = total_frames
                            while rem > 0:
                                take = min(chunk_size, rem)
                                full = reader.read(take)
                                if full is None or full.size == 0:
                                    break
                                full = np.asarray(full, dtype=np.float32)
                                if full.ndim == 1:
                                    full = full[np.newaxis, :]
                                n = full.shape[1]
                                sub_dry = full[list(grp), :]
                                feed = np.repeat(sub_dry, 2, axis=0) if g_ch == 1 else sub_dry
                                wet = board(feed, sr, reset=False)
                                wet = _normalize_chunk_shape(wet, feed.shape[0], n)
                                if g_ch == 1:
                                    wet = wet[:1, :]
                                gw.write(_mix_wet_dry(sub_dry, wet, wd))
                                rem -= n
                            rem_t = tail_frames
                            while rem_t > 0:
                                take = min(chunk_size, rem_t)
                                sub_dry = np.zeros((g_ch, take), dtype=np.float32)
                                feed = np.zeros((2 if g_ch == 1 else g_ch, take), dtype=np.float32)
                                wet = board(feed, sr, reset=False)
                                wet = _normalize_chunk_shape(wet, feed.shape[0], take)
                                if g_ch == 1:
                                    wet = wet[:1, :]
                                gw.write(_mix_wet_dry(sub_dry, wet, wd))
                                rem_t -= take

                # 流式合并所有分组临时文件为完整 N 声道输出
                readers = [AudioFile(p) for _, p in pair_temps]
                try:
                    out_frames = min((int(r.frames) for r in readers), default=0)
                    with AudioFile(tmp_out, "w", sr, in_ch, bit_depth=bd) as writer:
                        rem = out_frames
                        while rem > 0:
                            take = min(chunk_size, rem)
                            merged = np.zeros((in_ch, take), dtype=np.float32)
                            got_min = take
                            for (grp, _), r in zip(pair_temps, readers):
                                blk = np.asarray(r.read(take), dtype=np.float32)
                                if blk.ndim == 1:
                                    blk = blk[np.newaxis, :]
                                got_min = min(got_min, blk.shape[1])
                                for li, ch_i in enumerate(grp):
                                    merged[ch_i, :blk.shape[1]] = blk[li]
                            if got_min <= 0:
                                break
                            writer.write(merged[:, :got_min])
                            rem -= got_min
                finally:
                    for r in readers:
                        try:
                            r.close()
                        except Exception:
                            pass
                direct_ok = True

        os.replace(tmp_out, out_path)
        with AudioFile(out_path) as check:
            return {
                "samplerate": int(check.samplerate),
                "channels": int(check.num_channels),
                "frames": int(check.frames),
                "bytes": max(0, os.path.getsize(out_path) - 44),
            }
    finally:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except Exception:
                pass
        for _, p in pair_temps:
            if os.path.exists(p):
                try:
                    os.remove(p)
                except Exception:
                    pass


def transcode_to_wav32f(in_path, out_path, target_sr=0):
    """全格式流式转码为 32-bit Float WAV（支持 MP3 / FLAC / OGG / AIFF / WAV，完整保留多声道与 >0 dBFS 动态余量）。"""
    import numpy as np
    from pedalboard.io import AudioFile

    chunk_size = 65536
    tmp_out = _atomic_write_path(out_path)
    try:
        reader, sr, ch = _open_audio_reader(in_path, target_sr)
        with reader:
            total = int(reader.frames or 0)
            with AudioFile(tmp_out, "w", sr, ch, bit_depth=32) as writer:
                while True:
                    blk = reader.read(chunk_size)
                    if blk is None or blk.size == 0:
                        break
                    arr = np.asarray(blk, dtype=np.float32)
                    if arr.ndim == 1:
                        arr = arr[np.newaxis, :]
                    writer.write(arr)
        os.replace(tmp_out, out_path)
        return {"ok": True, "out": out_path, "samplerate": sr, "channels": ch, "frames": total, "bitDepth": 32}
    finally:
        if os.path.exists(tmp_out):
            try:
                os.remove(tmp_out)
            except Exception:
                pass


# ===========================================================================
# 原生分块流式烘焙管线（大文件 >480s / >120MB 零 OOM 统一烘焙）
# 严格遵循实时试听链序：
#   Trim 裁剪 → 干声 Fade 包络 → Reverse 倒放 → Varispeed 变调变速
#   → 多声道直通内置 DSP（EQ / 压缩 / 质感 / 混响 / 延时）→ (可选) 原厂 VST3
# ===========================================================================
_FADE_CURVE_BASE = 3.5


def _eval_fade_vec(u, curve="convex", shape=0.5):
    import numpy as np

    x = np.clip(u, 0.0, 1.0)
    if curve == "scurve":
        return 0.5 - 0.5 * np.cos(x * math.pi)
    s = 0.0 if curve == "linear" else max(-1.0, min(1.0, float(shape if shape is not None else 0.5)))
    if abs(s) < 0.001:
        return x
    if s > 0:
        return 1.0 - np.power(1.0 - x, math.pow(_FADE_CURVE_BASE, s))
    return np.power(x, math.pow(_FADE_CURVE_BASE, -s))


def _build_native_dsp_board(fx, sr):
    """用 pedalboard 内置 C++ 节点构造与 Web Audio createFxChain 对齐的流式多声道效果链。"""
    from pedalboard import (
        Pedalboard, HighpassFilter, LowpassFilter, PeakFilter,
        LowShelfFilter, HighShelfFilter, Compressor, Distortion,
        Bitcrush, Chorus, Reverb, Delay, Gain,
    )

    if not fx or not fx.get("enabled"):
        return None, 0.0
    plugs = []
    bands = fx.get("eqBands")
    if not isinstance(bands, list):
        bands = []
        if float(fx.get("hp", 20)) > 20.5:
            bands.append({"type": "highpass", "freq": float(fx["hp"]), "q": 0.71, "gain": 0, "enabled": True})
        if abs(float(fx.get("lowMidGain", 0))) >= 0.05:
            bands.append({"type": "peaking", "freq": float(fx.get("lowMidFreq", 250)), "gain": float(fx["lowMidGain"]), "q": float(fx.get("lowMidQ", 1.0)), "enabled": True})
        if abs(float(fx.get("bellGain", 0))) >= 0.05:
            bands.append({"type": "peaking", "freq": float(fx.get("bellFreq", 900)), "gain": float(fx["bellGain"]), "q": float(fx.get("bellQ", 0.9)), "enabled": True})
        if abs(float(fx.get("highMidGain", 0))) >= 0.05:
            bands.append({"type": "peaking", "freq": float(fx.get("highMidFreq", 3600)), "gain": float(fx["highMidGain"]), "q": float(fx.get("highMidQ", 1.0)), "enabled": True})
        if float(fx.get("lp", 18000)) < 17950:
            bands.append({"type": "lowpass", "freq": float(fx["lp"]), "q": 0.71, "gain": 0, "enabled": True})

    nyq = max(4000.0, (sr / 2.0) * 0.98)
    for b in bands:
        if not b or b.get("enabled") is False:
            continue
        btype = str(b.get("type") or "peaking")
        freq = max(20.0, min(nyq, float(b.get("freq") or 1000.0)))
        gain = max(-18.0, min(18.0, float(b.get("gain") or 0.0)))
        q = max(0.15, min(16.0, float(b.get("q") or 1.0)))
        if btype == "highpass":
            plugs.append(HighpassFilter(cutoff_frequency_hz=freq))
        elif btype == "lowpass":
            plugs.append(LowpassFilter(cutoff_frequency_hz=freq))
        elif btype == "lowshelf" and abs(gain) >= 0.05:
            plugs.append(LowShelfFilter(cutoff_frequency_hz=freq, gain_db=gain, q=0.707))
        elif btype == "highshelf" and abs(gain) >= 0.05:
            plugs.append(HighShelfFilter(cutoff_frequency_hz=freq, gain_db=gain, q=0.707))
        elif btype == "peaking" and abs(gain) >= 0.05:
            plugs.append(PeakFilter(cutoff_frequency_hz=freq, gain_db=gain, q=q))
        elif btype == "notch":
            plugs.append(PeakFilter(cutoff_frequency_hz=freq, gain_db=-18.0, q=max(1.5, q)))

    if fx.get("compOn"):
        plugs.append(Compressor(
            threshold_db=float(fx.get("compThreshold", -24.0)),
            ratio=max(1.0, float(fx.get("compRatio", 4.0))),
            attack_ms=max(0.5, float(fx.get("compAttack", 0.008)) * 1000.0),
            release_ms=max(10.0, float(fx.get("compRelease", 0.22)) * 1000.0),
        ))
    if fx.get("driveOn") and float(fx.get("driveMix", 0.5)) > 0.01:
        drv = max(0.0, min(1.0, float(fx.get("drive", 0.35))))
        plugs.append(Distortion(drive_db=drv * 22.0))
        plugs.append(Gain(gain_db=-drv * 4.5))
    if fx.get("crushOn") and float(fx.get("crushMix", 0.6)) > 0.01:
        amt = max(0.0, min(1.0, float(fx.get("crushAmt", 0.45))))
        plugs.append(Bitcrush(bit_depth=max(3.0, 12.0 - amt * 8.5)))
    if fx.get("modOn") and float(fx.get("modMix", 0.45)) > 0.01:
        plugs.append(Chorus(
            rate_hz=max(0.1, float(fx.get("modRate", 1.8))),
            depth=max(0.0, min(1.0, float(fx.get("modDepth", 0.45)))),
            mix=max(0.0, min(1.0, float(fx.get("modMix", 0.45)))),
        ))
    tail_sec = 0.0
    if fx.get("delayOn") and float(fx.get("delayMix", 0.25)) > 0.01:
        dt = max(0.02, min(1.5, float(fx.get("delayTime", 0.28))))
        fb = max(0.0, min(0.85, float(fx.get("delayFeedback", 0.32))))
        plugs.append(Delay(delay_seconds=dt, feedback=fb, mix=max(0.0, min(1.0, float(fx.get("delayMix", 0.25))))))
        tail_sec += min(1.5, dt * 2.5)
    if fx.get("revOn") and float(fx.get("revMix", 0.18)) > 0.01:
        rt = max(0.15, min(8.0, float(fx.get("revTime", 1.6))))
        rmix = max(0.0, min(1.0, float(fx.get("revMix", 0.18))))
        damp = max(0.0, min(1.0, 1.0 - (float(fx.get("revDamp", 5200)) - 400.0) / 17600.0))
        plugs.append(Reverb(
            room_size=max(0.1, min(0.98, rt / 6.0)),
            damping=damp,
            wet_level=rmix,
            dry_level=max(0.55, 1.0 - rmix * 0.35),
        ))
        tail_sec += min(2.5, rt)
    if not plugs:
        return None, 0.0
    return Pedalboard(plugs), min(3.5, tail_sec)


def run_bake_stream(job):
    """原生分块流式统一烘焙：
    Trim → 干声 Fade → Reverse → Varispeed → 多声道内置 DSP → (可选) VST3 → 目标采样率/位深输出。
    """
    import numpy as np
    from pedalboard.io import AudioFile

    in_path = job.get("in")
    out_path = job.get("out")
    if not in_path or not out_path or not os.path.isfile(in_path):
        return {"ok": False, "error": "缺少有效输入或输出路径", "stage": "bake_stream"}

    clip = job.get("clip") or None
    fade = job.get("fade") or None
    reverse = bool(job.get("reverse", False))
    pitch_st = float(job.get("pitchSt") or 0.0)
    fx = job.get("fx") or None
    vst_cfg = job.get("vst") or None
    target_sr = int(job.get("targetSampleRate") or 0)
    bit_depth = int(job.get("bitDepth") or 24)
    bd = 32 if bit_depth == 32 else (16 if bit_depth == 16 else 24)
    chunk_size = 65536

    stage1_tmp = os.path.join(tempfile.gettempdir(), "sb_bake_s1_%d_%d.wav" % (os.getpid(), int(time.time() * 1000) % 100000))
    stage2_tmp = os.path.join(tempfile.gettempdir(), "sb_bake_s2_%d_%d.wav" % (os.getpid(), int(time.time() * 1000) % 100000))
    tmp_out = _atomic_write_path(out_path)
    try:
        # Step A: Trim + Dry Fade + Reverse (+ Varispeed via AudioFile.resampled_to)
        with AudioFile(in_path) as f:
            orig_sr = int(f.samplerate or 48000)
            ch = max(1, int(f.num_channels or 1))
            total_src = int(f.frames or 0)
            s0 = 0
            s1 = total_src
            if clip and isinstance(clip, dict):
                cs = float(clip.get("start") or 0.0)
                ce = float(clip.get("end") or 0.0)
                if ce > cs:
                    s0 = max(0, min(total_src, int(math.floor(cs * orig_sr))))
                    s1 = max(s0 + 1, min(total_src, int(math.ceil(ce * orig_sr))))
            span_frames = max(1, s1 - s0)

            in_frames = 0
            out_frames = 0
            in_curve = "convex"
            out_curve = "convex"
            in_shape = 0.5
            out_shape = 0.5
            if fade and isinstance(fade, dict):
                fi = max(0.0, float(fade.get("inSec") or 0.0))
                fo = max(0.0, float(fade.get("outSec") or 0.0))
                span_sec = span_frames / float(orig_sr)
                fi = min(fi, span_sec)
                fo = min(fo, span_sec)
                if fi + fo > span_sec and (fi + fo) > 0:
                    k = span_sec / (fi + fo)
                    fi *= k
                    fo *= k
                in_frames = min(span_frames, int(round(fi * orig_sr)))
                out_frames = min(span_frames, int(round(fo * orig_sr)))
                in_curve = str(fade.get("inCurve") or fade.get("curve") or "convex")
                out_curve = str(fade.get("outCurve") or fade.get("curve") or "convex")
                in_shape = float(fade.get("inShape", 0.5))
                out_shape = float(fade.get("outShape", 0.5))

            with AudioFile(stage1_tmp, "w", orig_sr, ch, bit_depth=32) as w1:
                if not reverse:
                    f.seek(s0)
                    written = 0
                    while written < span_frames:
                        take = min(chunk_size, span_frames - written)
                        blk = np.asarray(f.read(take), dtype=np.float32)
                        if blk.ndim == 1:
                            blk = blk[np.newaxis, :]
                        n = blk.shape[1]
                        if n <= 0:
                            break
                        if in_frames > 1 and written < in_frames:
                            end_i = min(n, in_frames - written)
                            u = (np.arange(written, written + end_i, dtype=np.float32)) / float(in_frames)
                            blk[:, :end_i] *= _eval_fade_vec(u, in_curve, in_shape)[np.newaxis, :]
                        if out_frames > 1 and (written + n) > (span_frames - out_frames):
                            fade_start = span_frames - out_frames
                            lo = max(0, fade_start - written)
                            idx = np.arange(written + lo, written + n, dtype=np.float32)
                            u = (span_frames - 1 - idx) / float(out_frames)
                            blk[:, lo:] *= _eval_fade_vec(u, out_curve, out_shape)[np.newaxis, :]
                        w1.write(blk)
                        written += n
                else:
                    # 倒放：从裁切尾端分块倒序读取，先施加干声淡入淡出（对应用户波形上的视觉淡入淡出位置），再翻转每块样本
                    written = 0
                    while written < span_frames:
                        take = min(chunk_size, span_frames - written)
                        read_end = s1 - written
                        read_start = max(s0, read_end - take)
                        f.seek(read_start)
                        blk = np.asarray(f.read(read_end - read_start), dtype=np.float32)
                        if blk.ndim == 1:
                            blk = blk[np.newaxis, :]
                        n = blk.shape[1]
                        if n <= 0:
                            break
                        # 翻转时间轴
                        blk = blk[:, ::-1].copy()
                        # 干声淡入淡出作用于翻转后的干声头尾
                        if in_frames > 1 and written < in_frames:
                            end_i = min(n, in_frames - written)
                            u = (np.arange(written, written + end_i, dtype=np.float32)) / float(in_frames)
                            blk[:, :end_i] *= _eval_fade_vec(u, in_curve, in_shape)[np.newaxis, :]
                        if out_frames > 1 and (written + n) > (span_frames - out_frames):
                            fade_start = span_frames - out_frames
                            lo = max(0, fade_start - written)
                            idx = np.arange(written + lo, written + n, dtype=np.float32)
                            u = (span_frames - 1 - idx) / float(out_frames)
                            blk[:, lo:] *= _eval_fade_vec(u, out_curve, out_shape)[np.newaxis, :]
                        w1.write(blk)
                        written += n

        # Step B: Varispeed + Target SR
        work_sr = target_sr if target_sr > 0 else orig_sr
        rate = math.pow(2.0, max(-12.0, min(12.0, pitch_st)) / 12.0) if abs(pitch_st) >= 0.05 else 1.0
        # 磁带变调：将原音频以 orig_sr * rate 的视在速率播放，再以 work_sr 写出（等效重采样到 work_sr / rate）
        eff_resample_sr = max(4000, int(round(work_sr / rate)))
        cur_wav = stage1_tmp
        if abs(rate - 1.0) >= 1e-4 or eff_resample_sr != orig_sr:
            with AudioFile(stage1_tmp).resampled_to(eff_resample_sr) as r_rs:
                with AudioFile(stage2_tmp, "w", work_sr, ch, bit_depth=32) as w2:
                    while True:
                        blk = r_rs.read(chunk_size)
                        if blk is None or blk.size == 0:
                            break
                        arr = np.asarray(blk, dtype=np.float32)
                        if arr.ndim == 1:
                            arr = arr[np.newaxis, :]
                        w2.write(arr)
            cur_wav = stage2_tmp

        # Step C: Built-in Multichannel DSP (EQ / Comp / Drive / Crush / Mod / Delay / Reverb)
        dsp_board, dsp_tail = _build_native_dsp_board(fx, work_sr)
        has_vst = bool(vst_cfg and vst_cfg.get("plugin") and os.path.isfile(str(vst_cfg.get("plugin"))))
        dsp_out = os.path.join(tempfile.gettempdir(), "sb_bake_dsp_%d_%d.wav" % (os.getpid(), int(time.time() * 1000) % 100000)) if has_vst else tmp_out
        try:
            if dsp_board is not None:
                # 内置 DSP 按完整声道数流式处理（pedalboard 原生支持任意声道数，若某效果不支持则按对回退）
                dsp_bd = 32 if has_vst else bd
                tail_frames = int(round(work_sr * dsp_tail))
                # 处理环调（若开启）
                ring_on = bool(fx and fx.get("ringOn") and float(fx.get("ringMix", 0)) > 0.01)
                ring_freq = float(fx.get("ringFreq", 180.0)) if ring_on else 180.0
                ring_mix = max(0.0, min(1.0, float(fx.get("ringMix", 0.5)))) if ring_on else 0.0
                ring_phase = 0
                with AudioFile(cur_wav) as rd:
                    with AudioFile(dsp_out, "w", work_sr, ch, bit_depth=dsp_bd) as wr:
                        while True:
                            blk = rd.read(chunk_size)
                            if blk is None or blk.size == 0:
                                break
                            arr = np.asarray(blk, dtype=np.float32)
                            if arr.ndim == 1:
                                arr = arr[np.newaxis, :]
                            if ring_on:
                                t = (np.arange(ring_phase, ring_phase + arr.shape[1], dtype=np.float64) / float(work_sr))
                                osc = np.sin(2.0 * math.pi * ring_freq * t).astype(np.float32)
                                arr = (arr * (1.0 - ring_mix) + (arr * osc[np.newaxis, :]) * ring_mix).astype(np.float32)
                                ring_phase += arr.shape[1]
                            out = dsp_board(arr, work_sr, reset=False)
                            wr.write(_normalize_chunk_shape(out, ch, arr.shape[1]))
                        rem_t = tail_frames
                        while rem_t > 0:
                            take = min(chunk_size, rem_t)
                            z = np.zeros((ch, take), dtype=np.float32)
                            out = dsp_board(z, work_sr, reset=False)
                            wr.write(_normalize_chunk_shape(out, ch, take))
                            rem_t -= take
                cur_wav = dsp_out
            elif not has_vst:
                # 无内置 DSP 也无 VST：直接按目标位深转写
                with AudioFile(cur_wav) as rd:
                    with AudioFile(tmp_out, "w", work_sr, ch, bit_depth=bd) as wr:
                        while True:
                            blk = rd.read(chunk_size)
                            if blk is None or blk.size == 0:
                                break
                            arr = np.asarray(blk, dtype=np.float32)
                            if arr.ndim == 1:
                                arr = arr[np.newaxis, :]
                            wr.write(arr)

            # Step D: 可选原厂 VST3 流式渲染（完整保留声道数）
            if has_vst:
                v_board, v_plugin = load_board(
                    vst_cfg["plugin"],
                    vst_cfg.get("paramValues") or {},
                    vst_cfg.get("pluginName") or None,
                    vst_cfg.get("rawStateBase64") or None,
                    bool(vst_cfg.get("applyParamValues", not bool(vst_cfg.get("rawStateBase64")))),
                )
                info = render_with_board_chunked(
                    v_board, v_plugin, cur_wav, out_path,
                    tail_sec=float(vst_cfg.get("tailSeconds", 0.6) or 0.0),
                    wet_dry=float(vst_cfg.get("wetDry", 1.0)),
                    bit_depth=bd,
                    target_sr=work_sr,
                    preserve_mono=(ch == 1),
                )
                return {"ok": True, "out": out_path, **info}

            os.replace(tmp_out, out_path)
            with AudioFile(out_path) as chk:
                return {
                    "ok": True,
                    "out": out_path,
                    "samplerate": int(chk.samplerate),
                    "channels": int(chk.num_channels),
                    "frames": int(chk.frames),
                    "bytes": max(0, os.path.getsize(out_path) - 44),
                }
        finally:
            if has_vst and os.path.exists(dsp_out):
                try:
                    os.remove(dsp_out)
                except Exception:
                    pass
    finally:
        for p in (stage1_tmp, stage2_tmp, tmp_out):
            if os.path.exists(p):
                try:
                    os.remove(p)
                except Exception:
                    pass


# ===========================================================================
# 实时边听边改桥接 + 开窗活体快照渲染（零并发崩溃 + 零僵尸进程）
# ===========================================================================
def start_live_audio_bridge(plugin, board, job, plugin_lock, helper_ctl=None):
    """3.7.0 加固版实时音频桥接：
    - 独占 plugin_lock 且所有插件调用（process / reset / raw_state / snapshot_render）均在
      audio_loop 单线程内顺序执行，杜绝开窗/关窗任何并发 C++ 崩溃；
    - stdin EOF 立即置位 stop_evt、发送 WM_CLOSE 并启动 1.2s 强制退出兜底，0 僵尸进程；
    - audio_loop 捕获 BrokenPipeError 立刻退出循环，不再吞错死循环。
    """
    import numpy as np
    from pedalboard.io import AudioFile

    target_sr = int(job.get("targetSampleRate") or 48000)
    if target_sr < 8000 or target_sr > 192000:
        target_sr = 48000
    block_size = 2048

    stop_evt = threading.Event()
    wake_evt = threading.Event()
    lock = threading.Lock()
    state = {
        "audio": None,
        "wav_path": None,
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
        "pending_snap": None,
    }

    def on_parent_gone():
        stop_evt.set()
        wake_evt.set()
        if helper_ctl and callable(helper_ctl.get("close_window")):
            try:
                helper_ctl["close_window"]()
            except Exception:
                pass
        # 兜底：若插件 show_editor() 忽略 WM_CLOSE 或运行于无 _ctypes 的嵌入式 pyrt，1.2 秒后硬退出防僵尸
        def _watchdog():
            time.sleep(1.2)
            _flush_proto_and_exit(0)
        threading.Thread(target=_watchdog, daemon=True).start()

    register_parent_gone(on_parent_gone)

    def load_wav_stereo(wav_path):
        if not wav_path or not os.path.isfile(wav_path):
            return None
        try:
            with AudioFile(wav_path) as f:
                sr = int(f.samplerate or target_sr)
                if sr != target_sr:
                    with f.resampled_to(target_sr) as rf:
                        data = rf.read(rf.frames)
                else:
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
            # 多声道试听按 ITU-R 5.1/多声道能量安全折叠到立体声监听，绝不影响离线多声道导出
            l_mix = arr[0].copy()
            r_mix = arr[1].copy()
            if arr.shape[0] >= 3:
                l_mix = l_mix + arr[2] * 0.707
                r_mix = r_mix + arr[2] * 0.707
            if arr.shape[0] >= 6:
                l_mix = l_mix + arr[4] * 0.707
                r_mix = r_mix + arr[5] * 0.707
                if arr.shape[0] >= 8:
                    l_mix = l_mix + arr[6] * 0.707
                    r_mix = r_mix + arr[7] * 0.707
            peak = max(float(np.max(np.abs(l_mix))), float(np.max(np.abs(r_mix))), 1.0)
            arr = np.vstack([l_mix / peak, r_mix / peak])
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
        wake_evt.set()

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
            wake_evt.set()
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
            wake_evt.set()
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
        elif cmd in ("snapshot_render", "get_state"):
            with lock:
                state["pending_snap"] = msg
            wake_evt.set()
        elif cmd == "close":
            if helper_ctl and callable(helper_ctl.get("close_window")):
                helper_ctl["close_window"]()

    def stdin_cmd_loop():
        try:
            for raw in sys.stdin:
                if stop_evt.is_set() or _PIPE_BROKEN.is_set():
                    break
                s = raw.strip()
                if not s:
                    continue
                low = s.lower()
                if low == "close":
                    if helper_ctl and callable(helper_ctl.get("close_window")):
                        helper_ctl["close_window"]()
                    continue
                if low == "pin:1" and helper_ctl and callable(helper_ctl.get("apply_pin")):
                    helper_ctl["apply_pin"](True)
                    continue
                if low == "pin:0" and helper_ctl and callable(helper_ctl.get("apply_pin")):
                    helper_ctl["apply_pin"](False)
                    continue
                if not s.startswith("{"):
                    continue
                try:
                    handle_cmd(json.loads(s))
                except Exception:
                    pass
        except Exception:
            pass
        finally:
            # P0-8: stdin 到达 EOF（父进程崩溃/被强杀/主动关闭管道）立刻通知退出，杜绝永生僵尸进程
            if not stop_evt.is_set():
                _trigger_parent_gone()

    def _run_snapshot_on_audio_thread(req):
        req_id = req.get("reqId") or ""
        in_p = req.get("in") or ""
        out_p = req.get("out") or ""
        tail_s = float(req.get("tailSeconds", 0.6) or 0.0)
        bd = int(req.get("bitDepth") or 24)
        t_sr = int(req.get("targetSampleRate") or 0)
        with lock:
            wd = float(req["wetDry"]) if ("wetDry" in req and req["wetDry"] is not None) else state["wet_dry"]
            byp = bool(req["bypass"]) if ("bypass" in req and req["bypass"] is not None) else state["bypass"]
        raw_b64 = ""
        rendered_info = None
        err_msg = ""
        with plugin_lock:
            try:
                raw_bytes = getattr(plugin, "raw_state", None)
                if raw_bytes:
                    raw_b64 = base64.b64encode(bytes(raw_bytes)).decode("ascii")
            except Exception as e:
                err_msg = str(e)
            if in_p and out_p and os.path.isfile(in_p) and not byp:
                try:
                    rendered_info = render_with_board_chunked(
                        board, plugin, in_p, out_p,
                        tail_sec=tail_s, wet_dry=wd, bit_depth=bd, target_sr=t_sr,
                    )
                except Exception as e:
                    err_msg = str(e)
                finally:
                    try:
                        plugin.reset()
                    except Exception:
                        pass
        with lock:
            state["need_reset"] = True
        emit({
            "event": "live_snapshot",
            "reqId": req_id,
            "ok": not err_msg,
            "error": err_msg,
            "name": getattr(plugin, "name", ""),
            "rawStateBase64": raw_b64,
            "out": out_p if rendered_info else "",
            "bytes": int(rendered_info["bytes"]) if rendered_info else 0,
            "channels": int(rendered_info["channels"]) if rendered_info else 0,
            "samplerate": int(rendered_info["samplerate"]) if rendered_info else 0,
            "wetDry": wd,
            "bypass": byp,
        })

    def audio_loop():
        block_dur = block_size / float(target_sr)
        next_t = time.perf_counter()
        while not stop_evt.is_set() and not _PIPE_BROKEN.is_set():
            snap_req = None
            with lock:
                if state["pending_snap"] is not None:
                    snap_req = state["pending_snap"]
                    state["pending_snap"] = None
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
                if not snap_req:
                    state["need_reset"] = False

            if snap_req is not None:
                try:
                    _run_snapshot_on_audio_thread(snap_req)
                except BrokenPipeError:
                    stop_evt.set()
                    break
                except Exception:
                    pass
                next_t = time.perf_counter()
                continue

            if not playing or arr is None or n <= 0 or ce <= cs:
                next_t = time.perf_counter()
                wake_evt.wait(0.015)
                wake_evt.clear()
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
                    with plugin_lock:
                        if stop_evt.is_set():
                            break
                        if need_reset:
                            try:
                                plugin.reset()
                            except Exception:
                                pass
                        wet = plugin.process(dry, target_sr, reset=False)
                    wet = _normalize_chunk_shape(wet, 2, block_size)
                    out = _mix_wet_dry(dry, wet, wet_dry)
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
                }, raise_on_broken=True)
                if ended:
                    emit({"event": "live_ended"}, raise_on_broken=True)
            except (BrokenPipeError, OSError):
                stop_evt.set()
                break
            except Exception:
                time.sleep(0.02)
                continue

            now = time.perf_counter()
            next_t += block_dur
            if next_t < now - block_dur * 2.0:
                next_t = now
            wait = next_t - now
            if wait > 0.002:
                wake_evt.wait(wait)
                wake_evt.clear()

    t_in = threading.Thread(target=stdin_cmd_loop, daemon=True)
    t_aud = threading.Thread(target=audio_loop, daemon=True)
    t_in.start()
    t_aud.start()
    emit({"event": "live_ready", "sr": target_sr})

    def stop_live():
        stop_evt.set()
        wake_evt.set()
        audio_stopped = True
        try:
            t_aud.join(timeout=5.0)
            audio_stopped = not t_aud.is_alive()
        except Exception:
            audio_stopped = False
        with lock:
            return {
                "audio_stopped": audio_stopped,
                "wav_path": state["wav_path"],
                "wet_dry": state["wet_dry"],
                "bypass": state["bypass"],
                "skip_render": state["skip_render"],
            }

    return stop_live


def load_board(plugin_path, param_values, plugin_name=None, raw_state_b64=None, apply_params=True):
    from pedalboard import Pedalboard
    import pedalboard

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

    mode = str(job.get("mode") or "render").lower()

    if mode == "transcode":
        try:
            res = transcode_to_wav32f(job.get("in"), job.get("out"), target_sr=int(job.get("targetSampleRate") or 0))
            emit(res)
            return 0
        except Exception as exc:
            emit({"ok": False, "error": "音频转码失败：%s" % exc, "stage": "transcode"})
            return 5

    if mode == "bake_stream":
        try:
            res = run_bake_stream(job)
            emit(res)
            return 0 if res.get("ok") else 5
        except Exception as exc:
            detail = traceback.format_exc(limit=4).splitlines()[-1]
            emit({"ok": False, "error": "流式烘焙失败：%s" % exc, "detail": detail, "stage": "bake_stream"})
            return 5

    plugin_path = job.get("plugin")
    if not plugin_path:
        emit({"ok": False, "error": "缺少 plugin 路径"})
        return 2

    if mode == "names":
        from pedalboard import VST3Plugin

        try:
            names = VST3Plugin.get_plugin_names_for_file(plugin_path)
            emit({"ok": True, "names": names})
        except Exception as exc:
            emit({"ok": False, "error": "读取壳插件子插件失败：%s" % exc})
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

    if mode == "params":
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

    if mode == "editor":
        helper_ctl = None
        stop_live = None
        live_snap = None
        plugin_lock = threading.Lock()
        try:
            if not hasattr(plugin, "show_editor"):
                emit({"ok": False, "error": "该插件格式暂不支持弹出原厂界面", "stage": "editor"})
                return 4
            helper_ctl = start_win32_editor_helper(
                owner_hwnd=int(job.get("ownerHwnd") or 0),
                initial_pinned=bool(job.get("pinned", False)),
                enable_hook=not bool(job.get("externalWin32Helper", False)),
            )
            if job.get("liveAudio"):
                stop_live = start_live_audio_bridge(plugin, board, job, plugin_lock, helper_ctl=helper_ctl)
            else:
                # 即使未开启 liveAudio，也必须监听 stdin EOF 防止父进程退出后成僵尸
                def _watch_stdin_eof():
                    try:
                        for raw in sys.stdin:
                            if raw.strip().lower() == "close" and helper_ctl and callable(helper_ctl.get("close_window")):
                                helper_ctl["close_window"]()
                    except Exception:
                        pass
                    finally:
                        if helper_ctl and callable(helper_ctl.get("close_window")):
                            helper_ctl["close_window"]()
                        time.sleep(1.2)
                        _flush_proto_and_exit(0)
                threading.Thread(target=_watch_stdin_eof, daemon=True).start()

            emit({"event": "editor_ready"})
            plugin.show_editor()
            emit({"event": "editor_closed"})

            audio_stopped = True
            if stop_live:
                try:
                    live_snap = stop_live()
                    audio_stopped = bool(live_snap.get("audio_stopped", False))
                except Exception:
                    live_snap = None
                    audio_stopped = False
                stop_live = None

            if not audio_stopped:
                # P0-8: 音频线程未能安全退出时绝不并发访问 plugin.raw_state / board()，防止 0xC0000005
                emit({
                    "ok": True,
                    "name": getattr(plugin, "name", ""),
                    "rawStateBase64": "",
                    "renderedPath": "",
                    "renderedBytes": 0,
                    "renderError": "audio_thread_busy",
                    "wetDry": float(live_snap["wet_dry"]) if (live_snap and "wet_dry" in live_snap) else float(job.get("wetDry", 1.0)),
                    "bypass": bool(live_snap["bypass"]) if (live_snap and "bypass" in live_snap) else bool(job.get("initBypass", False)),
                })
                return 0

            raw_b64 = ""
            rendered_path = ""
            rendered_bytes = 0
            render_err = ""
            src_wav = (live_snap and live_snap.get("wav_path")) or job.get("in") or ""
            final_wet_dry = float(live_snap["wet_dry"]) if (live_snap and "wet_dry" in live_snap) else float(job.get("wetDry", 1.0))
            final_bypass = bool(live_snap["bypass"]) if (live_snap and "bypass" in live_snap) else bool(job.get("initBypass", False))
            skip_render = bool(live_snap and live_snap.get("skip_render"))
            out_dir = job.get("renderOutDir") or ""

            with plugin_lock:
                try:
                    raw_bytes = getattr(plugin, "raw_state", None)
                    if raw_bytes:
                        raw_b64 = base64.b64encode(bytes(raw_bytes)).decode("ascii")
                except Exception:
                    raw_b64 = ""

                if out_dir and src_wav and os.path.isfile(src_wav) and not final_bypass and not skip_render:
                    try:
                        os.makedirs(out_dir, exist_ok=True)
                        base_name = os.path.splitext(os.path.basename(src_wav))[0][:64]
                        plug_tag = "".join(c if c.isalnum() or c in " -_." else "_" for c in str(getattr(plugin, "name", None) or job.get("pluginName") or "vst"))[:32].strip() or "vst"
                        sub_sig = "%x" % (int(time.time() * 1000) & 0xFFFFFFFF)
                        sub_dir = os.path.join(out_dir, sub_sig)
                        os.makedirs(sub_dir, exist_ok=True)
                        dest = os.path.join(sub_dir, "%s_%s.wav" % (base_name, plug_tag.replace(" ", "_")))
                        info = render_with_board_chunked(
                            board, plugin, src_wav, dest,
                            tail_sec=float(job.get("tailSeconds", 0.6) or 0.0),
                            wet_dry=final_wet_dry,
                            bit_depth=int(job.get("bitDepth") or 24),
                            target_sr=int(job.get("exportSampleRate") or 0),
                        )
                        if info["bytes"] > 0:
                            rendered_path = dest
                            rendered_bytes = info["bytes"]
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
            if helper_ctl and callable(helper_ctl.get("cleanup")):
                try:
                    helper_ctl["cleanup"]()
                except Exception:
                    pass
        # 必须显式 _flush_proto_and_exit(0)：避免 Windows Python 3.12 Py_FinalizeEx
        # 在阻塞于 ReadFile(stdin) 的守护线程上死锁，同时规避部分 VST3 DLL 卸载期 0xC0000005
        _flush_proto_and_exit(0)
        return 0

    try:
        info = render_with_board_chunked(
            board, plugin, job["in"], job["out"],
            tail_sec=float(job.get("tailSeconds") or 0.0),
            wet_dry=float(job.get("wetDry", 1.0)),
            bit_depth=int(job.get("bitDepth") or 24),
            target_sr=int(job.get("targetSampleRate") or 0),
            preserve_mono=bool(job.get("preserveMono", False)),
        )
        emit({
            "ok": True,
            "out": job["out"],
            "samplerate": info["samplerate"],
            "channels": info["channels"],
            "frames": info["frames"],
            "bytes": info["bytes"],
        })
        return 0
    except Exception as exc:
        detail = traceback.format_exc(limit=3).splitlines()[-1]
        emit({"ok": False, "error": "渲染失败：%s" % exc, "detail": detail, "stage": "render"})
        return 5


if __name__ == "__main__":
    code = main()
    _flush_proto_and_exit(code)
