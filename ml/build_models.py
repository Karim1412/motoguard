"""Train the 60-second forecast on measured data; export exact tree scoring to JS."""
from pathlib import Path
import json,sys,hashlib
import numpy as np
import pandas as pd
import joblib
from sklearn.ensemble import HistGradientBoostingRegressor
from threadpoolctl import threadpool_limits
from motoguard_temperature.data import load_dataset
from motoguard_temperature.features import features_for_profile
from motoguard_temperature.models import load_bundle,predict_profile

ROOT=Path(__file__).resolve().parents[1]

def export_hgb(model):
    trees=[]
    for stage in model._predictors:
        tree=stage[0].nodes
        trees.append([[int(n['is_leaf']),int(n['feature_idx']),float(n['num_threshold']),int(n['left']),int(n['right']),float(n['value']),int(n['missing_go_to_left'])] for n in tree])
    return {'base':float(model._baseline_prediction.ravel()[0]),'trees':trees}

def dump(name,data):
    (ROOT/'models'/name).write_text(json.dumps(data,separators=(',',':'),allow_nan=False))

def forecast_features(frame,x,physics):
    y=frame.stator_winding
    lag=y.shift(12).fillna(y.iloc[0])
    return np.column_stack([x,y,y-lag,y.ewm(alpha=1-np.exp(-5/60),adjust=False).mean(),y-physics])

def temperature(csv):
    b=load_bundle(ROOT/'ml/temperature_artifacts')
    p,a=load_dataset(csv,b['config'])
    protocol=json.loads((ROOT/'ml/protocol.json').read_text())
    data={}
    for pid,f in p.items():
        x=features_for_profile(f);phys=predict_profile(b,f,'thermal_reference')
        fx=forecast_features(f,x,phys)
        eligible=(f.elapsed_s.to_numpy()>=600)&(np.arange(len(f))<len(f)-12)
        target=f.stator_winding.shift(-12).to_numpy()-f.stator_winding.to_numpy()
        data[pid]=(fx,eligible,target)
    def arrays(ids):
        xs=[];ys=[];ws=[]
        for pid in ids:
            x,m,y=data[pid];xs.append(x[m]);ys.append(y[m]);ws.append(np.full(m.sum(),1/m.sum()))
        w=np.concatenate(ws);w/=w.mean()
        return np.vstack(xs),np.concatenate(ys),w
    X,y,w=arrays(b['splits']['train']);best=None;trials=[]
    for settings in protocol['forecast_candidates']:
        model=HistGradientBoostingRegressor(learning_rate=.05,min_samples_leaf=50,l2_regularization=10,early_stopping=False,random_state=1402026,**settings)
        model.fit(X,y,sample_weight=w)
        score=np.mean([np.abs(model.predict(data[pid][0][data[pid][1]])-data[pid][2][data[pid][1]]).mean() for pid in b['splits']['validation']])
        trials.append({**settings,'validation_macro_mae_c':float(score)})
        print('Forecast validation',trials[-1],flush=True)
        if best is None or score<best[0]:best=(score,model)
    model=best[1]
    residual=[]
    for pid in b['splits']['calibration']:
        x,m,y=data[pid];residual.extend(y[m]-model.predict(x[m]))
    band=np.quantile(residual,[.05,.95]).tolist()
    rows=[];all_e=[];all_p=[];covered=[];examples=[]
    for pid in b['splits']['test']:
        x,m,y=data[pid];pred=model.predict(x[m]);e=y[m]-pred
        all_e.extend(e);all_p.extend(y[m]);covered.extend((e>=band[0])&(e<=band[1]))
        rows.append({'profile':pid,'mae_c':float(np.abs(e).mean()),'persistence_mae_c':float(np.abs(y[m]).mean())})
        if pid in [9,26,47,57]:
            indices=np.where(m)[0][::max(1,int(m.sum()/130))]
            examples.append({'profile':pid,'source':'measured','points':[{'t':float(p[pid].elapsed_s.iloc[i]),'actual':float(p[pid].stator_winding.iloc[i+12]),'prediction':float(p[pid].stator_winding.iloc[i]+model.predict(x[i:i+1])[0]),'baseline':float(p[pid].stator_winding.iloc[i])} for i in indices]})
    metrics={'name':'60-second temperature forecast','dataset':'Paderborn Electric Motor Temperature','source':'real measured motor data','target':'stator winding temperature 60 seconds ahead','split':b['splits'],'horizon_s':60,'mae_c':float(np.abs(all_e).mean()),'macro_mae_c':float(np.mean([v['mae_c'] for v in rows])),'rmse_c':float(np.sqrt(np.mean(np.array(all_e)**2))),'persistence_mae_c':float(np.abs(all_p).mean()),'band_coverage':float(np.mean(covered)),'band_offsets':band,'rows':len(all_e),'per_profile':rows,'candidates':trials,'limits':'Same motor bench; 10-minute initialization. Unknown future load changes. Not an intervention-effect model.'}
    joblib.dump(model,ROOT/'ml/forecast.joblib',compress=3)
    dump('forecast_metrics.json',metrics);dump('forecast.json',export_hgb(model));dump('forecast_replay.json',examples)
    dump('temperature.json',{'model_id':b['model_id'],'thermal':b['thermal'],'bands':b['bands']['hybrid'],'envelope':b['input_envelope'],'regressor':export_hgb(b['models']['hybrid'])})
    parity=[]
    for pid in [9,47]:
        frame=p[pid].iloc[:160]
        preds=predict_profile(b,frame)
        for i,row in frame.iterrows():
            parity.append({'profile':pid,'inputs':{k:float(row[k]) for k in b['input_columns']},'observed':float(row.stator_winding),'temperature':float(preds[i]),'forecast':float(row.stator_winding+model.predict(data[pid][0][i:i+1])[0])})
    dump('parity.json',parity)
    print('FORECAST TEST:',json.dumps(metrics),flush=True)

if __name__=='__main__':
    with threadpool_limits(limits=1):temperature(sys.argv[1])
