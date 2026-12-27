// Run from the project folder: node gemini-check.mjs   (run "npm run build" first)
import { loadConfig } from './dist/config.js';

const { geminiApiKey: key, geminiModel: model } = loadConfig();
const started = Date.now();
try {
  const res = await fetch('https://generativelanguage.googleapis.com/v1beta/openai/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${key}` },
    body: JSON.stringify({ model, messages: [{ role: 'user', content: 'Reply with the word READY.' }] }),
    signal: AbortSignal.timeout(60000),
  });
  console.log(`HTTP ${res.status} after ${Date.now() - started} ms`);
  console.log((await res.text()).split(key).join('<key>').slice(0, 1500));
} catch (err) {
  console.log(`Request failed after ${Date.now() - started} ms:`, err.message, err.cause?.code ?? '');
}
