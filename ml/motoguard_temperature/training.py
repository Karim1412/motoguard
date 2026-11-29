"""Frozen grouped experiment: train -> select -> calibrate -> held-out evaluation."""
from datetime import datetime,timezone
from pathlib import Path
import hashlib
import json
import platform

import joblib
import numpy as np
import scipy
from scipy.optimize import lsq_linear
import sklearn
from sklearn.ensemble import HistGradientBoostingRegressor
from sklearn.linear_model import Ridge
from sklearn.pipeline import make_pipeline
from sklearn.preprocessing import StandardScaler
from threadpoolctl import threadpool_limits

from .data import INPUTS,TARGET,load_config,load_dataset,make_splits,sha256_file
from .features import FEATURE_NAMES,features_for_profile,thermal_design
from .models import MODEL_NAMES,predict_profile


def macro_mae(profiles,predictions,ids,warmup_s):
    errors=[]
    for pid in ids:
        frame=profiles[pid]
        mask=frame.elapsed_s.to_numpy()>=warmup_s
        if not mask.any():raise ValueError("Profile has no eligible evaluation rows")
        errors.append(float(np.mean(np.abs(frame[TARGET].to_numpy()[mask]-predictions[pid][mask]))))
    return float(np.mean(errors))


def training_arrays(profiles,features,ids,warmup_s):
    arrays,targets,weights=[],[],[]
    for pid in ids:
        frame=profiles[pid]
        mask=frame.elapsed_s.to_numpy()>=warmup_s
        arrays.append(features[pid][mask])
        targets.append(frame[TARGET].to_numpy()[mask])
        weights.append(np.full(int(mask.sum()),1/int(mask.sum())))
    w=np.concatenate(weights)
    w=w/np.mean(w)
    return np.vstack(arrays),np.concatenate(targets),w


def fit_thermal(profiles,splits,config,progress=print):
    train_ids,val_ids=splits["train"],splits["validation"]
    candidates=[]
    for tau in config["thermal_tau_candidates_s"]:
        progress(f"Fitting thermal reference: tau={tau} s",flush=True)
        designs={pid:thermal_design(profiles[pid],tau,config["sample_period_s"]) for pid in train_ids+val_ids}
        xs,ys,ws=[],[],[]
        for pid in train_ids:
            frame=profiles[pid]
            mask=frame.elapsed_s.to_numpy()>=config["warmup_s"]
            base,basis=designs[pid]
            xs.append(basis[mask]);ys.append((frame[TARGET].to_numpy()-base)[mask])
            ws.append(np.full(int(mask.sum()),1/int(mask.sum())))
        weight=np.concatenate(ws);weight/=np.mean(weight)
        a=np.vstack(xs)*np.sqrt(weight[:,None]);b=np.concatenate(ys)*np.sqrt(weight)
        # Coolant/ambient blend is bounded; loss proxies have nonnegative effects.
        fit=lsq_linear(a,b,bounds=([-50,0,0,0,0,0],[150,1,500,500,500,500]),tol=1e-7)
        if not fit.success:raise ValueError("Constrained thermal fit failed")
        preds={pid:designs[pid][0]+designs[pid][1]@fit.x for pid in val_ids}
        score=macro_mae(profiles,preds,val_ids,config["warmup_s"])
        candidates.append({"tau_s":float(tau),"coefficients":fit.x.tolist(),"validation_macro_mae_c":score})
    best=min(candidates,key=lambda c:c["validation_macro_mae_c"])
    return best,candidates


def weighted_quantile(values,weights,q):
    order=np.argsort(values)
    values=np.asarray(values)[order];weights=np.asarray(weights)[order]
    cumulative=(np.cumsum(weights)-.5*weights)/np.sum(weights)
    return float(np.interp(q,cumulative,values))


def train(csv_path,output,config_path="config/experiment.json",verify_official=True):
    config=load_config(config_path)
    output=Path(output);output.mkdir(parents=True,exist_ok=True)
    progress=print
    progress("Loading and auditing measured profiles…",flush=True)
    profiles,provenance=load_dataset(csv_path,config,verify_official)
    splits=make_splits(profiles,config)
    # Commit the data allocation before any fitting or target-based model selection.
    (output/"split_manifest.json").write_text(json.dumps({"dataset_sha256":provenance["sha256"],"seed":config["seed"],"partitions":splits},indent=2)+"\n")
    (output/"data_audit.json").write_text(json.dumps(provenance,indent=2)+"\n")
    development=splits["train"]+splits["validation"]+splits["calibration"]
    progress(f"Profiles: { {k:len(v) for k,v in splits.items()} }; building causal features",flush=True)
    # Test features/targets are not accessed by any fit or calibration operation.
    features={pid:features_for_profile(profiles[pid],config["sample_period_s"]) for pid in development}
    with threadpool_limits(limits=1):
        thermal,thermal_candidates=fit_thermal(profiles,splits,config,progress)
        x_train,y_train,weights=training_arrays(profiles,features,splits["train"],config["warmup_s"])
        models={};candidates=[]
        val_ids=splits["validation"]
        for alpha in config["ridge_alphas"]:
            progress(f"Training Ridge: alpha={alpha}",flush=True)
            model=make_pipeline(StandardScaler(),Ridge(alpha=alpha))
            model.fit(x_train,y_train,ridge__sample_weight=weights)
            preds={pid:model.predict(features[pid]) for pid in val_ids}
            score=macro_mae(profiles,preds,val_ids,config["warmup_s"])
            candidates.append({"family":"ridge","alpha":alpha,"validation_macro_mae_c":score})
            if "ridge" not in models or score<models["ridge"][0]:models["ridge"]=(score,model)
        temp_bundle={"config":config,"thermal":thermal}
        phys={pid:predict_profile(temp_bundle,profiles[pid],"thermal_reference") for pid in development}
        augmented={pid:np.column_stack([features[pid],phys[pid],phys[pid]-profiles[pid].coolant.to_numpy()]) for pid in development}
        hybrid_train,_,_=training_arrays(profiles,augmented,splits["train"],config["warmup_s"])
        phys_train=np.concatenate([phys[pid][profiles[pid].elapsed_s.to_numpy()>=config["warmup_s"]] for pid in splits["train"]])
        for family in ("hist_gradient_boosting","hybrid"):
            for params in config["boosting_candidates"]:
                progress(f"Training {family}: {params}",flush=True)
                model=HistGradientBoostingRegressor(loss="squared_error",learning_rate=.05,
                    min_samples_leaf=50,l2_regularization=10,early_stopping=False,random_state=config["seed"],**params)
                model.fit(hybrid_train if family=="hybrid" else x_train,
                          y_train-phys_train if family=="hybrid" else y_train,sample_weight=weights)
                preds={pid:(phys[pid]+model.predict(augmented[pid]) if family=="hybrid" else model.predict(features[pid])) for pid in val_ids}
                score=macro_mae(profiles,preds,val_ids,config["warmup_s"])
                candidates.append({"family":family,**params,"validation_macro_mae_c":score})
                if family not in models or score<models[family][0]:models[family]=(score,model)
        validation_scores={"coolant_baseline":macro_mae(profiles,{pid:profiles[pid].coolant.to_numpy() for pid in val_ids},val_ids,config["warmup_s"]),
                           "thermal_reference":thermal["validation_macro_mae_c"],**{k:v[0] for k,v in models.items()}}
        best_score=min(validation_scores.values())
        # A simpler family wins a near tie (within 1% of the best validation MAE).
        selected=next(name for name in MODEL_NAMES if validation_scores[name]<=best_score*1.01)
        bundle={"format_version":2,"profile":"pmsm_public_winding_v1","target":TARGET,
                "source":provenance["source"],"selected_model":selected,"config":config,"thermal":thermal,
                "models":{k:v[1] for k,v in models.items()},"feature_names":FEATURE_NAMES,
                "input_columns":INPUTS,"splits":splits,"dataset_sha256":provenance["sha256"],
                "dataset_url":provenance["dataset_url"],"validation_scores":validation_scores,
                "selection_candidates":candidates,"thermal_candidates":thermal_candidates,
                "created_utc":datetime.now(timezone.utc).isoformat(),
                "versions":{"python":platform.python_version(),"numpy":np.__version__,"sklearn":sklearn.__version__,"scipy":scipy.__version__,"joblib":joblib.__version__}}
        progress(f"Selected on validation: {selected}; calibrating empirical reference bands",flush=True)
        bands={}
        alpha=1-config["band_nominal_coverage"]
        for family in MODEL_NAMES:
            residuals,band_weights=[],[]
            for pid in splits["calibration"]:
                frame=profiles[pid];mask=frame.elapsed_s.to_numpy()>=config["warmup_s"]
                pred=predict_profile(bundle,frame,family,features[pid])
                residuals.extend((frame[TARGET].to_numpy()-pred)[mask])
                band_weights.extend(np.full(int(mask.sum()),1/int(mask.sum())))
            bands[family]=[weighted_quantile(residuals,band_weights,alpha/2),weighted_quantile(residuals,band_weights,1-alpha/2)]
        bundle["bands"]=bands
        envelope={}
        for name in INPUTS:
            values=np.concatenate([profiles[pid][name].to_numpy() for pid in splits["train"]])
            low,high=float(np.min(values)),float(np.max(values));margin=max(.5,.05*(high-low))
            envelope[name]=[low-margin,high+margin]
        bundle["input_envelope"]=envelope
    source_hash=hashlib.sha256()
    for name in ("data.py","features.py","models.py","training.py"):
        source_hash.update((Path(__file__).parent/name).read_bytes())
    bundle["implementation_sha256"]=source_hash.hexdigest()
    signature={k:bundle[k] for k in ("dataset_sha256","splits","config","thermal","bands","selected_model","implementation_sha256")}
    signature["models_hash"]=joblib.hash(bundle["models"])
    bundle["model_id"]="mg-pmsm-v2-"+hashlib.sha256(json.dumps(signature,sort_keys=True).encode()).hexdigest()[:12]
    joblib.dump(bundle,output/"model.joblib",compress=3)
    meta={k:v for k,v in bundle.items() if k!="models"}
    meta["model_sha256"]=sha256_file(output/"model.joblib")
    (output/"metadata.json").write_text(json.dumps(meta,indent=2)+"\n",encoding="utf-8")
    progress("Model frozen. Held-out evaluation can now run.",flush=True)
    return bundle,profiles,provenance
