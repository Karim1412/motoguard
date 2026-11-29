# Five-minute jury demonstration

1. **40 seconds — Overview.** Explain four virtual 12 V assets and the cooling/sensor issues. Point out the simulation label.
2. **45 seconds — Sensor confidence.** Open Sensor test bench. Missing temperature produces LIMITED and no health score. Restore the Normal scenario. Explain why a disconnected sensor cannot imply a healthy motor.
3. **50 seconds — Action.** Open Cooling test bench. Compare observed surface temperature with the reference, read the inspection rationale, create/assign a task, comment and mark In progress.
4. **80 seconds — Prospective twin.** Select Cooling test bench; retain 60% load, set 100% airflow. Save forecast before applying. Apply to simulation, advance time, and compare baseline/intervention/recovery curves and error. Explicitly identify simulated effects.
5. **60 seconds — Measured evidence.** Show the 1.22°C healthy-reference MAE, 1.80°C forecast versus 2.52°C persistence, and SKAB precision/recall/F1/false alarms. Open real trace replays and acknowledge weak recordings.
6. **25 seconds — Commissioning.** Explain the target-motor calibration and held-out physical experiments still required. State that no automatic restart is commanded.

For repeatable presentations start a fresh temporary demo (`npm run demo`). The persistent hosted workspace retains actual team work.

The defensible strengths are confidence-aware monitoring, a complete inspection workflow, forecasts stored before action, and visible validation. No software feature guarantees winning.
