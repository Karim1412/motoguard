import fs from 'node:fs';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import {chunkDocument} from '../app/rag.js';
const root=path.resolve(path.dirname(fileURLToPath(import.meta.url)),'..');
export async function loadKnowledge(){
 const sources=[
  ['mg-overview','MotoGuard overview and team workflow','README.md','/#overview'],
  ['mg-validation','MotoGuard model accuracy, datasets and validation boundaries','docs/VALIDATION.md','/#evidence'],
  ['mg-training','MotoGuard training and model profiles','docs/TRAINING.md','/#evidence'],
  ['mg-api','MotoGuard API and inference interfaces','docs/API.md','/#assistant'],
  ['mg-hardware','MotoGuard hardware handoff and sensor contracts','docs/HARDWARE_HANDOFF.md','/#fleet'],
  ['mg-demo','MotoGuard jury demonstration guide','docs/DEMO_GUIDE.md','/#overview'],
  ['mg-assistant','MotoGuard assistant capabilities, privacy and model setup','docs/ASSISTANT.md','/#assistant']
 ];
 const platform=sources.filter(s=>fs.existsSync(path.join(root,s[2]))).map(([id,title,file,url])=>({id,title,content:fs.readFileSync(path.join(root,file),'utf8'),category:'platform',kind:'platform',url,source:'MotoGuard project · '+file,tags:['MotoGuard','platform','prototype'],reviewed_at:'2026-11-30'}));
 const industrial=JSON.parse(fs.readFileSync(path.join(root,'knowledge/industrial.json'),'utf8')).articles;
 const documents=[...platform,...industrial];
 for(const doc of documents)doc.chunks=await chunkDocument(doc);
 return documents;
}
