import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { googleGenerativeAIApi } from '@earendil-works/pi-ai/api/google-generative-ai.lazy';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { MemoryStore } from '../memory/memory-store.ts';
import { evolveRouted } from '../memory/scheduler.ts';
import { completeMemory } from './pi-api.ts';

const model = <A extends string>(provider: string, id: string, api: A, baseUrl: string) => ({ id, name: id, api, provider, baseUrl, reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 128_000, maxTokens: 16_384 });
const key = (apiKey: string) => ({ apiKey: { name: 'synthetic', resolve: async () => ({ auth: { apiKey } }) } });

test('real HTTP quota response switches to another Pi provider with its own auth, not a sibling model', async () => {
 const dir = mkdtempSync(join(tmpdir(), 'pme-fallback-http-'));
 const calls: string[] = [];
 const server = createServer(async (req, res) => {
  let text = ''; for await (const chunk of req) text += chunk;
  const body = JSON.parse(text); calls.push(body.model);
  assert.ok(!body.tools?.length);
  if (req.url?.startsWith('/primary/')) {
   assert.equal(req.headers.authorization, 'Bearer synthetic-primary');
   res.writeHead(429, {'content-type':'application/json'});
   res.end(JSON.stringify({error:{code:'insufficient_quota',message:'private-secret'}}));
  } else {
   assert.equal(req.headers.authorization, 'Bearer synthetic-backup');
   res.writeHead(200, {'content-type':'text/event-stream'});
   const chunk = (delta: object, reason: string | null) => `data: ${JSON.stringify({id:'fixture',object:'chat.completion.chunk',model:body.model,choices:[{index:0,delta,finish_reason:reason}]})}\n\n`;
   res.end(chunk({role:'assistant',content:'{"memories":[{"kind":"fact","content":"Atlas uses SQLite."}]}'},null) + chunk({},'stop') + 'data: [DONE]\n\n');
  }
 });
 await new Promise<void>(resolve => server.listen(0,'127.0.0.1',resolve));
 const port = (server.address() as {port:number}).port;
 let s: MemoryStore | undefined;
 try {
  const at = `http://127.0.0.1:${port}`;
  const primary = model('fixture-primary','primary','openai-completions',`${at}/primary/v1`), sibling = model('fixture-primary','sibling','openai-completions',`${at}/primary/v1`);
  const backup = model('fixture-backup','backup','openai-completions',`${at}/backup/v1`);
  const models = createModels();
  models.setProvider(createProvider({id:'fixture-primary',auth:key('synthetic-primary'),models:[primary,sibling],api:openAICompletionsApi()}));
  models.setProvider(createProvider({id:'fixture-backup',auth:key('synthetic-backup'),models:[backup],api:openAICompletionsApi()}));
  const ctx = {model:primary,modelRegistry:Object.assign(models,{getAvailable:()=>[primary,sibling,backup]})};
  writeFileSync(join(dir,'recovery.json'),JSON.stringify({fallbackModels:['fixture-backup/backup']}));
  s = new MemoryStore(dir);
  s.capture({id:'fixture',kind:'user',scope:'/fixture',content:'Remember Atlas uses SQLite.',createdAt:new Date().toISOString()});
  assert.equal(await evolveRouted(s,'fixture',ctx,AbortSignal.timeout(5000)),true);
  assert.deepEqual(calls,['primary','backup']); assert.equal(ctx.model,primary);
  assert.equal(s.readMemories()[0].content,'Atlas uses SQLite.'); assert.match(s.history()[0].reason,/fixture-backup\/backup/);
  assert.ok(!s.status().includes('private-secret')); assert.match(s.status(),/quota/);
 } finally { s?.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(()=>resolve())); rmSync(dir,{recursive:true,force:true}); }
});

test('Google SDK error JSON is decoded without injecting unsupported fetch or matching prose', async () => {
 let calls = 0;
 const server = createServer(async (req,res) => {
  for await (const _ of req) { /* drain */ } calls++;
  res.writeHead(429,{'content-type':'application/json'});
  res.end(JSON.stringify({error:{code:429,status:'RESOURCE_EXHAUSTED',message:'private-secret'}}));
 });
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try {
  const port = (server.address() as {port:number}).port;
  const gemini = model('fixture-google','gemini-fixture','google-generative-ai',`http://127.0.0.1:${port}`);
  const models = createModels();
  models.setProvider(createProvider({id:'fixture-google',auth:key('synthetic-google'),models:[gemini],api:googleGenerativeAIApi()}));
  const ctx = {model:gemini,modelRegistry:Object.assign(models,{getAvailable:()=>[gemini]})};
  await assert.rejects(completeMemory(ctx,'Synthetic system','Synthetic input',AbortSignal.timeout(5000)),(e:any)=>{
   assert.equal(e.code,'rate_limit'); assert.equal(e.diagnostic.httpStatus,429); assert.ok(!JSON.stringify(e).includes('private-secret')); return true;
  });
  assert.equal(calls,1);
 } finally { server.closeAllConnections(); await new Promise<void>(resolve=>server.close(()=>resolve())); }
});
