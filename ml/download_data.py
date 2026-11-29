"""Download the frozen public datasets, verifying published project hashes."""
from pathlib import Path
import argparse,json,hashlib,urllib.request
from motoguard_temperature.data import download
ROOT=Path(__file__).resolve().parents[1]
def main():
    p=argparse.ArgumentParser();p.add_argument('dataset',choices=['pmsm','skab','all']);args=p.parse_args()
    if args.dataset in ('pmsm','all'):print(download(ROOT/'data/paderborn/measures_v2.csv'))
    if args.dataset in ('skab','all'):
        manifest=json.loads((ROOT/'data/skab_manifest.json').read_text());expected=json.loads((ROOT/'models/anomaly_metrics.json').read_text())['hashes']
        for name in manifest['files']:
            relative=name.removeprefix('data/');path=ROOT/'data/skab'/relative;path.parent.mkdir(parents=True,exist_ok=True)
            if not path.exists():
                url='https://raw.githubusercontent.com/waico/SKAB/'+manifest['tree_sha']+'/'+name
                with urllib.request.urlopen(url,timeout=90) as r:path.write_bytes(r.read())
            actual=hashlib.sha256(path.read_bytes()).hexdigest()
            if relative in expected and actual!=expected[relative]:raise ValueError('Hash mismatch: '+relative)
        print('Verified',len(expected),'labelled SKAB recordings; dataset license: GPL-3.0 (repository).')
if __name__=='__main__':main()
