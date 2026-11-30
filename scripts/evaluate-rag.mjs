import fs from 'node:fs';
import {loadKnowledge} from './knowledge.mjs';
import {MotoGuardRetriever} from '../app/rag.js';
const docs=await loadKnowledge();
const suite=JSON.parse(fs.readFileSync(new URL('../knowledge/evaluation.json',import.meta.url),'utf8'));
const results=[];
for(const c of suite.cases){const hits=await new MotoGuardRetriever({documents:docs.flatMap(d=>d.chunks),scope:c.scope,k:5}).invoke(c.question);results.push({...c,retrieved:hits.map(h=>h.metadata.id),hit:hits.some(h=>h.metadata.id===c.expected)});}
const result={evaluated_at:new Date().toISOString(),scope:suite.description,documents:docs.length,chunks:docs.reduce((s,d)=>s+d.chunks.length,0),queries:results.length,top5_hits:results.filter(r=>r.hit).length,top5_hit_rate:results.filter(r=>r.hit).length/results.length,live_model_evaluated:false,results};
fs.writeFileSync(new URL('../knowledge/retrieval-evaluation.json',import.meta.url),JSON.stringify(result,null,2)+'\n');
console.log(JSON.stringify({queries:result.queries,top5_hits:result.top5_hits,top5_hit_rate:result.top5_hit_rate,misses:results.filter(r=>!r.hit),live_model_evaluated:false},null,2));
