# IoT team handoff

The supplied report specifies a **12 V DC mini-conveyor**. The 22 kW industrial reference and future IR / LoRa / 4G configuration remain separate.

| Signal | Prototype source | Canonical unit |
| --- | --- | --- |
| temperature | DS18B20 surface contact | °C |
| ambient | DHT22 | °C |
| current | Offset-calibrated ACS712 | A |
| voltage | Calibrated divider | V |
| vibration | ADXL345, documented RMS window | g RMS |
| speed | Tachometer/encoder if fitted | rpm |
| timestamp / sequence | Device + gateway | UTC milliseconds / increasing integer |

The simulation includes speed. If no speed sensor is fitted, remove that requirement in a new explicit hardware profile or measure it. PWM duty is not a measured speed. Store device IDs, mounting, calibration version, units, sample-window definition and source provenance.

Suggested future payload:

```json
{"motor_id":"CONVEYOR-01","profile":"dc12v_surface_calibration_v1","source":"measured","timestamp":1795996800000,"sequence":100,"temperature":38.4,"ambient":24.8,"current":1.52,"voltage":11.93,"vibration":0.19,"speed":1080}
```

Do not send it to the PMSM endpoint. Build a separately authenticated gateway and calibrate the surface model. Reject duplicate sequences and compare staleness with actual receipt time even when no new packet arrives; the simulator currently uses virtual sample time.

Commission in this order:

1. Compare each sensor against an independent instrument across controlled operating points.
2. Collect multiple healthy startup, steady-load and cooldown runs; hold out whole runs/days.
3. Calibrate the motor-specific thermal reference and thresholds on training/validation runs only.
4. Test disconnection, delay, duplication, bias, and quantized temperature plateaus. The demo's exact-freeze rule can flag a truly steady sensor; require corroborating dynamics before field use.
5. Conduct supervised physical cooling/load/vibration experiments with independent event logs.
6. Save a forecast before the intervention; compare subsequent measured temperature and recovery time.
7. Demonstrate supply loss and manual restart inspection. Certified protection must remain independent; do not command automatic energization.

Firmware, electrical assembly, physical gateway, calibrated field models and commissioning remain the IoT/field workstream. The current platform demonstrates the full software workflow and measured public-data inference.
