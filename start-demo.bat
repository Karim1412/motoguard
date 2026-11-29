@echo off
cd /d "%~dp0"
echo Temporary demo. No login. Changes are discarded when the server stops.
echo Open http://127.0.0.1:3000 in your browser.
node scripts/server.mjs --demo
pause
