// Loaded before the test files. Never send test data to a remote model or tracing service.
process.env.LANGSMITH_TRACING='false';
process.env.LANGCHAIN_TRACING_V2='false';
const originalFetch=globalThis.fetch;
globalThis.fetch=(input,options)=>{
 const url=new URL(typeof input==='string'||input instanceof URL?String(input):input.url);
 if(!['127.0.0.1','localhost','[::1]'].includes(url.hostname))throw new Error('External network is disabled for tests; inject a mock provider transport.');
 return originalFetch(input,options);
};
