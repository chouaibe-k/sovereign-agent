@echo off
setlocal
cd /d "%~dp0"

where node >nul 2>nul
if errorlevel 1 (
  echo [SovereignAgent] Node.js 20+ is not installed.
  echo Install it via: winget install OpenJS.NodeJS.LTS
  pause
  exit /b 1
)

echo [SovereignAgent] Starting with LAN/Phone access enabled (0.0.0.0:4321)...
echo Tip: Set an Access PIN in Settings ^> Phone ^& LAN before leaving LAN access open.
start "" cmd /c "timeout /t 2 /nobreak >nul && start http://127.0.0.1:4321"
node server.js --lan %*
pause
