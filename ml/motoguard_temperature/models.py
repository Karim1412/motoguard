"""Shared batch/stream model evaluation and artifact integrity checks."""
from pathlib import Path
import json
import joblib
import numpy as np
import sklearn

from .data import INPUTS,sha256_file
from .features import FEATURE_NAMES,features_for_profile,thermal_design

MODEL_NAMES = ("coolant_baseline","thermal_reference","ridge","hist_gradient_boosting","hybrid")


def predict_profile(bundle, frame, mode=None, x=None):
    mode = mode or bundle["selected_model"]
    period = bundle["config"]["sample_period_s"]
    if mode == "coolant_baseline":
        return frame.coolant.to_numpy(dtype=float)
    thermal = bundle["thermal"]
    base,basis = thermal_design(frame,thermal["tau_s"],period)
    physics = base+basis@np.asarray(thermal["coefficients"])
    if mode == "thermal_reference":
        return physics
    x = features_for_profile(frame,period) if x is None else x
    if mode == "hybrid":
        augmented = np.column_stack([x,physics,physics-frame.coolant.to_numpy()])
        return physics+bundle["models"][mode].predict(augmented)
    if mode not in ("ridge","hist_gradient_boosting"):
        raise ValueError("Unknown prediction model")
    return bundle["models"][mode].predict(x)


def outside_envelope(frame,bundle):
    outside = np.zeros(len(frame),dtype=bool)
    for key,(low,high) in bundle["input_envelope"].items():
        outside |= (frame[key].to_numpy()<low)|(frame[key].to_numpy()>high)
    return outside


def load_bundle(folder):
    folder = Path(folder)
    meta = json.loads((folder/"metadata.json").read_text(encoding="utf-8"))
    if meta["versions"]["sklearn"] != sklearn.__version__:
        raise ValueError("Install the pinned scikit-learn version or retrain locally before loading this artifact")
    if sha256_file(folder/"model.joblib") != meta["model_sha256"]:
        raise ValueError("Model checksum mismatch")
    # Joblib is executable serialization: only load our own/trusted artifacts.
    bundle = joblib.load(folder/"model.joblib")
    if bundle["format_version"] != 2 or bundle["feature_names"] != FEATURE_NAMES:
        raise ValueError("Model feature contract/version mismatch")
    if bundle["profile"] != "pmsm_public_winding_v1":
        raise ValueError("This module accepts the PMSM winding profile only")
    return bundle
