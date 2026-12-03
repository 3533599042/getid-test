@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QQ Channel Share Helper
where node >nul 2>&1
if errorlevel 1 (
  echo [ERROR] Node.js not found in PATH. Please install Node.js v22+.
  pause
  exit /b 1
)
node "%~dp0src\server.js" %*
if errorlevel 1 (
  echo.
  echo [ERROR] Server exited with error code %ERRORLEVEL%.
  pause
)
