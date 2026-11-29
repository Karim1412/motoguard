"""Reproducible public-data workflow; no cloud service is needed for inference."""
import argparse
import json
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description="MotoGuard measured PMSM temperature benchmark")
    sub = parser.add_subparsers(dest="command", required=True)
    get = sub.add_parser("download", help="Download and verify the official measures_v2.csv")
    get.add_argument("--output", default="data/raw/measures_v2.csv")
    for name in ("audit", "train", "evaluate", "pipeline"):
        cmd = sub.add_parser(name)
        cmd.add_argument("--csv", default="data/raw/measures_v2.csv")
        cmd.add_argument("--config", default="config/temperature_experiment.json")
        cmd.add_argument("--artifacts", default="ml/temperature_artifacts")
        cmd.add_argument("--reports", default="reports")
    predict = sub.add_parser("predict-csv", help="Predict a new contiguous series of completed 5-second input means")
    predict.add_argument("--input", required=True)
    predict.add_argument("--output", required=True)
    predict.add_argument("--artifacts", default="ml/temperature_artifacts")
    args = parser.parse_args()
    if args.command == "download":
        from .data import download
        print(download(args.output).resolve())
    elif args.command == "predict-csv":
        predict_csv(args.input, args.output, args.artifacts)
    elif args.command == "audit":
        from .data import load_config, load_dataset
        _, audit = load_dataset(args.csv, load_config(args.config))
        print(json.dumps(audit, indent=2))
    elif args.command in ("train", "pipeline"):
        from .training import train
        bundle, profiles, provenance = train(args.csv, args.artifacts, args.config)
        if args.command == "pipeline":
            from .evaluation import evaluate
            summary = evaluate(bundle, profiles, provenance, args.reports)
            print(json.dumps(summary["models"][bundle["selected_model"]], indent=2))
        print(f"Saved {bundle['model_id']} to {Path(args.artifacts).resolve()}")
    elif args.command == "evaluate":
        from .data import load_dataset
        from .models import load_bundle
        from .evaluation import evaluate
        bundle = load_bundle(args.artifacts)
        profiles, provenance = load_dataset(args.csv, bundle["config"])
        summary = evaluate(bundle, profiles, provenance, args.reports)
        print(json.dumps(summary["models"][bundle["selected_model"]], indent=2))


def predict_csv(input_path, output_path, artifact_dir):
    import pandas as pd
    from .inference import Predictor, Window
    from .models import load_bundle
    if Path(input_path).resolve() == Path(output_path).resolve():
        raise ValueError("Input and output CSV paths must differ")
    frame = pd.read_csv(input_path)
    required = set(Window.model_fields) - {"observed_winding_c"}
    if not required.issubset(frame.columns):
        raise ValueError(f"Missing columns: {sorted(required - set(frame.columns))}")
    if set(frame.columns) - set(Window.model_fields):
        raise ValueError("Unexpected columns. Use one input-only session CSV, with an optional observed_winding_c column.")
    predictor = Predictor(load_bundle(artifact_dir))
    results = [predictor.step(Window.model_validate(row)) for row in frame.to_dict("records")]
    if not results:
        raise ValueError("Input has no windows")
    output = Path(output_path)
    output.parent.mkdir(parents=True, exist_ok=True)
    pd.DataFrame(results).to_csv(output, index=False)
    print(f"Wrote {len(results)} predictions to {output.resolve()}")
