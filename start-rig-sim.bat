@echo off
rem MotorGuard prototype without hardware: a virtual rig emits the same MQTT messages as the ESP32
cd /d "%~dp0"
if not exist node_modules (
  call npm ci
  if errorlevel 1 exit /b 1
)
echo.
echo  MotorGuard - VIRTUAL RIG (no ESP32 needed)
echo  Dashboard: http://127.0.0.1:3000/#live   Use the scenario buttons on the Live rig page.
echo.
start "" "http://127.0.0.1:3000/#live"
node --env-file-if-exists=.env scripts/server.mjs --demo --rig-sim %*
pause
