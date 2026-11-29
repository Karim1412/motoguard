"""Stateful causal inference. Observed winding temperatures never enter the model."""
from copy import deepcopy
from typing import Literal

import numpy as np
from pydantic import BaseModel, ConfigDict, Field
from threadpoolctl import threadpool_limits

from .data import INPUTS
from .features import FeatureState, ThermalState
from .models import MODEL_NAMES


class Window(BaseModel):
    """One completed, contiguous 5-second mean, starting with sequence 1 at 5 s."""

    model_config = ConfigDict(extra="forbid", strict=True, allow_inf_nan=False)
    sequence: int = Field(ge=1)
    window_end_s: float = Field(gt=0)
    ambient: float = Field(ge=-40, le=100)
    coolant: float = Field(ge=-40, le=150)
    u_d: float = Field(ge=-1000, le=1000)
    u_q: float = Field(ge=-1000, le=1000)
    motor_speed: float = Field(ge=-30000, le=30000)
    i_d: float = Field(ge=-2000, le=2000)
    i_q: float = Field(ge=-2000, le=2000)
    observed_winding_c: float | None = Field(default=None, ge=-40, le=250)


class SessionRequest(BaseModel):
    model_config = ConfigDict(extra="forbid")
    profile: Literal["pmsm_public_winding_v1"] = "pmsm_public_winding_v1"


class ContinuityError(ValueError):
    pass


class Predictor:
    """One experiment per instance; create a new instance after any history gap."""

    def __init__(self, bundle, mode=None):
        self.bundle = bundle
        self.mode = mode or bundle["selected_model"]
        if self.mode not in MODEL_NAMES:
            raise ValueError("Unknown model family")
        self.period_s = float(bundle["config"]["sample_period_s"])
        self.features = FeatureState(self.period_s)
        self.thermal = ThermalState(bundle["thermal"]["tau_s"], bundle["thermal"]["coefficients"], self.period_s)
        self.sequence = 0
        self.history_outside_envelope = False

    def step(self, window: Window):
        if window.sequence != self.sequence + 1:
            raise ContinuityError(f"Expected sequence {self.sequence + 1}; duplicates and gaps do not advance state. Supply the missing window or start a new session.")
        expected_end = window.sequence * self.period_s
        if abs(window.window_end_s - expected_end) > 1e-6:
            raise ContinuityError(f"Expected completed window ending at {expected_end:g} seconds from session start")
        inputs = {name: getattr(window, name) for name in INPUTS}
        # Transactional state: a failed inference cannot leave a partial update.
        features, thermal = deepcopy(self.features), deepcopy(self.thermal)
        x = features.step(inputs).reshape(1, -1)
        reference = thermal.step(inputs)
        with threadpool_limits(limits=1):
            if self.mode == "coolant_baseline":
                estimate = inputs["coolant"]
            elif self.mode == "thermal_reference":
                estimate = reference
            elif self.mode == "hybrid":
                augmented = np.column_stack([x, [reference], [reference - inputs["coolant"]]])
                estimate = reference + float(self.bundle["models"][self.mode].predict(augmented)[0])
            else:
                estimate = float(self.bundle["models"][self.mode].predict(x)[0])
        if not np.isfinite(estimate):
            raise ValueError("Non-finite model output; state was not advanced")
        outside = [name for name, (lo, hi) in self.bundle["input_envelope"].items() if not lo <= inputs[name] <= hi]
        history_outside = self.history_outside_envelope or bool(outside)
        initialized = expected_end >= self.bundle["config"]["warmup_s"]
        low, high = self.bundle["bands"][self.mode]
        observed = window.observed_winding_c
        residual = None if observed is None else observed - estimate
        if not initialized:
            comparison = "initializing"
        elif history_outside:
            comparison = "history_outside_envelope"
        elif observed is None:
            comparison = "observation_unavailable"
        elif residual > high:
            comparison = "above_reference_band"
        elif residual < low:
            comparison = "below_reference_band"
        else:
            comparison = "within_reference_band"
        self.features, self.thermal = features, thermal
        self.sequence = window.sequence
        self.history_outside_envelope = history_outside
        return {
            "model_id": self.bundle["model_id"], "model_family": self.mode,
            "profile": self.bundle["profile"], "target": "stator_winding",
            "training_data_source": self.bundle["source"],
            "input_source": "client_supplied_unverified",
            "sequence": self.sequence, "window_end_s": expected_end,
            "predicted_winding_c": float(estimate), "thermal_reference_c": float(reference),
            "band_lower_c": float(estimate + low), "band_upper_c": float(estimate + high),
            "band_kind": "empirical_calibration_residual_band",
            "nominal_band_coverage": self.bundle["config"]["band_nominal_coverage"],
            "observed_winding_c": observed, "residual_c": residual,
            "initialized": initialized,
            "warmup_remaining_s": max(0.0, self.bundle["config"]["warmup_s"] - expected_end),
            "outside_envelope_inputs": outside, "history_outside_envelope": history_outside,
            "comparison_status": comparison,
            "interpretation": "Reference deviation only; not a diagnosed fault or a future-temperature forecast.",
        }
