# Training and reproducibility

The included models were trained and evaluated. Runtime uses portable numeric trees. Only load trusted joblib artifacts: unpickling can execute code.

Use Python 3.12:

```sh
python -m venv .venv
# Windows: .venv\Scripts\activate
# Linux/macOS: source .venv/bin/activate
pip install -r ml/requirements.txt
python ml/download_data.py all
```

PMSM source: https://www.kaggle.com/datasets/wkirgsn/electric-motor-temperature . The downloader verifies SHA-256 `78f3d150f0f2ad9c5dc7ff24dd12c00d386ad530f48c1589ad24fcd88867d3ad`. If authentication is required, download `measures_v2.csv` from that page into `data/paderborn/` and retain the same hash check.

SKAB source: https://github.com/waico/SKAB . Pinned commit: `b2c0d46c2971dcbfe71e26087b6d231998bb91c2`; all labelled files are hash-verified.

The existing healthy-temperature model is integrated without test-set retuning. Re-evaluate:

```sh
python ml/temperature_cli.py evaluate --csv data/paderborn/measures_v2.csv --artifacts ml/temperature_artifacts --reports reports/temperature
```

Repeat its original training and evaluation:

```sh
python ml/temperature_cli.py pipeline --csv data/paderborn/measures_v2.csv --config config/temperature_experiment.json --artifacts ml/temperature_artifacts --reports reports/temperature
```

Train the new components and export:

```sh
python ml/build_models.py data/paderborn/measures_v2.csv
python ml/train_anomaly.py
node scripts/validate-sensors.mjs
node scripts/evidence.mjs
npm test
```

Temperature inputs are causal completed 5-second means of 2 Hz measurements. Whole profiles remain in a single split. Healthy-temperature estimation does not use the observed target. The 60-second supervised regression forecast does use current and past observed winding temperature; it predicts change, not intervention effect. Candidate settings and seed are in `ml/protocol.json`.

SKAB uses supervised histogram gradient boosting on 32 causal features: 8 raw signals, 20-sample rolling means and sample standard deviations, and 10-sample differences. No GPU, LLM, or neural-network service is needed. The classifier is separate from the fleet's transparent DC demonstration rules.

After retraining the healthy model, also update `models/temperature_metrics.json` from the new report and rebuild the portable exports/evidence. Record a new model version and do not retune against the reported test set.

For the actual conveyor, collect multiple healthy surface-temperature runs across load and ambient conditions. Hold out complete runs/days. Calibrate a DC-specific reference and physical fault thresholds before deployment; the public PMSM winding and SKAB pump models cannot be transferred by renaming columns.
