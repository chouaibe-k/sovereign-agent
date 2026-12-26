@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [SovereignAgent] Node.js 20+ is not installed.
  echo Install it via: winget install OpenJS.NodeJS.LTS
  echo Or download from: https://nodejs.org/
  pause
  exit /b 1
)

echo [SovereignAgent] Starting PC server with Instant Phone Sync enabled (0.0.0.0:4321)...
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:4321"
node server.js --lan %*
pause
