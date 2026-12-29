import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { openAICompletionsApi } from '@earendil-works/pi-ai/api/openai-completions.lazy';
import { createModels, createProvider } from '@earendil-works/pi-ai/models';
import { completeMemory } from './pi-api.ts';

test('real pi-ai models capture failed HTTP status, safe error codes and Retry-After without hidden retries', async () => {
 let status = 401, errorCode = '', requests = 0;
 const server = createServer(async (req, res) => {
  for await (const _ of req) { /* drain synthetic request */ }
  requests++;
  assert.equal(req.headers.authorization, 'Bearer synthetic-key');
  res.writeHead(status, { 'content-type': 'application/json', 'retry-after': '60' });
  res.end(JSON.stringify({ error: { code: errorCode, message: 'private-secret must never escape', type: 'test_error' } }));
 });
 await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
 try {
  const port = (server.address() as { port: number }).port;
  const model = { id: 'fixture', name: 'fixture', api: 'openai-completions' as const, provider: 'fixture-http', baseUrl: `http://127.0.0.1:${port}/v1`, reasoning: false, input: ['text' as const], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 10_000, maxTokens: 1000 };
  const models = createModels();
  models.setProvider(createProvider({ id: 'fixture-http', auth: { apiKey: { name: 'synthetic', resolve: async () => ({ auth: { apiKey: 'synthetic-key' } }) } }, models: [model], api: openAICompletionsApi() }));
  const ctx = { model, modelRegistry: Object.assign(models, { getAvailable: () => [model] }) };
  const cases = [[401, '', 'auth'], [403, '', 'auth'], [400, '', 'request'], [429, '', 'rate_limit'], [503, '', 'provider'],
   [429, 'insufficient_quota', 'quota'], [400, 'context_length_exceeded', 'context_limit'], [400, 'content_policy_violation', 'safety']] as const;
  for (const [http, code, expected] of cases) {
   status = http; errorCode = code;
   await assert.rejects(completeMemory(ctx, 'Synthetic system', 'Synthetic input', AbortSignal.timeout(5000)), (e: any) => {
    assert.equal(e.code, expected); assert.equal(e.diagnostic.httpStatus, http); assert.equal(e.diagnostic.retryAfterMs, 60_000);
    assert.ok(!JSON.stringify(e).includes('private-secret')); return true;
   });
  }
  assert.equal(requests, cases.length);
 } finally { server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); }
});
