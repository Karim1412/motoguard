// These test behavior and API contracts, not the factual quality of a live LLM.
import test from 'node:test';
import assert from 'node:assert/strict';
import {RunnableLambda} from '@langchain/core/runnables';
import {answerQuestion,conversationQuery} from '../app/rag.js';
const reply=(answer,basis,extra={})=>RunnableLambda.from(async()=>JSON.stringify({answer,basis,insufficient_context:false,follow_up_questions:[],...extra}));
const document={pageContent:'MotoGuard health is a policy index, not failure probability.',metadata:{id:'health',title:'MotoGuard health score',category:'platform',kind:'platform',url:'/#evidence'}};

test('Greetings and thanks are short, natural and work without a model or sources',async()=>{
 for(const [question,language,pattern] of [['Hi','en',/AI assistant/],['Bonjour !','fr',/assistant IA/],['Merci beaucoup','fr',/plaisir/],['Thank you','en',/welcome/]]){
  const r=await answerQuestion({question,language,documents:[]});
  assert.equal(r.mode,'conversation');assert.equal(r.model,null);assert.equal(r.insufficient_context,false);assert.match(r.answer,pattern);assert.ok(r.answer.length<300);assert.deepEqual(r.sources,[]);
 }
 const identity=await answerQuestion({question:'Are you human?'});assert.match(identity.answer,/AI assistant/);
});

test('A greeting attached to a technical question is not mistaken for small talk',async()=>{
 const r=await answerQuestion({question:'Hi, why is my motor hot?',documents:[]});
 assert.equal(r.mode,'retrieval_only');assert.equal(r.reason,'provider_not_configured');
});

test('General questions with zero retrieval hits still reach the generator',async()=>{
 let prompt;
 const model=RunnableLambda.from(async value=>{prompt=value.toString();return JSON.stringify({answer:'Torque is a turning force: force multiplied by its perpendicular distance from the axis.',basis:'general',insufficient_context:false,follow_up_questions:['How do I calculate torque?']});});
 const r=await answerQuestion({question:'What is torque?',documents:[],modelOverride:model});
 assert.equal(r.mode,'rag');assert.equal(r.basis,'general');assert.match(r.answer,/turning force/);assert.deepEqual(r.sources,[]);assert.equal(r.follow_up_questions.length,1);
 assert.match(prompt,/No matching source passages/);
});

test('Ordinary off-topic questions can get a direct answer without fictional citations',async()=>{
 const r=await answerQuestion({question:'What is the capital of Japan?',documents:[],modelOverride:reply('Tokyo.','general')});
 assert.equal(r.answer,'Tokyo.');assert.equal(r.basis,'general');assert.equal(r.insufficient_context,false);
});

test('Follow-up retrieval retains the topic while a new short subject starts fresh',async()=>{
 const history=[{role:'user',content:'Why is MG-02 in alert?'},{role:'assistant',content:'Previous answer is not retrieval evidence.'}];
 assert.match(conversationQuery('What should I check first?',history),/MG-02/);
 assert.equal(conversationQuery('Capital of Japan?',history),'Capital of Japan?');
 assert.ok(!conversationQuery('Why?',history).includes('Previous answer'));
 const r=await answerQuestion({question:'Capital of Japan?',history,documents:[],modelOverride:reply('Tokyo.','general')});
 assert.equal(r.mode,'rag');assert.equal(r.basis,'general');
});

test('An unsupported specific rating can be clarified without inventing a source',async()=>{
 const r=await answerQuestion({question:'What is the exact maximum temperature of MG-02?',documents:[],modelOverride:reply('I need the motor nameplate or manufacturer manual to establish its rated temperature limit. What is the motor model?','clarification',{insufficient_context:true})});
 assert.equal(r.basis,'clarification');assert.equal(r.insufficient_context,true);assert.equal(r.sources.length,0);assert.ok(!r.reason);
});

test('Unsupported platform facts cannot be passed off as general knowledge',async()=>{
 const r=await answerQuestion({question:'What is MotoGuard model accuracy?',documents:[],modelOverride:reply('MotoGuard achieves 99.9% accuracy.','general')});
 assert.equal(r.reason,'citation_check_failed');assert.ok(!r.answer.includes('99.9%'));
});

test('Sourced and mixed answers require real source IDs, including partial answers',async()=>{
 for(const basis of ['sources','mixed']){
  const invalid=await answerQuestion({question:'Explain the MotoGuard health score',documents:[document],modelOverride:reply('It is a policy index.',basis,{insufficient_context:true})});
  assert.equal(invalid.reason,'citation_check_failed');
 }
 const r=await answerQuestion({question:'Explain the MotoGuard health score',documents:[document],modelOverride:reply('The health score is a policy index. [S1] In general, interpret an index alongside trends.','mixed')});
 assert.equal(r.basis,'mixed');assert.equal(r.sources.length,1);assert.equal(r.sources[0].document_id,'health');
});

test('Malformed or empty model replies never show as successful answers',async()=>{
 for(const payload of [{answer:' ',basis:'general',insufficient_context:false},{answer:'Unknown',basis:'clarification',insufficient_context:false},{answer:'Hello',insufficient_context:false}]){
  const r=await answerQuestion({question:'What is torque?',modelOverride:RunnableLambda.from(async()=>JSON.stringify(payload))});
  assert.equal(r.reason,'invalid_model_response');assert.equal(r.mode,'retrieval_only');
 }
});

test('Follow-up suggestions are bounded and detailed answers receive the selected preference',async()=>{
 let prompt;
 const r=await answerQuestion({question:'What is torque?',language:'fr',detail:'detailed',history:[{role:'user',content:'Explain simply please.'}],modelOverride:RunnableLambda.from(async value=>{prompt=value.toString();return JSON.stringify({answer:'Le couple est une action qui tend à faire tourner un objet.',basis:'general',insufficient_context:false,follow_up_questions:['What is torque?','How can I calculate it?','How can I calculate it?',3,'x'.repeat(161),'What are its units?','Is speed related?']});})});
 assert.match(prompt,/Answer in French/);assert.match(prompt,/selected a detailed explanation/);assert.match(prompt,/Explain simply please/);
 assert.deepEqual(r.follow_up_questions,['How can I calculate it?','What are its units?']);
});

test('Provider failure on a general question does not masquerade as an answer',async()=>{
 const r=await answerQuestion({question:'What is torque?',documents:[],modelOverride:RunnableLambda.from(async()=>{throw Error('internal detail');})});
 assert.equal(r.reason,'provider_unavailable');assert.equal(r.model,null);assert.equal(r.insufficient_context,true);assert.ok(!JSON.stringify(r).includes('internal detail'));
});
