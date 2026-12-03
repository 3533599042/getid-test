@echo off
chcp 65001 >nul
cd /d "%~dp0"
title QQ Channel Share Helper - Cleanup
node "%~dp0src\server.js" --cleanup
echo.
pause
