"""Official dataset acquisition, strict validation and whole-profile splitting."""
from datetime import datetime, timezone
from pathlib import Path
import hashlib
import json
import shutil
import urllib.request
import zipfile

import numpy as np
import pandas as pd

INPUTS = ["ambient", "coolant", "u_d", "u_q", "motor_speed", "i_d", "i_q"]
TARGET = "stator_winding"
DATASET_URL = "https://www.kaggle.com/datasets/wkirgsn/electric-motor-temperature"
DOWNLOAD_URL = "https://www.kaggle.com/api/v1/datasets/download/wkirgsn/electric-motor-temperature"
OFFICIAL_SHA256 = "78f3d150f0f2ad9c5dc7ff24dd12c00d386ad530f48c1589ad24fcd88867d3ad"


def sha256_file(path):
    h = hashlib.sha256()
    with Path(path).open("rb") as f:
        for block in iter(lambda: f.read(1024*1024), b""):
            h.update(block)
    return h.hexdigest()


def download(output):
    output = Path(output)
    output.parent.mkdir(parents=True, exist_ok=True)
    if output.exists() and sha256_file(output) == OFFICIAL_SHA256:
        return output
    part = output.with_suffix(".download.part")
    request = urllib.request.Request(DOWNLOAD_URL, headers={"User-Agent": "MotoGuard-Temperature/0.2"})
    try:
        with urllib.request.urlopen(request, timeout=60) as response, part.open("wb") as f:
            for block in iter(lambda: response.read(1024*1024), b""):
                f.write(block)
        if not zipfile.is_zipfile(part):
            raise ValueError("Kaggle did not return a ZIP. Download measures_v2.csv from the dataset page and use --csv.")
        with zipfile.ZipFile(part) as archive:
            matches = [i for i in archive.infolist() if Path(i.filename).name == "measures_v2.csv"]
            if len(matches) != 1 or matches[0].file_size > 1024**3:
                raise ValueError("Unexpected dataset archive structure")
            extracted = output.with_suffix(".csv.part")
            with archive.open(matches[0]) as src, extracted.open("wb") as dst:
                shutil.copyfileobj(src, dst)
        if sha256_file(extracted) != OFFICIAL_SHA256:
            extracted.unlink(missing_ok=True)
            raise ValueError("Dataset content differs from this release. Inspect a new version before updating the expected hash.")
        extracted.replace(output)
    finally:
        part.unlink(missing_ok=True)
    return output


def load_config(path):
    config = json.loads(Path(path).read_text(encoding="utf-8"))
    if config["target"] != TARGET or config["selection_metric"] != "macro_profile_mae_after_warmup":
        raise ValueError("This release implements the stator_winding benchmark only")
    period, raw = config["sample_period_s"], config["raw_sample_period_s"]
    if raw != .5 or period < raw or not float(period/raw).is_integer():
        raise ValueError("Aggregation period must be an integer multiple of the raw 0.5-second period")
    fractions = [config[k] for k in ("train_fraction", "validation_fraction", "calibration_fraction")]
    if not all(0 < f < 1 for f in fractions) or sum(fractions) >= 1:
        raise ValueError("Invalid split fractions")
    if not 0 < config["band_nominal_coverage"] < 1 or config["warmup_s"] < 0:
        raise ValueError("Invalid calibration/warmup configuration")
    return config


def load_dataset(path, config, verify_official=True):
    path = Path(path)
    digest = sha256_file(path)
    if verify_official and digest != OFFICIAL_SHA256:
        raise ValueError("CSV does not match the verified measures_v2.csv. Use the official dataset or explicitly allow a custom dataset.")
    frame = pd.read_csv(path)
    required = INPUTS + [TARGET, "profile_id"]
    if not set(required).issubset(frame.columns):
        raise ValueError(f"Missing columns: {sorted(set(required)-set(frame.columns))}")
    values = frame[required].to_numpy(dtype=float)
    if not np.isfinite(values).all():
        raise ValueError("Missing/non-finite values found. Audit them; this pipeline will not silently interpolate targets or drop gaps.")
    if not np.equal(frame.profile_id, np.floor(frame.profile_id)).all():
        raise ValueError("profile_id must be integral")
    frame["profile_id"] = frame.profile_id.astype(int)
    # Original row order is the only temporal ordering supplied by this CSV.
    # Repeated disjoint blocks cannot safely be interpreted as one experiment.
    blocks = frame.loc[frame.profile_id.ne(frame.profile_id.shift()), "profile_id"]
    if blocks.duplicated().any():
        raise ValueError("Interleaved profile blocks: restore original per-profile chronological row order")
    for column, low, high in [(TARGET,-40,250),("ambient",-40,100),("coolant",-40,150)]:
        if not frame[column].between(low, high).all():
            raise ValueError(f"Unexpected {column} range; check units/version")
    step = int(config["sample_period_s"] / config["raw_sample_period_s"])
    profiles, audit_profiles = {}, []
    for pid, group in frame.groupby("profile_id", sort=False):
        complete = len(group) // step * step
        if complete == 0:
            raise ValueError("Profile has no complete aggregation window")
        arr = group[INPUTS+[TARGET]].iloc[:complete].to_numpy(dtype=float)
        # Non-overlapping completed windows; no centered filtering or future values.
        aggregate = arr.reshape(-1,step,len(INPUTS)+1).mean(axis=1)
        reduced = pd.DataFrame(aggregate, columns=INPUTS+[TARGET])
        reduced["elapsed_s"] = (np.arange(len(reduced))+1) * config["sample_period_s"]
        reduced["profile_id"] = int(pid)
        if int(np.sum(reduced.elapsed_s >= config["warmup_s"])) < 30:
            raise ValueError(f"Profile {pid} has insufficient post-warmup observations")
        profiles[int(pid)] = reduced
        audit_profiles.append({"profile_id":int(pid),"raw_rows":len(group),"aggregated_rows":len(reduced),
                               "duration_s":len(group)*.5,"trailing_rows_discarded":len(group)-complete,
                               "first_observed_winding_c":float(group[TARGET].iloc[0]),
                               "first_coolant_c":float(group.coolant.iloc[0])})
    provenance = {
        "source": "paderborn_measured" if digest == OFFICIAL_SHA256 else "custom_unverified",
        "dataset_url": DATASET_URL if digest == OFFICIAL_SHA256 else None,
        "license": "CC BY-SA 4.0" if digest == OFFICIAL_SHA256 else "User must establish rights",
        "authors": "Wilhelm Kirchgässner, Oliver Wallscheid, Joachim Böcker",
        "raw_file": path.name, "sha256":digest, "raw_rows":len(frame),
        "raw_columns":list(frame.columns), "profile_count":len(profiles),
        "recorded_hours":len(frame)*.5/3600, "aggregation_s":config["sample_period_s"],
        "audited_utc":datetime.now(timezone.utc).isoformat(),
        "health_label_note":"Temperature-estimation recordings; no per-row cooling-fault labels or MotoGuard health certification.",
        "profiles":audit_profiles,
    }
    return profiles, provenance


def make_splits(profile_ids, config):
    ids = np.array(sorted(set(int(v) for v in profile_ids)))
    if len(ids) < 20:
        raise ValueError("At least 20 independent profiles are required for this four-way benchmark")
    order = np.random.default_rng(config["seed"]).permutation(ids)
    n = len(order)
    counts = [int(n*config[k]) for k in ("train_fraction","validation_fraction","calibration_fraction")]
    if min(counts) < 2 or n-sum(counts) < 2:
        raise ValueError("Each partition needs at least two complete profiles")
    a,b,c = np.cumsum(counts)
    splits = {name:sorted(int(v) for v in arr) for name,arr in zip(
        ("train","validation","calibration","test"), (order[:a],order[a:b],order[b:c],order[c:]))}
    validate_splits(splits, ids)
    return splits


def validate_splits(splits, profile_ids):
    if set(splits) != {"train","validation","calibration","test"}:
        raise ValueError("Four partitions are required")
    ids = sum(splits.values(), [])
    if len(ids) != len(set(ids)) or set(ids) != set(int(v) for v in profile_ids):
        raise ValueError("Profile partitions overlap or fail to cover the dataset")
    if any(len(v)<2 for v in splits.values()):
        raise ValueError("Insufficient profiles in a partition")
