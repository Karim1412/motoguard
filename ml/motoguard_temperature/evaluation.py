"""Report every held-out experiment, including startup and out-of-envelope errors."""
from pathlib import Path
import json
import numpy as np
import pandas as pd
from threadpoolctl import threadpool_limits

from .data import TARGET,validate_splits
from .features import features_for_profile
from .models import MODEL_NAMES,predict_profile,outside_envelope


def error_metrics(actual,predicted):
    error=np.asarray(actual)-np.asarray(predicted)
    if not len(error):return {"mae_c":None,"rmse_c":None,"p95_absolute_error_c":None,"max_absolute_error_c":None}
    return {"mae_c":float(np.mean(np.abs(error))),"rmse_c":float(np.sqrt(np.mean(error**2))),
            "p95_absolute_error_c":float(np.quantile(np.abs(error),.95)),"max_absolute_error_c":float(np.max(np.abs(error)))}


def evaluate(bundle,profiles,provenance,output):
    if provenance["sha256"]!=bundle["dataset_sha256"]:raise ValueError("Evaluation dataset differs from the frozen training record")
    validate_splits(bundle["splits"],profiles)
    output=Path(output);output.mkdir(parents=True,exist_ok=True)
    rows=[];predictions={name:{} for name in MODEL_NAMES}
    test=bundle["splits"]["test"]
    all_actual={"post":[],"all":[],"startup":[]}
    errors={name:{"post":[],"all":[],"startup":[],"covered":[],"profiles_covered":[]} for name in MODEL_NAMES}
    input_outside=[];exports=[];demos=[]
    with threadpool_limits(limits=1):
        for pid in test:
            frame=profiles[pid];x=features_for_profile(frame,bundle["config"]["sample_period_s"])
            post=frame.elapsed_s.to_numpy()>=bundle["config"]["warmup_s"]
            actual=frame[TARGET].to_numpy();outside=outside_envelope(frame,bundle)
            for key,mask in [("post",post),("all",np.ones(len(frame),bool)),("startup",~post)]:
                all_actual[key].extend(actual[mask])
            input_outside.extend(outside[post])
            for name in MODEL_NAMES:
                pred=predict_profile(bundle,frame,name,x);predictions[name][pid]=pred
                low,high=bundle["bands"][name]
                covered=(actual>=pred+low)&(actual<=pred+high)
                for key,mask in [("post",post),("all",np.ones(len(frame),bool)),("startup",~post)]:
                    errors[name][key].extend((actual-pred)[mask])
                errors[name]["covered"].extend(covered[post])
                errors[name]["profiles_covered"].append(float(np.mean(covered[post])))
                rows.append({"profile_id":pid,"model":name,"rows":len(frame),"post_warmup_rows":int(post.sum()),
                             **error_metrics(actual[post],pred[post]),
                             "all_time_mae_c":float(np.mean(np.abs(actual-pred))),
                             "startup_mae_c":float(np.mean(np.abs(actual[~post]-pred[~post]))) if (~post).any() else None,
                             "band_coverage":float(np.mean(covered[post])),"input_envelope_fraction":float(np.mean(~outside[post]))})
            selected=predictions[bundle["selected_model"]][pid]
            low,high=bundle["bands"][bundle["selected_model"]]
            exports.append(pd.DataFrame({"profile_id":pid,"elapsed_s":frame.elapsed_s,
                         "observed_winding_c":actual,"predicted_winding_c":selected,
                         "band_lower_c":selected+low,"band_upper_c":selected+high,
                         "post_warmup":post,"in_input_envelope":~outside}))
            indices=np.unique(np.linspace(0,len(frame)-1,min(500,len(frame)),dtype=int))
            demos.append({"profile_id":pid,"duration_s":float(frame.elapsed_s.iloc[-1]),"source":bundle["source"],
                          "points":[{"elapsed_s":float(frame.elapsed_s.iloc[i]),"observed_c":float(actual[i]),
                                     "predicted_c":float(selected[i]),"lower_c":float(selected[i]+low),"upper_c":float(selected[i]+high),
                                     "in_envelope":bool(not outside[i]),"post_warmup":bool(post[i])} for i in indices]})
    table=pd.DataFrame(rows)
    summary={"model_id":bundle["model_id"],"selected_model":bundle["selected_model"],"source":bundle["source"],
             "dataset_sha256":bundle["dataset_sha256"],"target":TARGET,"test_profile_ids":test,
             "test_profiles":len(test),"test_rows":len(all_actual["all"]),"post_warmup_rows":len(all_actual["post"]),
             "total_test_hours":len(all_actual["all"])*bundle["config"]["sample_period_s"]/3600,
             "warmup_s":bundle["config"]["warmup_s"],"input_envelope_fraction_post_warmup":float(1-np.mean(input_outside)),
             "band_nominal_coverage":bundle["config"]["band_nominal_coverage"],"models":{},
             "limits":["Single PMSM test bench; not the MotoGuard analog or industrial motor.",
                       "Current completed-window temperature estimation, not future forecasting.",
                       "No labelled cooling faults: no fault recall or warning lead-time claim.",
                       "Band is an empirical calibration residual band, not a guaranteed probability interval."]}
    for name in MODEL_NAMES:
        err=errors[name];part=table[table.model==name]
        def summarize(key):
            e=np.asarray(err[key]);return error_metrics(e,np.zeros_like(e))
        summary["models"][name]={"post_warmup":summarize("post"),"all_time":summarize("all"),"startup":summarize("startup"),
            "macro_profile_mae_c":float(part.mae_c.mean()),"best_profile_mae_c":float(part.mae_c.min()),
            "worst_profile_mae_c":float(part.mae_c.max()),"worst_profile_id":int(part.loc[part.mae_c.idxmax(),"profile_id"]),
            "band_point_coverage":float(np.mean(err["covered"])),"band_macro_profile_coverage":float(np.mean(err["profiles_covered"])),
            "band_width_c":float(bundle["bands"][name][1]-bundle["bands"][name][0]),
            "validation_macro_mae_c":bundle["validation_scores"][name]}
    (output/"metrics.json").write_text(json.dumps(summary,indent=2)+"\n",encoding="utf-8")
    table.to_csv(output/"per_profile_metrics.csv",index=False)
    pd.concat(exports,ignore_index=True).to_csv(output/"test_predictions.csv",index=False)
    (output/"demo_profiles.json").write_text(json.dumps({"model_id":bundle["model_id"],"profiles":demos},separators=(",",":")))
    _plot(bundle,profiles,predictions,summary,output)
    write_report(bundle,summary,output)
    return summary


def _plot(bundle,profiles,predictions,summary,output):
    import matplotlib
    matplotlib.use("Agg")
    import matplotlib.pyplot as plt
    selected=bundle["selected_model"]
    ids=summary["test_profile_ids"]
    sorted_ids=sorted(ids,key=lambda pid:np.mean(np.abs(
        profiles[pid][TARGET].to_numpy()[profiles[pid].elapsed_s>=bundle["config"]["warmup_s"]]-
        predictions[selected][pid][profiles[pid].elapsed_s>=bundle["config"]["warmup_s"]])))
    chosen=[sorted_ids[0],sorted_ids[len(sorted_ids)//2],sorted_ids[-1]]
    fig,axes=plt.subplots(3,1,figsize=(11,10))
    for ax,pid,label in zip(axes,chosen,["Lowest profile MAE","Middle profile MAE","Highest profile MAE"]):
        frame=profiles[pid];t=frame.elapsed_s.to_numpy()/60;pred=predictions[selected][pid]
        low,high=bundle["bands"][selected]
        ax.axvspan(0,bundle["config"]["warmup_s"]/60,color="#edf0f2",label="Initialization period")
        ax.plot(t,frame[TARGET],color="#205844",lw=1.4,label="Measured winding")
        ax.plot(t,pred,color="#4d7fa9",lw=1.1,label="Predicted winding")
        ax.fill_between(t,pred+low,pred+high,color="#4d7fa9",alpha=.12,label="Empirical reference band")
        ax.set(title=f"Profile {pid} · {label}",xlabel="Elapsed time (min)",ylabel="Temperature (°C)")
        ax.spines[['top','right']].set_visible(False);ax.grid(alpha=.15)
        ax.legend(fontsize=8,ncol=2,loc="upper left")
    fig.suptitle("MotoGuard · held-out measured PMSM recordings\nWinding-temperature estimation — separate from the 12 V prototype",fontsize=14)
    fig.tight_layout(rect=(0,0,1,.95))
    fig.savefig(output/"evaluation.png",dpi=160);fig.savefig(output/"evaluation.svg")
    plt.close(fig)


def write_report(bundle,s,output):
    lines=["# MotoGuard healthy-temperature benchmark", "",
           f"Model `{s['model_id']}` — selected using validation profiles: **{s['selected_model']}**.","",
           "This release uses measured Paderborn PMSM test-bench recordings. It predicts stator winding temperature, not the MotoGuard prototype's IR surface temperature. No physical MotoGuard validation or cooling-fault detection claim follows from this benchmark.","",
           f"Held-out test: {s['test_profiles']} profiles, {s['total_test_hours']:.2f} hours; {s['test_rows']:,} complete 5-second windows.",
           f"Initialization period: first {s['warmup_s']/60:g} minutes of each profile. Both all-time and post-initialization results are reported. No observed target temperature initializes a predictor.","",
           "| Model | Validation macro MAE °C | Test macro MAE °C | Test pooled MAE °C | Test RMSE °C | All-time MAE °C |", "|---|---:|---:|---:|---:|---:|"]
    for name,m in s["models"].items():
        lines.append(f"| {name} | {m['validation_macro_mae_c']:.3f} | {m['macro_profile_mae_c']:.3f} | {m['post_warmup']['mae_c']:.3f} | {m['post_warmup']['rmse_c']:.3f} | {m['all_time']['mae_c']:.3f} |")
    m=s["models"][s["selected_model"]]
    lines += ["","![Measured versus predicted test traces](evaluation.png)","","## What the numbers mean","",
              "- Macro MAE gives every test profile equal weight. Pooled MAE weights every sampled window equally.",
              "- Test errors include inputs outside the fitted envelope; no difficult test samples are silently discarded.",
              f"- {s['input_envelope_fraction_post_warmup']:.1%} of post-initialization test windows fall within the simple training-input envelope. This is not a complete out-of-distribution detector.",
              f"- The selected model's nominal {s['band_nominal_coverage']:.0%} empirical reference band covers {m['band_point_coverage']:.1%} of test windows, or {m['band_macro_profile_coverage']:.1%} when averaged equally across profiles. Width: {m['band_width_c']:.2f} °C.",
              f"- Largest profile-average MAE: {m['worst_profile_mae_c']:.2f} °C on profile {m['worst_profile_id']}. Largest individual post-initialization error: {m['post_warmup']['max_absolute_error_c']:.2f} °C.",
              "- Bands are weighted residual quantiles from independent calibration profiles; their nominal coverage is not guaranteed on new motors or regimes.",
              "- The dataset has no per-row labelled cooling failures. Temperature error is not fault-detection accuracy.",
              "- A lower test score for an unselected candidate is reported honestly; it does not trigger post-test model reselection.","",
              "## Reproducibility","",f"Dataset SHA256: `{s['dataset_sha256']}`.",
              "Profile allocation, configuration, candidate scores and artifact checksum are in artifacts/. The random seed is fixed before fitting. Raw row order is preserved inside each complete experiment. The numeric profile ID and all measured component temperatures are excluded from predictor inputs.","",
              "The thermal reference is a constrained first-order model driven by electrical proxies. Its coefficients are empirical; they are not calibrated physical motor heat capacities or loss measurements. Unknown pre-recording history remains an initialization limitation.","",
              "## Data attribution","","Electric Motor Temperature — Wilhelm Kirchgässner, Oliver Wallscheid, Joachim Böcker, Paderborn University. https://www.kaggle.com/datasets/wkirgsn/electric-motor-temperature . Dataset and redistributed derived data/figures: CC BY-SA 4.0. Original recordings are not bundled; an official-source downloader is included."]
    (Path(output)/"EVALUATION.md").write_text("\n".join(lines)+"\n",encoding="utf-8")
