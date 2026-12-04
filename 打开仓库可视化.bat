@echo off
setlocal
cd /d "%~dp0"
echo Starting local report server (loopback only) and opening the stash viewer...
start "" /min cmd /c "node src\index.mjs --serve-reports"
timeout /t 2 /nobreak >nul
start "" "http://127.0.0.1:5862/latest-stash.html"
endlocal
