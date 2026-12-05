@echo off
rem One-time: give the ESP32 the Wi-Fi name/password and this laptop's broker address (ESP32 on USB).
cd /d "%~dp0"
if not exist node_modules (
  call npm ci
  if errorlevel 1 exit /b 1
)
node scripts/rig-wifi.mjs %*
pause
