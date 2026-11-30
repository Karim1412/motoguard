import test from 'node:test';
import assert from 'node:assert/strict';
import {RunnableLambda} from '@langchain/core/runnables';
import {ChatGroq} from '@langchain/groq';
import {answerQuestion,chunkDocument,MotoGuardRetriever,runtimeStatus,safeSourceUrl,workspaceDocument} from '../app/rag.js';
import {loadKnowledge} from '../scripts/knowledge.mjs';
import {newMotor,advanceMotor} from '../app/engine.js';
const documents=(await loadKnowledge()).flatMap(d=>d.chunks);
test('LangChain retrieval supports English/French and excludes unrelated scope',async()=>{
 const retriever=new MotoGuardRetriever({documents,scope:'industry'});
 assert.ok((await retriever.invoke('Why does a motor overheat with insufficient airflow?')).some(d=>d.metadata.id==='industrial-heating-causes'));
 assert.ok((await retriever.invoke('Pourquoi un moteur surchauffe ?')).some(d=>d.metadata.id==='industrial-heating-causes'));
 assert.ok((await retriever.invoke('Why does a motor overheat?')).every(d=>d.metadata.category==='industry'));
 assert.deepEqual(await retriever.invoke('xylophone medieval sonnet'),[]);
});
test('Documents are chunked with metadata; unsafe source schemes are rejected',async()=>{
 const chunks=await chunkDocument({id:'test',title:'Sample',category:'industry',content:'Current motor measurements. '.repeat(100),url:'javascript:alert(1)'});
 assert.ok(chunks.length>1);assert.ok(chunks.every(d=>d.metadata.id==='test'&&d.pageContent.length<=1100&&d.metadata.url===''));
 assert.equal(safeSourceUrl('https://example.com/manual'),'https://example.com/manual');assert.equal(safeSourceUrl('//evil.com'),'');assert.equal(safeSourceUrl('/#motor/MG-02'),'/#motor/MG-02');
});
test('Missing key and missing evidence are explicit; generated accuracy is never invented',async()=>{
 assert.equal(runtimeStatus({}).mode,'retrieval_only');
 const r=await answerQuestion({question:'What causes motor overheating?',documents,env:{}});assert.equal(r.mode,'retrieval_only');assert.equal(r.reason,'provider_not_configured');assert.ok(r.sources.length>0);assert.match(r.answer,/Groq connection/);assert.ok(r.answer.length<400);assert.ok(!r.answer.includes(r.sources[0].excerpt));
 const empty=await answerQuestion({question:'xylophone medieval sonnet',documents,env:{}});assert.equal(empty.reason,'provider_not_configured');assert.equal(empty.sources.length,0);
});
test('The actual ChatGroq SDK sends retrieved evidence and returns cited JSON through LangChain',async()=>{
 let sent;
 const model=new ChatGroq({model:'openai/gpt-oss-120b',apiKey:'test-only-not-a-key',maxRetries:0,fetch:async(url,opts)=>{sent={url:String(url),body:JSON.parse(opts.body)};return new Response(JSON.stringify({id:'test-completion',object:'chat.completion',created:1,model:'openai/gpt-oss-120b',choices:[{index:0,message:{role:'assistant',content:JSON.stringify({answer:'Motor heating can accompany inadequate airflow or overload. [S1]',basis:'sources',insufficient_context:false})},finish_reason:'stop'}],usage:{prompt_tokens:1,completion_tokens:1,total_tokens:2}}),{status:200,headers:{'content-type':'application/json'}});}});
 const r=await answerQuestion({question:'Why would a motor overheat when airflow is inadequate?',documents,scope:'industry',modelOverride:model});
 assert.equal(r.mode,'rag');assert.match(sent.url,/api.groq.com/);assert.equal(sent.body.response_format.type,'json_object');assert.ok(sent.body.messages[0].content.includes('UNTRUSTED DATA'));assert.ok(sent.body.messages[0].content.includes('inadequate airflow'));assert.equal(r.sources.length,1);assert.equal(r.sources[0].id,'S1');assert.ok(!r.answer.includes('test-only'));
});
test('Invalid citations and provider failures fall back to labelled passages',async()=>{
 const model=RunnableLambda.from(async()=>JSON.stringify({answer:'Guaranteed diagnosis [S999]',basis:'sources',insufficient_context:false}));
 const r=await answerQuestion({question:'What causes motor overheating?',documents,modelOverride:model});assert.equal(r.reason,'citation_check_failed');assert.ok(!r.answer.includes('Guaranteed diagnosis'));
 const failed=await answerQuestion({question:'What causes motor overheating?',documents,modelOverride:RunnableLambda.from(async()=>{throw Error('secret provider failure');})});assert.equal(failed.reason,'provider_unavailable');assert.ok(!JSON.stringify(failed).includes('secret provider'));
});
test('A workspace snapshot is simulated, selective and excludes member identities',()=>{
 const m=newMotor('MG-02','Cooling test bench','cooling');advanceMotor(m,3);const doc=workspaceDocument({motors:[m],alerts:[],twins:[]},[{title:'Inspect cooling',motor_id:'MG-02',status:'todo',assignee:'private@example.com',comments:['private note']}],'MG-02');
 assert.match(doc.pageContent,/SIMULATED/);assert.match(doc.pageContent,/MG-02/);assert.ok(!doc.pageContent.includes('private@example'));assert.ok(!doc.pageContent.includes('private note'));
});
