@echo off
setlocal EnableExtensions
chcp 65001 >nul
cd /d "%~dp0"
title 停止 ComfyWeb Studio

echo ========================================================
echo   ComfyWeb Studio · 一键停止服务并释放显存
echo ========================================================
echo.

powershell -NoProfile -ExecutionPolicy Bypass -Command ^
  "$stopped = 0;" ^
  "$seen = @{};" ^
  "foreach ($port in @(8189, 8188)) {" ^
  "  $conns = Get-NetTCPConnection -LocalPort $port -State Listen -ErrorAction SilentlyContinue;" ^
  "  foreach ($c in $conns) {" ^
  "    $pidVal = $c.OwningProcess;" ^
  "    if ($pidVal -gt 4 -and -not $seen.ContainsKey($pidVal)) {" ^
  "      $seen[$pidVal] = $true;" ^
  "      try {" ^
  "        $name = (Get-Process -Id $pidVal -ErrorAction SilentlyContinue).ProcessName;" ^
  "        Stop-Process -Id $pidVal -Force -ErrorAction Stop;" ^
  "        Write-Host \"[OK] 已停止端口 $port 服务 ($name, PID $pidVal)\";" ^
  "        $stopped++;" ^
  "      } catch {}" ^
  "    }" ^
  "  }" ^
  "}" ^
  "if ($stopped -eq 0) { Write-Host '[INFO] 未检测到正在运行的 ComfyWeb (8189) 或 ComfyUI (8188) 服务。' } else { Write-Host \"`n已完成停止，共清理 $stopped 个进程，显存已释放。\" }"

echo.
timeout /t 3 >nul
exit /b 0
