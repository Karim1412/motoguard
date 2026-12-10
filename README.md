# MotoGuard · Team platform


## Start

Install **Node.js 24 or later** from https://nodejs.org/. Run `npm ci` once to install the pinned JavaScript dependencies. Hardware and Python are not required. A Groq API key enables generated chatbot answers; source retrieval works without it.

**Windows:** extract the ZIP, double-click `start.bat`, open **http://127.0.0.1:3000**, and create your administrator. Keep the terminal open.

**Terminal:** `npm ci`, then `npm start`. For a temporary password-free demonstration use `npm run demo` or `start-demo.bat`. Demo records live in memory and disappear when the server stops; they are separate from the authenticated workspace.

**Docker:** `docker compose up --build -d`, then open the same address. The volume retains records. Docker configuration is included; the release was tested with Node directly, not a Docker daemon.

## Production platform (final phase)

Keycloak single sign-on with IEC 62443-style roles, manager-controlled thresholds with four-eyes approval for safety limits (pushed to and confirmed by the ESP32), a hash-chained audit trail, a learned behaviour model, trip prediction and sensor fusion. Start: `npm run keycloak:setup`, then `start-prototype.bat`. Details: [PRODUCTION.md](docs/PRODUCTION.md).

## Live prototype (ESP32 rig)

Plug the ESP32 into the laptop and double-click **`start-prototype.bat`**: firmware telemetry flows USB → MQTT → dashboard (**Live rig** page) with alerts, desktop notifications, sound and operator STOP / restart. Wireless: run **`setup-wifi.bat`** once and the ESP32 publishes over Wi-Fi by itself. No hardware? Use **`start-rig-sim.bat`**. Details: [LIVE_RIG.md](docs/LIVE_RIG.md).

## Included

| Area | Working behavior |
| --- | --- |
| Operations | Four simulated assets, sensor readings, status, alerts, search, filters, CSV export |
| Temperature AI | Trained healthy winding-temperature estimator and new 60-second forecast; inference API and measured-data replays |
| Anomaly AI | Trained SKAB classifier, causal features, held-out metrics and Isolation Forest baseline |
| Sensor integrity | Missing, range, timestamp, temperature-spike and frozen-temperature checks; LIMITED suppresses health |
| Health / maintenance | Explained condition index, inspection recommendations, assigned tasks, comments, status and activity |
| Digital twin | Ten-minute thermal projection saved before intervention, simulated action and subsequent recovery comparison |
| Power events | Sag, outage and restoration journal; manual restart inspection advice |
| Assistant | Conversational LangChain + Groq support, concise advice, cited platform facts, general explanations, private history and simulated motor context |
| Team | Durable shared records, role enforcement, conflict detection, English/French controls |

The fleet uses a **12 V surface-temperature simulation**. The measured PMSM winding model and SKAB pump classifier have separate profiles; they are not mapped onto incompatible conveyor signals.

## Actual measured results

| Model | Held-out result |
| --- | --- |
| Healthy winding temperature | **1.22°C MAE** after 10-minute initialization; **1.30°C** including startup; 12 test profiles |
| 60-second forecast | **1.80°C MAE** versus **2.52°C** persistence; 15,941 eligible windows |
| SKAB anomaly detector | **85.86% F1**, **97.28% precision**, **76.84% recall**, **1.25% normal-point false-positive rate** |
| Sensor checks | 377 measured temperature samples audited; 288/288 injected corruption checks detected |

Sensor corruption is not physical sensor-failure accuracy. Health and recommendations are transparent policies, not calibrated failure probabilities. Cooling intervention effects remain simulated. There is no automatic restart or actuator command.

## Team use

The hosted workspace uses ChatGPT sign-in and a restricted Site allowlist. The owner has administrator rights. To add a teammate, grant Site access and save their app role on the Team screen. These are separate permissions.

Locally, create the first administrator, then add accounts on the Team screen. Teammates must use the same running server; separate local copies do not synchronize. Admins manage roles; engineers/technicians operate and maintain tasks; viewers read only. A conflicting edit is rejected instead of overwriting another teammate's changes. Password recovery is available through `node scripts/reset-password.mjs EMAIL` on the server console. There is no self-service password-change page yet.

Simulation advances only while an editor has the running workspace open. It is not an unattended background process. One simulated minute advances per tick; manual advance is also available.

## Source and verification

- `app/`: simulation, quality, models and API
- `ui/`: interface and charts
- `models/`: trained numeric trees, exact metrics and measured replays
- `ml/`: Python training code and original trained artifacts
- `data/`: frozen source manifest and attributed audit trace
- `research/`: original teammate notebook, retained for comparison
- `tests/`: numerical, domain, API and actual HTTP persistence checks
- `docs/`: validation, training, API, hardware handoff and jury guide

Run `npm test` and `npm run validate:sensors`. Python training is optional; see [TRAINING.md](docs/TRAINING.md). Large raw datasets are downloaded separately; trained models are included.

The assistant uses pinned LangChain packages; esbuild bundles the hosted Worker. See [ASSISTANT.md](docs/ASSISTANT.md) for Groq setup, knowledge coverage and validation limits. Local records use SQLite; hosting uses a Worker and D1. `config/hosted-members.json` is server-only bootstrap membership for this private deployment and is ignored by local authentication. Change it deliberately before deploying an independently owned workspace.

For local backup, stop the server and copy the entire `runtime` directory. Do not publish it or commit it. For shared network hosting, configure HTTPS and restrict access to your team; local startup binds loopback by default.

Read [VALIDATION.md](docs/VALIDATION.md) for weak test recordings and evidence limits, and [DEMO_GUIDE.md](docs/DEMO_GUIDE.md) for the jury presentation.
