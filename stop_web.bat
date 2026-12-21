@echo off
chcp 65001 >nul
cd /d "%~dp0"
title 停止 ComfyWeb Studio

where python >nul 2>nul
if not errorlevel 1 (
    python "%~dp0launcher.py" --stop
) else (
    py -3 "%~dp0launcher.py" --stop
)

timeout /t 3 >nul
