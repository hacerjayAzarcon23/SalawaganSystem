n@echo off
cd /d "%~dp0"
title Barangay Salawagan Server (close this window to stop)
start "" /min cmd /c "timeout /t 3 /nobreak >nul & start http://localhost:3000"
npm run start:local
pause
