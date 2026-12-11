# Live rig — ESP32 → USB → MQTT → MotorGuard

The 12 V mini-conveyor is connected to the laptop by its USB cable. Its measurements reach the dashboard over MQTT, next to the simulated fleet, as motor **MG-RIG** (source: *measured*).

```
 ESP32 (firmware/)            laptop
 ─────────────────            ────────────────────────────────────────────────────────────
 DS18B20  ACS712              scripts/rig.mjs                      app/live.js + service.js
 DHT22    ADXL345  ──USB──▶  gateway ──MQTT──▶ broker (aedes) ──MQTT──▶ platform ──▶ dashboard
 BTS7960  LEDs     ◀──USB──  (serial bridge)  ◀── motorguard/MG-RIG/cmd ◀── Live rig buttons
```

## Start

| What | How |
| --- | --- |
| Real rig | Plug in the ESP32, double-click **`start-prototype.bat`**. The browser opens on the **Live rig** page. |
| No hardware | **`start-rig-sim.bat`**: a virtual rig sends the same MQTT messages. The page offers fault scenarios, including load cycling, air leak, short-cycling and mechanical drag for the duty-cycle and energy models (start "Load cycling", let it learn for about 6 min, then inject a fault). |
| Terminal | `npm run hardware` (temporary demo workspace) · `npm run hardware:persistent` (keeps records, needs login) · `npm run rig:sim` |
| Gateway only | `npm run rig:gateway` (broker + serial bridge, no dashboard) |

The serial port is found automatically (CP210x, CH340, FTDI and Espressif USB chips). To force one: `start-prototype.bat --serial COM11` or `set RIG_PORT=COM11`. Only one program can hold the port: close the Arduino serial monitor first.

## Wi-Fi (wireless MQTT)

The ESP32 (firmware 1.3+) can publish to the laptop broker by itself over Wi-Fi. USB still works and takes over automatically if Wi-Fi drops; while Wi-Fi is up, the USB copy is not forwarded, so nothing is duplicated.

1. **Flash** firmware 1.3: `npm run firmware:upload` (ESP32 on USB).
2. **Firewall, once:** right-click **`allow-mqtt-firewall.bat`** → *Run as administrator*. It opens TCP 1883 on *private* networks only. Set your Wi-Fi to *Private* in Windows settings.
3. **Settings, once:** close the dashboard, then run **`setup-wifi.bat`**. It asks for:
   - the broker address: the laptop IP, offered automatically;
   - the Wi-Fi name and password.

   The script creates a broker password in `.env`, sends everything to the ESP32 over USB (stored in its flash), and waits until the board reports Wi-Fi + MQTT connected.
4. **Run** `start-prototype.bat` and unplug the USB cable. The ESP32 can now run from any 5 V supply.

| Point | Detail |
| --- | --- |
| Network | 2.4 GHz only (ESP32 has no 5 GHz). Laptop and ESP32 must be on the **same** network. |
| No venue Wi-Fi | Turn on Windows **Mobile Hotspot** and give the ESP32 the hotspot name/password. The broker is then at `192.168.137.1`. |
| Laptop IP changed | Run `setup-wifi.bat` again; only the broker address needs to change. |
| Security | The broker requires `MQTT_USER`/`MQTT_PASSWORD` from `.env` (refused logins are logged). Network setup commands (`WIFI`, `BROKER`, `MQTTAUTH`, `NET`) are accepted over USB only, never over MQTT. The Wi-Fi password is stored only on the ESP32. |
| Status | The Live rig strip shows the Wi-Fi network, ESP32 IP, signal (dBm) and USB state. On USB, `NET` replies with the link status. |
| Protection | Wi-Fi/MQTT runs in its own task on core 0. A slow or lost network never delays current/temperature protection. |
| Extra topic | `motorguard/MG-RIG/link`: `{online, via:"wifi", ip, ssid, rssi}`, retained; the last will marks it offline when Wi-Fi drops. |

Bluetooth was not used: MQTT runs over TCP/IP. Wi-Fi reaches the broker directly with no bridge program, and it gives more range and bandwidth than BLE.

## Firmware

`firmware/` is a PlatformIO project (`firmware/src/main.cpp`). It is the same protection logic as `code_final.ino`, plus machine-readable output and operator commands. `../code_final_connected.ino` is the same file for the Arduino IDE. The Arduino IDE needs these libraries: DHT sensor library, Adafruit Unified Sensor, OneWire, DallasTemperature.

Flash it with `npm run firmware:upload`, or `cd firmware && pio run -t upload --upload-port COM11`.

**Output, one JSON object per line** (115200 baud). Lines that don't start with `{` are debug text.

* `telemetry` (1 Hz): temperature, ambient, humidity, current, current_filtered, vibration, ax/ay/az, motor_state, health, warning, fault, latched, startup_grace, sensors{dht22, ds18b20, adxl345, acs712}
* `event`: boot, calibration, motor_start, blockage, reverse, emergency_stop, health, operator_reset
* `ack`: reply to a command
* `hello`: firmware banner

**Commands** (send a text line over serial, or publish it to `motorguard/MG-RIG/cmd`):

| Command | Effect |
| --- | --- |
| `PING` | Replies with the firmware version |
| `NET` · `WIFI ssid\|pass` · `WIFI OFF` · `BROKER host[:port]` · `MQTTAUTH user\|pass` | Network setup and status, **USB only** (`setup-wifi.bat` sends them for you) |
| `STOP` | Operator stop: motor off and latched, like any fault |
| `RESET` | Operator restart. **Refused** while blockage recovery runs, if any required sensor is invalid, if the motor is ≥ 45 °C, or if current flows with the motor off. If accepted, the normal sensor check runs before the motor starts. |
| `VERBOSE 1` / `VERBOSE 0` | Human-readable status block on or off |

Restart is never automatic. The dashboard asks for a second click to confirm STOP and RESET.

## MQTT topics

| Topic | Content |
| --- | --- |
| `motorguard/MG-RIG/telemetry` | Firmware telemetry JSON, 1 Hz, retained |
| `motorguard/MG-RIG/event` | Protection events (QoS 1) |
| `motorguard/MG-RIG/ack` | Command replies |
| `motorguard/MG-RIG/hello` | Firmware banner, retained |
| `motorguard/MG-RIG/gateway` | `{online, serial, port, note}`, retained, with last-will "offline" |
| `motorguard/MG-RIG/cmd` | `PING` · `STOP` · `RESET` · `VERBOSE 0/1` (allow-listed) |
| `motorguard/MG-RIG/alert` | Every notification the platform raises (title, body, level) |

The broker is embedded in the gateway (Aedes) on `mqtt://127.0.0.1:1883`. If a broker such as Mosquitto is already running on that port, it is used instead. To watch from a phone MQTT app on the same Wi-Fi, start with `set MQTT_BIND=0.0.0.0` and subscribe to `motorguard/MG-RIG/alert`. Open the port only on a trusted network: the broker has no authentication.

## What the platform does with measured data (`app/live.js`)

| Check | Rule |
| --- | --- |
| Data quality → **LIMITED** | A firmware sensor flag is false; value missing or out of range; no telemetry for 5 s; temperature spike > 4 °C in one sample. The health index is withheld. Voltage and speed are reported as *not fitted*, never invented. |
| Cooling loss → **ALERT** | After 3 min of warm-up, temperature rises ≥ 0.5 °C/min for 15 s while current stays within ±15 %. This is the 2024 fan-jam signature. |
| Rig reference | `T_expected = ambient + K·I²` (τ = 240 s). K is learned on this rig after 1 min of steady, healthy running. Residual alarms stay off until K is learned. |
| Firmware protection | A latched fault → **ALERT** "Protection stopped the motor". Firmware warnings → **WATCH**. |
| Safety | Current > 0.3 A for 3 s while the motor is commanded OFF → **ALERT** "Current while the motor is off". The advice is to unplug 12 V and inspect. |
| Link | USB unplugged, gateway down or the ESP32 rebooting → event and notification |

**Notifications:** an in-app toast for every change, plus a desktop notification and alarm sound once **Enable alerts & sound** is clicked on the Live rig page. While a rig alert is open, the tab title starts with ⚠ ALERT. Alerts appear in the existing alert lists and can be acknowledged there. Tasks can be assigned to MG-RIG. The CSV export includes the measured rows. The gateway also writes every sample to `runtime/rig/rig_YYYY-MM-DD.csv`.

API: `GET /api/live?since=<n>&window=<s>` and `POST /api/live/command {"command":"STOP"}` (editor roles only).

## Troubleshooting

| Symptom | Check |
| --- | --- |
| Wi-Fi strip stays grey | Run `setup-wifi.bat` again and read its last lines: wrong password / 5 GHz network → "Not on Wi-Fi"; firewall or broker not running → "On Wi-Fi but not on MQTT" |
| "No ESP32 USB port found" | USB cable carries data (not charge-only); CP210x driver installed; Arduino monitor closed |
| Fault "ADXL345 not detected" | I²C wiring: SDA→GPIO 21, SCL→GPIO 22, 3.3 V, GND; address 0x53 (SDO→GND) or 0x1D |
| DHT22 shows "—" | Data→GPIO 13 with a 10 kΩ pull-up (module boards include it), 3.3 V |
| Temperature jumps by tens of °C | DS18B20 needs a 4.7 kΩ pull-up between data (GPIO 4) and 3.3 V; keep the cable short |
| Current reads amps with the motor off | Unplug 12 V. Check for a short or a stuck BTS7960 (EN/PWM wiring). Check the ACS712 divider (offset should be 1000–1500 mV) and its 5 V supply. |
| RESET refused | Read the reason in the event log: a sensor is invalid, the motor is still ≥ 45 °C, or current is present |
