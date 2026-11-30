@echo off
cd /d "%~dp0"
echo Temporary demo. No login. Changes are discarded when the server stops.
echo Open http://127.0.0.1:3000 in your browser.
if not exist node_modules (
  call npm ci
  if errorlevel 1 exit /b 1
)
node --env-file-if-exists=.env scripts/server.mjs --demo
pause
