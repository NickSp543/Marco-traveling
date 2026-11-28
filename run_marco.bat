@echo off
REM Marco: double-click to start backend (8000), frontend (5173) and a live log window.
REM Stop: close the three windows (or Ctrl+C in each).
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0scripts\start_marco.ps1"
timeout /t 5 >nul
