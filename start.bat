@echo off
cd /d "%~dp0"
node -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)" >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 24 or later from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
echo Open http://127.0.0.1:3000 in your browser. Keep this window open.
if not exist node_modules (
  call npm ci
  if errorlevel 1 exit /b 1
)
node --env-file-if-exists=.env scripts/server.mjs
pause
