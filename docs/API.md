# API and integration

All API routes except authentication status/setup/login require sign-in. Mutations require admin/engineer/technician; team management requires admin. Hosted identity comes from trusted platform headers. Local HTTP strips those headers and uses HttpOnly SameSite=Strict session cookies.

| Route | Purpose / fields |
| --- | --- |
| GET /health | Runtime readiness/version |
| GET /api/snapshot | Fleet, tasks, team, activity, scenarios |
| POST /api/simulation | action: run, pause, tick, advance, scenario; scenario also needs motor_id and scenario |
| POST /api/alerts/ack | id |
| POST /api/twin | motor_id, load (0.1–1.4), airflow (0.1–1), save boolean |
| POST /api/twin/apply | Saved plan id; rejects changed telemetry / invalid sensors |
| POST /api/tasks | title, description, motor_id, priority, assignee member ID |
| PATCH /api/tasks/{id} | Exact revision, optional status, assignee, comment |
| POST /api/team | email, name, role; initial password for new local accounts |
| GET /api/evidence | Measured results, splits and replays |
| GET /api/export | Labelled simulated telemetry CSV |
| POST /api/ai/pmsm | windows: 1–200 contiguous completed 5-second windows |
| POST /api/ai/anomaly | features: finite 32-element SKAB vector in exact exported order |

PMSM schema example; real forecasts need contiguous history:

```json
{"windows":[{"inputs":{"ambient":25,"coolant":25,"u_d":0,"u_q":30,"motor_speed":1000,"i_d":0,"i_q":10},"observed":35}]}
```

Units: °C, A, V and rpm. `observed` is optional stator-winding temperature and is used only for forecasting. Each batch starts fresh inference state; first 10 minutes are initialization. For longer streams use `pmsmStep` from `app/engine.js` with persistent state per recording/motor. Missing observations must restart forecast-history initialization in a commissioned streaming adapter.

Anomaly vector construction is `features()` in `ml/train_anomaly.py`; exported names are in `models/anomaly.json`. Rolling statistics include only current/past samples. Do not substitute conveyor signals under SKAB names. Scores are not calibrated failure probabilities.

Temperature responses include expected/forecast values, empirical healthy-reference band, initialization and out-of-envelope flags. Uninitialized or out-of-envelope outputs must not authorize a healthy status.

The hardware MQTT/LoRa gateway is not connected. These signed-in benchmark endpoints are not device authentication endpoints. See HARDWARE_HANDOFF.md. There is no actuator endpoint.
