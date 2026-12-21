#!/usr/bin/env python3
"""ComfyWeb Studio 本地一键启停工具（纯 Python 实现，避免批处理调用隐藏 PowerShell 触发杀软误报）。"""

import json
import os
import socket
import subprocess
import sys
import threading
import time
import webbrowser

HERE = os.path.dirname(os.path.abspath(__file__))
CONFIG_PATH = os.path.join(HERE, "config.json")
COMFY_PORT = 8188
WEB_PORT = 8189
WEB_URL = f"http://127.0.0.1:{WEB_PORT}"


def is_port_open(port, host="127.0.0.1", timeout=0.6):
    try:
        with socket.create_connection((host, port), timeout=timeout):
            return True
    except OSError:
        return False


def find_comfy_dir():
    candidates = []
    if os.path.isfile(CONFIG_PATH):
        try:
            with open(CONFIG_PATH, "r", encoding="utf-8") as f:
                cfg = json.load(f)
            if cfg.get("comfy_dir"):
                candidates.append(os.path.normpath(cfg["comfy_dir"]))
        except Exception:
            pass
    candidates.extend([
        os.path.normpath(os.path.join(HERE, "..", "ComfyUI")),
        os.path.normpath(os.path.join(HERE, "ComfyUI")),
    ])
    if os.environ.get("COMFY_DIR"):
        candidates.append(os.path.normpath(os.environ["COMFY_DIR"]))
    candidates.append(r"E:\ComfyUI")

    for path in candidates:
        if path and os.path.isdir(path):
            return path
    return None


def start_comfyui(comfy_dir):
    if is_port_open(COMFY_PORT):
        print(f"[INFO] ComfyUI 已在运行: http://127.0.0.1:{COMFY_PORT}")
        return

    if not comfy_dir:
        print(f"[WARN] 未定位到 ComfyUI 目录，假定 ComfyUI 已在 http://127.0.0.1:{COMFY_PORT} 独立运行。")
        return

    print(f"[INFO] ComfyUI 目录: {comfy_dir}")
    venv_py = os.path.join(comfy_dir, "venv", "Scripts", "python.exe")
    main_py = os.path.join(comfy_dir, "main.py")
    run_bat = os.path.join(comfy_dir, "run_nvidia_gpu.bat")

    env = os.environ.copy()
    env.setdefault("HF_ENDPOINT", "https://hf-mirror.com")
    env.setdefault("PYTORCH_CUDA_ALLOC_CONF", "expandable_segments:True")

    log_out = open(os.path.join(comfy_dir, "server.log"), "w", encoding="utf-8", errors="replace")
    log_err = open(os.path.join(comfy_dir, "server_error.log"), "w", encoding="utf-8", errors="replace")

    creationflags = subprocess.CREATE_NO_WINDOW if sys.platform == "win32" else 0
    if os.path.isfile(venv_py) and os.path.isfile(main_py):
        cmd = [venv_py, "main.py", "--listen", "127.0.0.1", "--port", str(COMFY_PORT)]
    elif os.path.isfile(run_bat):
        cmd = ["cmd", "/c", run_bat]
    elif os.path.isfile(main_py):
        cmd = [sys.executable, "main.py", "--listen", "127.0.0.1", "--port", str(COMFY_PORT)]
    else:
        print("[WARN] ComfyUI 目录中未找到 main.py 或启动脚本，跳过自动拉起。")
        return

    print("[INFO] 正在后台启动 ComfyUI（首次加载约需 15~30 秒）...")
    proc = subprocess.Popen(
        cmd,
        cwd=comfy_dir,
        env=env,
        stdout=log_out,
        stderr=log_err,
        creationflags=creationflags,
    )
    try:
        with open(os.path.join(comfy_dir, "comfyui.pid"), "w", encoding="ascii") as pf:
            pf.write(str(proc.pid))
    except OSError:
        pass

    for _ in range(45):
        if is_port_open(COMFY_PORT):
            print(f"[OK]   ComfyUI 已就绪 (PID {proc.pid}): http://127.0.0.1:{COMFY_PORT}")
            return
        if proc.poll() is not None:
            print(f"[WARN] ComfyUI 进程已退出 (退出码 {proc.returncode})，请检查 {os.path.join(comfy_dir, 'server_error.log')}")
            return
        time.sleep(1.5)
    print("[INFO] ComfyUI 仍在初始化中，将先启动 ComfyWeb 界面...")


def open_browser_when_ready():
    for _ in range(30):
        time.sleep(0.5)
        if is_port_open(WEB_PORT):
            webbrowser.open(WEB_URL)
            return


def stop_services():
    print("========================================================")
    print("  ComfyWeb Studio · 一键停止服务并释放显存")
    print("========================================================")
    out = subprocess.check_output(["netstat", "-ano"], text=True, encoding="utf-8", errors="ignore")
    pids = set()
    for line in out.splitlines():
        parts = line.split()
        if len(parts) >= 5 and parts[0].upper() == "TCP" and parts[3].upper() == "LISTENING":
            addr = parts[1]
            for port in (WEB_PORT, COMFY_PORT):
                if addr.endswith(f":{port}"):
                    try:
                        pid = int(parts[4])
                        if pid > 4 and pid != os.getpid():
                            pids.add((port, pid))
                    except ValueError:
                        pass

    if not pids:
        print(f"[INFO] 未检测到正在运行的 ComfyWeb ({WEB_PORT}) 或 ComfyUI ({COMFY_PORT}) 服务。")
        return 0

    stopped = 0
    seen_pids = set()
    for port, pid in sorted(pids):
        if pid in seen_pids:
            continue
        seen_pids.add(pid)
        res = subprocess.run(["taskkill", "/PID", str(pid), "/F"], capture_output=True, text=True)
        if res.returncode == 0:
            print(f"[OK]   已停止端口 {port} 服务 (PID {pid})")
            stopped += 1
        else:
            print(f"[WARN] 停止 PID {pid} 失败: {(res.stderr or res.stdout).strip()}")

    print(f"\n已完成停止，共清理 {stopped} 个进程，显存已释放。")
    return 0


def start_services():
    print("========================================================")
    print("  ComfyWeb Studio · 本地 AI 创作台一键启动")
    print("========================================================\n")

    comfy_dir = find_comfy_dir()
    start_comfyui(comfy_dir)

    if is_port_open(WEB_PORT):
        print(f"[INFO] ComfyWeb Studio 已在运行，直接打开浏览器: {WEB_URL}")
        webbrowser.open(WEB_URL)
        return 0

    threading.Thread(target=open_browser_when_ready, daemon=True).start()
    print(f"[INFO] 正在启动 ComfyWeb Studio ({WEB_URL}) ...")
    print("[TIP]  如需彻底停止后台 ComfyUI 并释放显存，请双击 stop_web.bat\n")

    proc = subprocess.run([sys.executable, os.path.join(HERE, "server.py")], cwd=HERE)
    return proc.returncode


def main():
    if "--stop" in sys.argv:
        return stop_services()
    return start_services()


if __name__ == "__main__":
    sys.exit(main())
