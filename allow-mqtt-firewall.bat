@echo off
rem Lets the ESP32 reach the MQTT broker on this laptop (TCP 1883, private networks only).
rem Right-click -> "Run as administrator". Remove later with:
rem   netsh advfirewall firewall delete rule name="MotorGuard MQTT"
net session >nul 2>&1
if errorlevel 1 (
  echo Please right-click this file and choose "Run as administrator".
  pause
  exit /b 1
)
netsh advfirewall firewall delete rule name="MotorGuard MQTT" >nul 2>&1
netsh advfirewall firewall add rule name="MotorGuard MQTT" dir=in action=allow protocol=TCP localport=1883 profile=private
echo Done: TCP 1883 allowed on private networks. Make sure your Wi-Fi is set to "Private" in Windows settings.
pause
