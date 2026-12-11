# MotorGuard — production platform (final phase)

## Architecture

```
ESP32 rig (firmware 1.5)                 Laptop / edge server                                   Identity
─────────────────────────                ───────────────────────────────────────────────────    ──────────────────────
DS18B20 · DHT22 · ACS712 · ADXL345       MQTT broker (Aedes)                                    Keycloak 26 (Docker)
+ auto-detected: MLX90614 IR,   ──Wi-Fi/USB──▶ login + topic ACL ──▶ live analysis (app/live.js)   PostgreSQL 16
  INA219/INA226, tachometer              ◀── safety limits (desired ⇄ reported)                 OIDC code + PKCE
Local protection (always on, latched)    Platform API (app/service.js) ◀── SSO session ──────── roles mg-admin…mg-viewer
NVS: Wi-Fi, approved limits              SQLite: thresholds, proposals, tasks, hash-chained audit
```

**Protection stays on the device.** The ESP32 stops the motor by itself, even with no network. The platform adds analysis, prediction, notifications and governance. It never energises the motor: a restart is always an operator command, and the firmware refuses it while conditions are unsafe.

## Start

| Step | Command |
| --- | --- |
| 1. Identity stack (once) | `npm run keycloak:setup`. It generates the secrets into `.env`, writes the demo accounts to `runtime/keycloak-users.txt`, and starts Keycloak + PostgreSQL in Docker. |
| 2. Firmware 1.5 | `npm run firmware:upload` (ESP32 on USB) |
| 3. Wi-Fi (optional) | `setup-wifi.bat` once, plus `allow-mqtt-firewall.bat` as administrator |
| 4. Run | `start-prototype.bat`. With `AUTH_MODE=oidc` in `.env` it runs in production mode: persistent database and single sign-on. |
| No hardware | `start-rig-sim.bat`. The virtual rig emits the same messages, including the new sensors and fault scenarios. |
| Checks | `npm test` (58 unit/integration tests). `node --env-file=.env tests/e2e-keycloak.mjs` (20 end-to-end checks against running Keycloak + platform with `--rig-sim`). |

## Identity and access (IEC 62443-3-3 mapping)

| Requirement | Implementation |
| --- | --- |
| SR 1.1 / 1.2: identification and authentication of users | Keycloak OIDC authorization code flow with PKCE (S256), confidential client. ID-token signature verified against the realm JWKS. Nonce and state are single-use. Password login is disabled in OIDC mode. |
| SR 1.7 / 1.11: password strength, unsuccessful logins | Realm policy: 12+ characters, upper/lower/digit, history 3. Brute-force lockout after 5 failures. OTP (TOTP) available per user. |
| SR 2.1: authorisation enforcement | Roles come from the `mg_roles` claim and are enforced on the server for every API call (see matrix). |
| SR 2.1 RE: dual approval | A safety-limit change is proposed by one manager and approved by a **different** manager or administrator. The server rejects self-approval. |
| SR 2.6 / 1.1 RE: session control | 8 h maximum. Revalidated with Keycloak every 5 min (refresh token), so a disabled user or removed role loses access within 5 min. Logout ends the Keycloak session too (RP-initiated logout). |
| SR 2.8 / 2.9 / 3.9: auditable events, protection of audit information | `audit_log`: every entry stores the SHA-256 of the previous one. SQLite triggers make it append-only. `/api/audit` re-verifies the whole chain. Keycloak keeps login and admin events (30 days). |
| SR 3.1 / 4.1: communication integrity, confidentiality | The MQTT broker requires a login. Per-topic ACL: only the platform/gateway may publish commands; the rig may publish only under `motorguard/MG-RIG/`. Network settings on the device are accepted over USB only. |
| SR 3.5 / 3.6: input validation, deterministic output | Thresholds are range- and order-checked on the server **and** clamped to hard limits in the firmware. Bad storage reverts to safe defaults. |

### Role matrix

| Action | admin | manager | engineer | technician | viewer (auditor) |
| --- | :-: | :-: | :-: | :-: | :-: |
| View dashboards, live rig, thresholds | ✓ | ✓ | ✓ | ✓ | ✓ |
| Read the audit trail | ✓ | ✓ | | | ✓ |
| Acknowledge alerts, tasks, rig STOP / RESET | ✓ | ✓ | ✓ | ✓ | |
| Digital twin, knowledge base, re-learn the behaviour model | ✓ | ✓ | ✓ | | |
| Change advisory thresholds (immediate) | ✓ | ✓ | | | |
| Propose / approve safety limits (four-eyes) | ✓ | ✓ | | | |
| Users and roles | Keycloak admin console | | | | |

## Managed thresholds

The **Thresholds** page has two classes of threshold.

**Safety** (temperature warning/trip, current warning/blockage/critical, vibration warning/trip):
- enforced by the ESP32;
- a change is a proposal until a second manager approves it;
- the platform then pushes the values, and the firmware clamps them to its hard limits and stores them in flash;
- the platform compares the desired values with what the rig reports, and re-sends after a reconnect or reboot until they match;
- the page shows "✓ Enforcing approved limits vN" once they match.

**Advisory** (sensitivity of the analysis):
- cooling-loss rise rate, confirmation time, warm-up;
- thermal-residual levels, time-to-trip alert, anomaly score levels;
- telemetry timeout, sensor-disagreement tolerances, supply-sag voltage;
- applies immediately.

Every change creates a version: who made it, who approved it, why and what changed. It is also written to the audit chain.

## Intelligence on measured data

| Layer | What it does |
| --- | --- |
| Physics model | `T = ambient + K·I²` with τ = 240 s. K is learned on this rig during steady healthy running. |
| Cooling-loss detector | Temperature rising faster than the threshold while current stays flat. This is the 2024 fan-jam signature the thermal relay could not see. |
| Learned behaviour model | Per-signal statistics of healthy running: current, vibration, rise rate, temperature rise, plus power and rpm when fitted. Each sample gets a distance from normal (σ), and the explanation names the signal behind it. It catches changes **below** the fixed limits: a test shows vibration at 0.28 g flagged while the fixed warning is 0.30 g. It persists across restarts; managers and engineers can re-learn after a planned change. |
| Prediction | Minutes until the trend reaches the firmware trip. It alerts before the trip, so a controlled stop replaces an emergency stop. Start-up heating is excluded. |
| Sensor fusion | IR vs contact temperature and INA vs ACS712 current are cross-checked. If the DS18B20 fails, the IR sensor takes over, **in the firmware protection as well**. If the ACS712 reads current with the motor off but the INA reads zero, the ACS712 is diagnosed as faulty instead of a short circuit being reported. |
| Data quality | Missing, out-of-range, stale or spiking readings set the status to LIMITED and withhold the health score. |
| Vibration signature (firmware 1.5) | The ADXL345 runs at 400 Hz through its FIFO. The ESP32 runs a 256-point FFT (Hann window, three axes) every 0.64 s and sends band energies, the top 3 peaks and a 32-bin spectrum. The platform marks 1×, 2× and 3× running speed (tachometer, or the dominant peak learned while healthy) and names the likely cause, with evidence and the action to take: **unbalance** (1× dominant), **misalignment** (2× ≥ ½ of 1×), **looseness** (3×–4× harmonics), **bearing / lubrication** (≥ 50 % of the energy above 50 Hz). The JS implementation in `app/spectrum.js` is tested against known tones. |
| Health trend and maintenance forecast | One health point per minute of warm running (10 s in the virtual rig), kept for 7 days. A least-squares projection to the manager-set maintenance level (default 60) gives "maintenance due in ≈ N h / days", shown only when R² ≥ 0.5 and the trend is falling. It is a planning aid, not a remaining-life claim. |
| Relationship model | Multivariate Gaussian of healthy running (current, vibration, temperature rise, plus power and rpm when fitted). From the precision matrix it predicts each signal from the others (Gaussian conditional expectation), so a value that is normal on its own but wrong for the load is caught: e.g. an 8 °C rise seen every day at high load, but measured at low load where the current implies ≈ 3.5 °C. Every conditional σ has a floor, so sensor noise cannot raise false alarms. Code: `app/models.js`. |
| Duty-cycle model | Separates loaded / unloaded running from the current (two-cluster fit, accepted only when the load really alternates), learns the healthy loaded share and cycles per hour, then watches a rolling window (10 min; 2 min on the virtual rig). More loaded time at the same demand (≥ manager-set points) is the compressed-air **leak** signature; many more cycles per hour is **short-cycling**. Under load cycling the cooling-loss rule (which needs a steady load) is replaced by the thermal and relationship models, and the temperature slope is fitted over two cycles. |
| Energy model | ISO 50006-style baseline: power learned per load state. The excess over the rolling window is split into *less efficient* (more power in the same state) and *running loaded longer* (duty), and scaled to the reference motor: kWh, TND and kg CO₂ per year (tariff, kW and hours are manager settings; 22 kW × 1,200 h ≈ the site's 26,000 kWh/yr). At steady load consumption is reported but excess is not judged, since more power usually just means more load. Without an INA, power is estimated at 12 V and labelled so. |
| Learning from feedback | Technicians mark each alert **Real fault** or **False alarm**. The Thresholds page shows the precision of each alert rule and, for rules below 60 % precision (at least 3 verdicts), proposes a less sensitive threshold; a manager applies it in one click. A false alarm on a behaviour alert also feeds the last minute of running into the learned normal behaviour. |
| Assistant on live data | The assistant answers questions about MG-RIG with the live analysis as context: behaviour score and driving signal, trip prediction, vibration diagnosis, health trend, relationships, duty cycle, energy, sensor fusion and threshold version. The rig is labelled as measured data. Answers need a `GROQ_API_KEY`; without one, it returns the cited sources. |

## Plug-in sensors (auto-detected, same I²C bus as the ADXL345)

| Sensor | Why | Wiring | Approx. cost |
| --- | --- | --- | --- |
| **MLX90614** (GY-906, 0x5A) | Non-contact frame temperature from a stand: the site rule "nothing on the motor". Also a redundant temperature for protection. | SDA 21, SCL 22, 3.3 V | 35–45 TND |
| **INA219 / INA226** (0x40) | Real 12 V bus voltage (supply sags, power = V·I) and an independent current check of the ACS712. | I²C + high side of the 12 V line through its 0.1 Ω shunt | 12–25 TND |
| **A3144 hall + magnet** or **IR slot sensor** | Shaft speed: stall, belt slip, and load from rpm. | Signal → GPIO 33 (internal pull-up). Enable once over USB: `TACH 1` (pulses per revolution). | 3–8 TND |
| Next step: **ADXL355 / IIS3DWB** | Low-noise vibration for spectrum (bearing) analysis | SPI | 60–150 TND |
| Industrial equivalent | **PT100 + MAX31865**, **split-core CTs (SCT-013)**, **IEPE accelerometer**, **IR pyrometer**, read through a gateway | — | — |

Missing sensors are reported as *not fitted*, never invented. Nothing needs configuring: the firmware lists what it found in its boot event.

## Industrial path (beyond the prototype)

- **Broker:** Mosquitto or EMQX with TLS (port 8883) and a client certificate per device. The topics and ACL stay the same.
- **Payloads:** Sparkplug B (birth/death certificates map to `hello` and the `link` last will).
- **Integration:** an OPC UA server for SCADA/MES, and a time-series historian (TimescaleDB/InfluxDB) with Grafana.
- **Zones and conduits (IEC 62443-3-2):** the device zone (rig and broker) is separated from the enterprise zone (dashboard and Keycloak); the MQTT port is the only conduit.
