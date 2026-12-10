@echo off
rem MotorGuard prototype: ESP32 on USB -> gateway -> MQTT broker -> dashboard
cd /d "%~dp0"
node -e "if(Number(process.versions.node.split('.')[0])<24)process.exit(1)" >nul 2>&1
if errorlevel 1 (
  echo Please install Node.js 24 or later from https://nodejs.org/ and run this file again.
  pause
  exit /b 1
)
if not exist node_modules (
  call npm ci
  if errorlevel 1 exit /b 1
)
echo.
echo  MotorGuard prototype
echo  - ESP32 on Wi-Fi (run setup-wifi.bat once) or on the USB cable - both work, USB is the fallback.
echo  - Close the Arduino serial monitor first: only one program can use the port.
echo  - Dashboard: http://127.0.0.1:3000/#live    MQTT broker: mqtt://127.0.0.1:1883
echo  - Keep this window open. Press Ctrl+C to stop.
echo.
start "" "http://127.0.0.1:3000/#live"
set MQTT_BIND=0.0.0.0
rem Production when Keycloak is configured (persistent records, SSO); demo workspace otherwise.
set MODE=--demo
findstr /b /c:"AUTH_MODE=oidc" .env >nul 2>&1 && set MODE=
if "%MODE%"=="" (
  docker compose --env-file .env -f deploy/docker-compose.yml up -d >nul 2>&1
  echo  - Keycloak single sign-on: accounts in runtime\keycloak-users.txt
)
node --env-file-if-exists=.env scripts/server.mjs %MODE% --hardware %*
pause
