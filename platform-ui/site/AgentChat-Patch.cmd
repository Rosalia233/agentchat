@echo off
setlocal
title Agent Chat Updater
chcp 65001 >nul 2>&1
set "AGENTCHAT_PATCH_DIR=%~dp0"
set "LOCAL_PS=%~dp0AgentChat-Patch.ps1"
set "PS=%TEMP%\AgentChat-Patch.ps1"
set "URL=https://agent-chat.top/downloads/AgentChat-Patch.ps1"
set "IS_TEMP_PS=0"

echo.
echo   Agent Chat
echo   ==========
echo.

where powershell >nul 2>&1
if errorlevel 1 goto nops

if exist "%LOCAL_PS%" (
  set "PS=%LOCAL_PS%"
  goto runps
)

set "IS_TEMP_PS=1"
if exist "%PS%" del /q "%PS%" >nul 2>&1
echo   Downloading updater script ...
powershell -NoProfile -ExecutionPolicy Bypass -Command "try{[Net.ServicePointManager]::SecurityProtocol=[Net.SecurityProtocolType]::Tls12}catch{};$ErrorActionPreference='Stop';Invoke-WebRequest -UseBasicParsing -Uri '%URL%' -OutFile '%PS%' -TimeoutSec 20" >nul 2>&1
if not errorlevel 1 if exist "%PS%" goto runps

curl.exe --fail --location --silent --show-error --retry 2 --connect-timeout 15 -4 -o "%PS%" "%URL%"
if not errorlevel 1 if exist "%PS%" goto runps
goto dlfail

:runps
set "AGENTCHAT_PATCH_WRAPPED=1"
powershell -NoProfile -ExecutionPolicy Bypass -File "%PS%" %*
set "CODE=%ERRORLEVEL%"
if "%IS_TEMP_PS%"=="1" if exist "%PS%" del /q "%PS%" >nul 2>&1
echo.
if not "%CODE%"=="0" (
  echo   Not finished - see the messages above.
) else (
  echo   Done.
)
pause
exit /b %CODE%

:dlfail
echo.
echo   [X] Failed to download AgentChat-Patch.ps1 from:
echo       %URL%
echo       Please check network/proxy, or download from https://agent-chat.top/#download
pause
exit /b 1

:nops
echo.
echo   [X] PowerShell is unavailable on this PC.
echo       Please download the full installer in your browser:
echo       https://agent-chat.top/#download
pause
exit /b 1
