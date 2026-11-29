"""SKAB whole-experiment evaluation; genuine published point labels, no point adjustment."""
from pathlib import Path
import hashlib,json
import numpy as np
import pandas as pd
import joblib
from sklearn.ensemble import HistGradientBoostingClassifier,IsolationForest
from sklearn.metrics import precision_score,recall_score,f1_score,roc_auc_score,confusion_matrix
from threadpoolctl import threadpool_limits
from build_models import export_hgb,dump,ROOT

CHANNELS=['Accelerometer1RMS','Accelerometer2RMS','Current','Pressure','Temperature','Thermocouple','Voltage','Volume Flow RateRMS']
FEATURES=CHANNELS+[k+'_mean20' for k in CHANNELS]+[k+'_std20' for k in CHANNELS]+[k+'_delta10' for k in CHANNELS]

def features(df):
    x=df[CHANNELS]
    return np.column_stack([x,x.rolling(20,min_periods=1).mean(),x.rolling(20,min_periods=2).std().fillna(0),x-x.shift(10).fillna(x.iloc[0])])

def metrics(y,s,t):
    p=s>=t;tn,fp,fn,tp=confusion_matrix(y,p,labels=[0,1]).ravel()
    return {'precision':float(precision_score(y,p,zero_division=0)),'recall':float(recall_score(y,p,zero_division=0)),'f1':float(f1_score(y,p,zero_division=0)),'false_positive_rate':float(fp/max(1,fp+tn)),'roc_auc':float(roc_auc_score(y,s)),'tp':int(tp),'tn':int(tn),'fp':int(fp),'fn':int(fn),'rows':len(y)}

def main():
    root=ROOT/'data/skab';paths=sorted(p for p in root.rglob('*.csv') if 'anomaly-free' not in str(p))
    rng=np.random.default_rng(1402026);splits={'train':[],'validation':[],'test':[]}
    for group in ['other','valve1','valve2']:
        ids=[str(p.relative_to(root)) for p in paths if p.parent.name==group];order=rng.permutation(ids).tolist();n=len(ids);a=max(1,int(n*.6));b=max(1,int(n*.2))
        splits['train']+=order[:a];splits['validation']+=order[a:a+b];splits['test']+=order[a+b:]
    dump('anomaly_split.json',splits)
    data={};hashes={}
    for p in paths:
        df=pd.read_csv(p,sep=';');pid=str(p.relative_to(root));assert set(df.anomaly.dropna().unique())<={0,1}
        x=features(df);assert np.isfinite(x).all();data[pid]=(df,x,df.anomaly.to_numpy().astype(int));hashes[pid]=hashlib.sha256(p.read_bytes()).hexdigest()
    def arrays(ids):return np.vstack([data[k][1] for k in ids]),np.concatenate([data[k][2] for k in ids])
    x,y=arrays(splits['train']);xv,yv=arrays(splits['validation']);xt,yt=arrays(splits['test'])
    trials=[];best=None
    # Select family settings and threshold using validation labels only.
    for params in json.loads((ROOT/'ml/protocol.json').read_text())['anomaly_candidates']:
        model=HistGradientBoostingClassifier(learning_rate=.06,min_samples_leaf=40,l2_regularization=5,early_stopping=False,random_state=1402026,**params).fit(x,y)
        scores=model.predict_proba(xv)[:,1]
        thresholds=np.r_[np.linspace(.05,.95,37),.98,.99,.995]
        candidates=[(metrics(yv,scores,float(t)),float(t)) for t in thresholds]
        feasible=[c for c in candidates if c[0]['false_positive_rate']<=.05]
        chosen=max(feasible or candidates,key=lambda c:(c[0]['f1'],-c[0]['false_positive_rate']))
        trials.append({**params,'threshold':chosen[1],'validation':chosen[0]})
        print('ANOMALY VALIDATION',json.dumps(trials[-1]),flush=True)
        if best is None or chosen[0]['f1']>best[0]:best=(chosen[0]['f1'],model,chosen[1])
    model,threshold=best[1:];scores=model.predict_proba(xt)[:,1]
    result=metrics(yt,scores,threshold)
    # Honest unsupervised baseline; fit only labelled-normal training samples.
    baseline=IsolationForest(n_estimators=200,random_state=1402026,contamination='auto',n_jobs=1).fit(x[y==0])
    val=-baseline.score_samples(xv);bt=float(np.quantile(val[yv==0],.95));bs=-baseline.score_samples(xt)
    rows=[];replays=[]
    for pid in splits['test']:
        df,fx,fy=data[pid];s=model.predict_proba(fx)[:,1];row={'recording':pid,**metrics(fy,s,threshold)}
        if fy.any():
            onset=int(np.where(fy==1)[0][0]);det=np.where((s>=threshold)&(np.arange(len(s))>=onset)&(fy==1))[0];row['first_labelled_anomaly_detection_delay_s']=int(det[0]-onset) if len(det) else None
        rows.append(row)
        indices=np.unique(np.linspace(0,len(df)-1,min(180,len(df)),dtype=int));replays.append({'recording':pid,'points':[{'t':int(i),'score':float(s[i]),'label':int(fy[i]),'prediction':int(s[i]>=threshold)} for i in indices]})
    report={'name':'Enhanced process anomaly detector','dataset':'Skoltech Anomaly Benchmark (SKAB)','source':'real labelled pump-system experiments','features':FEATURES,'threshold':threshold,'split':splits,'test':result,'baseline':metrics(yt,bs,bt),'baseline_threshold':bt,'candidates':trials,'per_recording':rows,'hashes':hashes,'limits':'Single laboratory pump system. Not sensor-fault labels, not cross-motor field validation. No point adjustment; all test points scored. Threshold selected with validation normal false-positive target 5%; test rate may differ.'}
    dump('anomaly_metrics.json',report);dump('anomaly.json',{'profile':'skab_process_anomaly_v1','feature_names':FEATURES,'threshold':threshold,'regressor':export_hgb(model)});dump('anomaly_replay.json',replays)
    dump('anomaly_parity.json',[{'features':xt[i].tolist(),'score':float(scores[i])} for i in np.linspace(0,len(xt)-1,25,dtype=int)])
    joblib.dump(model,ROOT/'ml/anomaly.joblib',compress=3)
    print('ANOMALY TEST',json.dumps(result),'BASELINE',json.dumps(report['baseline']),flush=True)

if __name__=='__main__':
    with threadpool_limits(limits=1):main()
