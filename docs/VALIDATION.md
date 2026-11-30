# Validation — 30 November 2026

These are measured-data benchmarks and software checks, not industrial commissioning or physical conveyor validation.

## Healthy-temperature reference

Fitted thermal reference plus histogram gradient boosting. Target: PMSM stator winding temperature, not conveyor surface temperature. Whole-profile splits: 41 train, 10 validation, 6 calibration, 12 test. No random-row split. Ten-minute initialization is reported separately.

Post-initialization MAE **1.215°C**; all-time MAE **1.301°C**; macro-profile MAE **1.437°C**. Worst profile **47**: **4.756°C**. Empirical nominal-90% interval coverage: **91.18%** pooled, **85.86%** macro. Coverage is not a universal guarantee.

## Forecast at +60 seconds

Supervised gradient boosting predicts change from causal features and current/past observed winding temperature. Validation chose 180 iterations from two candidates. The same whole-profile partition is retained. Startup and the final 60 seconds lacking targets are excluded. Future loads are unknown.

Pooled MAE **1.796°C**, macro MAE **2.351°C**, RMSE **3.042°C**, persistence **2.521°C**. Empirical band coverage **91.93%**. It does not beat persistence on every recording.

| Profile | Forecast MAE °C | Persistence MAE °C |
| --- | ---: | ---: |
| 9 | 0.246 | 0.232 |
| 10 | 1.244 | 2.017 |
| 12 | 0.346 | 0.204 |
| 26 | 1.118 | 0.769 |
| 29 | 1.753 | 3.566 |
| 30 | 1.409 | 1.643 |
| 47 | 3.733 | 3.839 |
| 54 | 3.764 | 5.856 |
| 57 | 2.926 | 4.879 |
| 59 | 4.200 | 5.090 |
| 64 | 3.541 | 4.693 |
| 71 | 3.933 | 5.058 |

## Enhanced process anomaly detector

SKAB is a measured pump-system process benchmark, not sensor-failure labels. Whole-recording split: **19 train / 6 validation / 9 test**. Seed 1402026; split separately within other/valve1/valve2. Classifier and **0.775** threshold selected on validation only, with a normal-point FPR target at most 5%. No point adjustment or post-hoc three-window correction.

| Metric | Gradient boosting | Isolation Forest |
| --- | ---: | ---: |
| precision | 97.28% | 68.10% |
| recall | 76.84% | 3.17% |
| f1 | 85.86% | 6.07% |
| false_positive_rate | 1.25% | 0.87% |
| roc_auc | 92.64% | 62.56% |

Isolation Forest was trained only on normal training samples; its threshold uses normal validation scores. Its poor result on this split does not establish universal inferiority.

Confusion counts: TP 2687, FP 75, TN 5925, FN 810.

| Test recording | F1 | Recall | Normal FPR | First detection delay |
| --- | ---: | ---: | ---: | ---: |
| other/14.csv | 0.771 | 0.662 | 0.028 | 38 s |
| other/3.csv | 0.231 | 0.131 | 0.000 | 27 s |
| other/2.csv | 0.811 | 0.760 | 0.111 | 0 s |
| other/5.csv | 0.998 | 1.000 | 0.003 | 0 s |
| valve1/3.csv | 0.945 | 0.896 | 0.000 | 8 s |
| valve1/14.csv | 0.916 | 0.845 | 0.000 | 39 s |
| valve1/7.csv | 0.877 | 0.780 | 0.000 | 52 s |
| valve1/8.csv | 0.981 | 0.993 | 0.016 | 3 s |
| valve2/3.csv | 0.897 | 0.813 | 0.000 | 33 s |

Delay is from the first positive label to a detected positive point in that recording at one-second cadence. It is not full per-event recall. Earlier portions can be missed. All experiments share one laboratory system; cross-machine generalization is unmeasured.

## Quality rules and policies

Audited 377 real DC motor temperature samples with fractional-second timestamps retained; no temperature quality flags on the unmodified trace. At 72 locations, four deliberate corruptions were injected (missing, range, spike, frozen); all 288 checks triggered. These are controlled corruptions, not labelled physical sensor failures. The unmodified trace is not certified healthy; no physical sensor-fault recall or false-positive rate is inferred. Other measured channels were not assessed in this temperature audit.

The exact-freeze rule needs calibration for quantized steady-state sensors. Health is an explainable priority index, not RUL or failure probability. Recommendations are traceable inspection rules; their maintenance outcomes are not validated. Cooling interventions remain simulated.

## Software checks

25 automated tests passed, including ten assistant tests. The original 15 cover: model parity, target separation, split disjointness, quality failures, cooling alerts, supply events, twin non-mutation, roles, conflicting task updates, immutable forecasts, inference input validation, and real HTTP persistence across restart. Portable inference matches Python on 320 chronological temperature/forecast fixtures and 25 anomaly vectors. A few ULPs of tolerance are allowed only on the elapsed-time exponential forecast feature to account for Python/V8 exp differences at a tree boundary.

Browser checks exercised overview, twin save/apply/recovery, task creation/assignment/comment/status, language switching and evidence cards. Docker configuration is provided but was not run here. Hardware gateway, real intervention effects, physical protection and operational scaling are unverified.

## Reproduction

Exact results and partitions: models/*_metrics.json. Source hashes: anomaly metrics and temperature audit. Pinned SKAB commit: data/skab_manifest.json. Frozen candidates/seed: ml/protocol.json. Commands: TRAINING.md.

## Assistant retrieval and integration

The 20 hand-authored retrieval smoke questions found their expected document in the top five results (20/20). This measures retrieval on a small known corpus; it is not chatbot answer accuracy or an independent industrial benchmark. English and French retrieval, knowledge permissions, conversation ownership, rate limiting, source checks and Groq SDK wiring were tested. All provider tests use a mock transport, with external fetch blocked during the suite. No live Groq model answers were evaluated because a Groq API key was not provided.

Browser QA checked assistant navigation, English/French controls, retrieved source excerpts and shared-document ingestion followed by successful retrieval. Generated answers remain pending live provider activation and expert evaluation.
