@echo off
setlocal
cd /d "%~dp0"
echo [SovereignAgent] Pulling latest updates from GitHub...
git pull --ff-only origin main
echo Done! You can now run start.bat.
pause
