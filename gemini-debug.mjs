// Run from the project folder: npm run build && node gemini-debug.mjs
// Uses a temporary in-memory database. No server needed.
import crypto from 'node:crypto';
import { createTomatoApp } from './dist/app.js';
import { loadConfig } from './dist/config.js';

const config = loadConfig({ sqlitePath: ':memory:', databaseUrl: undefined, redisUrl: undefined, enableEvalHooks: true });
const key = config.geminiApiKey || '';
console.log(`provider=${config.llmProvider} model=${config.geminiModel} keySet=${Boolean(key)}`);
const clean = (s) => (key ? s.split(key).join('<key>') : s);

const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  if (!String(input).includes('googleapis')) return realFetch(input, init);
  const start = Date.now();
  try {
    const res = await realFetch(input, init);
    const body = await res.clone().json().catch(() => null);
    console.log(`Gemini: HTTP ${res.status} after ${Date.now() - start} ms`);
    console.log('Gemini said:', clean(body?.choices?.[0]?.message?.content ?? JSON.stringify(body)).slice(0, 800));
    return res;
  } catch (err) {
    console.log(`Gemini request failed after ${Date.now() - start} ms: ${err.message} ${err.cause?.code ?? ''}`);
    throw err;
  }
};

const app = createTomatoApp(config);
await app.init();
const server = app.app.listen(0);
const base = `http://localhost:${server.address().port}`;
const post = async (path, body, headers = {}) => {
  const res = await realFetch(base + path, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify(body),
  });
  return res.json();
};

const actors = await post('/api/eval/actors', { riders: 0, restaurants: 1, customers: 1 });
const auth = { Authorization: `Bearer ${actors.customers[0].token}` };
const order = await post(
  '/api/orders',
  { restaurant_id: actors.restaurants[0].id, items: [{ name: 'Dosa', quantity: 1, unit_price: 80 }], dropoff_location: { lat: 12.98, lng: 77.6 } },
  { ...auth, 'Idempotency-Key': crypto.randomUUID() },
);
const answer = await post('/api/support/ask', { order_id: order.id, question: 'Who is my rider?' }, auth);
console.log(`\nApp result: mode=${answer.mode}\n${answer.answer ?? JSON.stringify(answer)}`);
server.close();
await app.close();
process.exit(0);
