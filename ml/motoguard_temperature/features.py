"""One causal feature implementation for both batch and streaming inference."""
import math
import numpy as np
from .data import INPUTS

DERIVED = ["current_magnitude_a","voltage_magnitude_v","abs_speed_rpm",
           "current_squared_a2","dq_power_product","abs_dq_power_product"]
SMOOTHED = ["current_squared_a2","abs_speed_rpm","abs_dq_power_product","coolant","ambient"]
TAUS = (30.0,120.0,600.0,1800.0)
FEATURE_NAMES = INPUTS + DERIVED + [f"{name}_ewma_{int(tau)}s" for tau in TAUS for name in SMOOTHED] + [
    "initial_memory_300s", "initial_memory_1800s", "current_change_a", "speed_change_rpm"]


class FeatureState:
    def __init__(self, period_s=5):
        self.period_s = float(period_s)
        self.averages = None
        self.previous = None
        self.count = 0

    def step(self, inputs):
        raw = np.array([inputs[name] for name in INPUTS], dtype=float)
        if not np.isfinite(raw).all():
            raise ValueError("Features require finite inputs")
        ambient,coolant,ud,uq,speed,id_,iq = raw
        current = math.hypot(id_,iq)
        voltage = math.hypot(ud,uq)
        product = ud*id_+uq*iq  # dq product is a proxy, not asserted total losses.
        derived = np.array([current,voltage,abs(speed),current**2,product,abs(product)])
        smooth = np.array([current**2,abs(speed),abs(product),coolant,ambient])
        if self.averages is None:
            self.averages = np.tile(smooth,(len(TAUS),1))
            changes = [0.0,0.0]
        else:
            for i,tau in enumerate(TAUS):
                a = math.exp(-self.period_s/tau)
                self.averages[i] = a*self.averages[i]+(1-a)*smooth
            changes = [current-self.previous[0],speed-self.previous[1]]
        self.count += 1
        elapsed = self.count*self.period_s
        self.previous = (current,speed)
        return np.r_[raw,derived,self.averages.ravel(),math.exp(-elapsed/300),math.exp(-elapsed/1800),changes]


def features_for_profile(frame, period_s=5):
    state = FeatureState(period_s)
    return np.vstack([state.step(row) for row in frame[INPUTS].to_dict("records")])


def thermal_inputs(inputs):
    current2 = inputs["i_d"]**2+inputs["i_q"]**2
    speed = abs(inputs["motor_speed"])/5000
    product = abs(inputs["u_d"]*inputs["i_d"]+inputs["u_q"]*inputs["i_q"])/20000
    return np.array([1,inputs["ambient"]-inputs["coolant"],current2/10000,speed,speed**2,product],dtype=float)


class ThermalState:
    def __init__(self, tau_s, coefficients, period_s=5):
        self.a = math.exp(-period_s/tau_s)
        self.coefficients = np.asarray(coefficients,dtype=float)
        self.filtered_basis = np.zeros(6)
        self.coolant_reference = None

    def step(self, inputs):
        if self.coolant_reference is None:
            self.coolant_reference = float(inputs["coolant"])
        self.coolant_reference = self.a*self.coolant_reference+(1-self.a)*inputs["coolant"]
        self.filtered_basis = self.a*self.filtered_basis+(1-self.a)*thermal_inputs(inputs)
        return float(self.coolant_reference+self.filtered_basis@self.coefficients)


def thermal_design(frame, tau_s, period_s=5):
    state = ThermalState(tau_s,np.zeros(6),period_s)
    reference,basis = [],[]
    for row in frame[INPUTS].to_dict("records"):
        state.step(row)
        reference.append(state.coolant_reference)
        basis.append(state.filtered_basis.copy())
    return np.asarray(reference),np.asarray(basis)
