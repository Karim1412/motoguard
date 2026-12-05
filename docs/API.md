# API and integration

All API routes except authentication status/setup/login require sign-in. Operations mutations require admin/engineer/technician; team management requires admin. Assistant conversations are private per account; shared knowledge changes require admin or engineer. Hosted identity comes from trusted platform headers. Local HTTP strips those headers and uses HttpOnly SameSite=Strict session cookies.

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

The 12 V rig is connected over USB → MQTT when the server runs with `--hardware` (or `--rig-sim`); see [LIVE_RIG.md](LIVE_RIG.md). LoRa/4G remains the industrial plan.

| Route | Purpose / fields |
| --- | --- |
| GET /api/live | Live rig state: link, last measured sample, analysis, recommendations, alerts, events, samples (`window` seconds) and notifications after `since` |
| POST /api/live/command | command: PING, STOP or RESET (editor roles). RESET is an operator restart that the firmware refuses while unsafe; nothing restarts automatically |

## Assistant endpoints

| Route | Purpose / fields |
| --- | --- |
| GET /api/assistant/status | Provider configuration status, document counts; no secrets |
| GET /api/assistant/documents | Shared knowledge metadata |
| POST /api/assistant/documents | title, content (80–50,000 characters), category (platform/industry), optional source and HTTPS url |
| GET /api/assistant/documents/{id} | Read a document |
| DELETE /api/assistant/documents/{id} | Remove a team document from future retrieval |
| GET /api/assistant/conversations | Current user's latest conversations |
| GET /api/assistant/conversations/{id} | Current user's conversation messages and saved context preferences |
| DELETE /api/assistant/conversations/{id} | Remove current user's conversation |
| POST /api/assistant/chat | question (2–1,500 characters), optional conversation_id and revision (current message count), language (en/fr), scope (all/platform/industry), motor_id, include_workspace, detail (brief/detailed) |

Chat responses include `answer`, `sources`, `mode` (`rag`, `retrieval_only`, or `conversation` for an authored greeting), `basis` (`sources`, `general`, `mixed`, `conversation`, `clarification`, or fallback `retrieval`), `follow_up_questions`, `insufficient_context`, `model`, `latency_ms`, `conversation_id`, `message_count` and `context`. Context retains `scope`, `detail`, `motor_id` and `include_workspace`. The question's explicit motor ID takes precedence over the dropdown. Retrieval-only responses also include an explicit `reason`. A `rag` mode indicates that the generation pipeline ran; the `basis` field says whether the actual answer used supplied sources or general model knowledge. Authentication and same-origin checks apply; the model has no action endpoints or credentials in its context. See ASSISTANT.md.
