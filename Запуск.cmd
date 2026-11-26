@echo off
chcp 65001 >nul
title Rasshifrovka zvonkov
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0server\server.ps1" %*
pause
