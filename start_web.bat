@echo off
setlocal EnableExtensions EnableDelayedExpansion
chcp 65001 >nul
cd /d "%~dp0"
title ComfyWeb Studio

echo ========================================================
echo   ComfyWeb Studio · 本地 AI 创作台一键启动
echo ========================================================
echo.

rem 1) 探测 ComfyUI 根目录（优先读取 config.json 中的 comfy_dir）
set "COMFY_PATH="
if exist "%~dp0config.json" (
    for /f "usebackq delims=" %%i in (`powershell -NoProfile -Command "try { $c = Get-Content -Raw -Encoding UTF8 'config.json' | ConvertFrom-Json; if ($c.comfy_dir) { $c.comfy_dir -replace '/','\' } } catch {}"`) do (
        if exist "%%~i" set "COMFY_PATH=%%~i"
    )
)
if not defined COMFY_PATH if exist "%~dp0..\ComfyUI" set "COMFY_PATH=%~dp0..\ComfyUI"
if not defined COMFY_PATH if exist "%~dp0ComfyUI" set "COMFY_PATH=%~dp0ComfyUI"
if not defined COMFY_PATH if defined COMFY_DIR if exist "%COMFY_DIR%" set "COMFY_PATH=%COMFY_DIR%"
if not defined COMFY_PATH if exist "E:\ComfyUI" set "COMFY_PATH=E:\ComfyUI"

rem 2) 探测可用 Python 解释器
set "PY_CMD="
where python >nul 2>nul
if not errorlevel 1 set "PY_CMD=python"
if not defined PY_CMD (
    where py >nul 2>nul
    if not errorlevel 1 set "PY_CMD=py -3"
)
if not defined PY_CMD if defined COMFY_PATH if exist "%COMFY_PATH%\venv\Scripts\python.exe" (
    set "PY_CMD=%COMFY_PATH%\venv\Scripts\python.exe"
)
if not defined PY_CMD (
    echo [ERROR] 未检测到 Python，请先安装 Python 3.10+ 或将其加入系统 PATH。
    echo.
    pause
    exit /b 1
)

rem 3) 启动 ComfyUI 推理引擎（若 8188 尚未运行）
if defined COMFY_PATH (
    echo [INFO] ComfyUI 目录: !COMFY_PATH!
    if exist "!COMFY_PATH!\comfyui.ps1" (
        powershell -NoProfile -ExecutionPolicy Bypass -File "!COMFY_PATH!\comfyui.ps1" -NoBrowser
    ) else (
        powershell -NoProfile -Command "try { Invoke-RestMethod 'http://127.0.0.1:8188/system_stats' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
        if errorlevel 1 (
            echo [INFO] 正在后台启动 ComfyUI...
            if exist "!COMFY_PATH!\run_nvidia_gpu.bat" (
                start "" /b cmd /c "cd /d "!COMFY_PATH!" && run_nvidia_gpu.bat"
            ) else if exist "!COMFY_PATH!\main.py" (
                start "" /b cmd /c "cd /d "!COMFY_PATH!" && !PY_CMD! main.py --listen 127.0.0.1 --port 8188"
            )
        ) else (
            echo [INFO] ComfyUI 已在运行: http://127.0.0.1:8188
        )
    )
) else (
    echo [WARN] 未自动定位到 ComfyUI 目录，假定 ComfyUI 已在 http://127.0.0.1:8188 独立运行。
)

rem 4) 检查 ComfyWeb (8189) 是否已在运行，避免重复启动端口冲突
powershell -NoProfile -Command "try { Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8189/api/auth/me' -TimeoutSec 2 | Out-Null; exit 0 } catch { exit 1 }"
if not errorlevel 1 (
    echo [INFO] ComfyWeb Studio 已在运行，直接打开浏览器: http://127.0.0.1:8189
    start "" "http://127.0.0.1:8189"
    timeout /t 2 >nul
    exit /b 0
)

rem 5) 后台等待 8189 就绪后自动打开默认浏览器
start "" /b powershell -NoProfile -WindowStyle Hidden -Command "for ($i=0; $i -lt 30; $i++) { Start-Sleep -Milliseconds 500; try { Invoke-WebRequest -UseBasicParsing 'http://127.0.0.1:8189/api/auth/me' -TimeoutSec 1 | Out-Null; Start-Process 'http://127.0.0.1:8189'; break } catch {} }"

rem 6) 前台启动 ComfyWeb 调度服务（Ctrl+C 可停止，或双击 stop_web.bat 一键释放显存）
echo [INFO] 正在启动 ComfyWeb Studio (http://127.0.0.1:8189) ...
echo [TIP]  关闭后如需彻底停止后台 ComfyUI 并释放显存，请双击 stop_web.bat
echo.
%PY_CMD% server.py
set "EXIT_CODE=%ERRORLEVEL%"
if not "%EXIT_CODE%"=="0" (
    echo.
    echo [ERROR] ComfyWeb 服务异常退出 (退出码: %EXIT_CODE%)，请检查上方日志。
    pause
)
exit /b %EXIT_CODE%
