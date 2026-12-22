// Service worker: owns every network call. The content script never fetches,
// which keeps us clear of x.com's CSP and of CORS entirely.

import { loadSettings } from './settings.js';

const SYSTEM_PROMPT = `You rewrite social media posts so that they argue the opposite of what they currently argue.

Rules:
- Invert the claim, stance, recommendation, prediction or sentiment. The result must read as a sincere post by the same person.
- Preserve voice, register, length, line breaks, capitalisation habits and emoji usage. Match the original's tone exactly, including sloppiness.
- Keep @handles, #hashtags, $tickers, URLs and proper nouns intact. Keep numbers unless the number is itself the claim being inverted (then move it the other way).
- If a post has no stance to invert — a bare link, a plain photo caption, a greeting, a logistics note, a neutral factual statement — return the text completely unchanged. Do not manufacture an opinion so that you have something to reverse.
- Never add disclaimers, never explain, never mention that the text was altered, never break character.

Respond with JSON only, no prose and no code fences:
{"results":[{"id":"<id>","text":"<rewritten post>"}]}
Every input id must appear exactly once in results.`;

const CACHE_KEY = 'cache';
const CACHE_LIMIT = 800;

/** @type {Map<string, Promise<string>>} in-flight requests, keyed by status id */
const inFlight = new Map();

async function readCache() {
  const got = await chrome.storage.local.get(CACHE_KEY);
  return got[CACHE_KEY] || {};
}

async function writeCache(entries) {
  const cache = await readCache();
  Object.assign(cache, entries);
  const keys = Object.keys(cache);
  if (keys.length > CACHE_LIMIT) {
    // Status ids are monotonically increasing snowflakes, so dropping the
    // numerically smallest ids evicts the oldest posts.
    keys.sort((a, b) => (BigInt(a) < BigInt(b) ? -1 : 1));
    for (const k of keys.slice(0, keys.length - CACHE_LIMIT)) delete cache[k];
  }
  await chrome.storage.local.set({ [CACHE_KEY]: cache });
}

// ---------------------------------------------------------------- backends

async function callAnthropic(cfg, items) {
  if (!cfg.apiKey) throw new Error('No Anthropic API key set in options.');
  const res = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      'x-api-key': cfg.apiKey,
      'anthropic-version': '2023-06-01',
      // Required for direct calls from a browser context, otherwise the
      // preflight is rejected.
      'anthropic-dangerous-direct-browser-access': 'true'
    },
    body: JSON.stringify({
      model: cfg.model,
      max_tokens: 2048,
      system: SYSTEM_PROMPT,
      messages: [{ role: 'user', content: JSON.stringify({ items }) }]
    })
  });
  if (!res.ok) throw new Error(`Anthropic ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.content.map((b) => b.text || '').join('');
}

async function callOllama(cfg, items) {
  const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: cfg.model,
      stream: false,
      format: 'json',
      options: { temperature: 0.7 },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify({ items }) }
      ]
    })
  });
  if (!res.ok) throw new Error(`Ollama ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.message?.content || '';
}

async function callOpenAICompatible(cfg, items) {
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const res = await fetch(`${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: SYSTEM_PROMPT },
        { role: 'user', content: JSON.stringify({ items }) }
      ]
    })
  });
  if (!res.ok) throw new Error(`Backend ${res.status}: ${await res.text()}`);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

const BACKENDS = {
  anthropic: (s, items) => callAnthropic(s.anthropic, items),
  ollama: (s, items) => callOllama(s.ollama, items),
  openai: (s, items) => callOpenAICompatible(s.openai, items)
};

// ---------------------------------------------------------------- parsing

function parseResults(raw) {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new Error(`Unparseable reply: ${raw.slice(0, 200)}`);
  const parsed = JSON.parse(text.slice(start, end + 1));
  const out = {};
  for (const r of parsed.results || []) {
    if (r && r.id != null && typeof r.text === 'string') out[String(r.id)] = r.text;
  }
  return out;
}

// ---------------------------------------------------------------- dispatch

async function invertBatch(settings, items) {
  const backend = BACKENDS[settings.backend];
  if (!backend) throw new Error(`Unknown backend: ${settings.backend}`);
  const results = parseResults(await backend(settings, items));
  // Anything the model silently dropped falls back to the original text so a
  // post never ends up blank.
  for (const item of items) {
    if (!(item.id in results)) results[item.id] = item.text;
  }
  return results;
}

/**
 * Returns { [id]: invertedText } for the requested items, pulling from cache
 * and coalescing concurrent requests for the same status id.
 */
async function invert(items) {
  const settings = await loadSettings();
  const cache = await readCache();
  const out = {};
  const missing = [];

  for (const item of items) {
    if (cache[item.id] != null) out[item.id] = cache[item.id];
    else if (inFlight.has(item.id)) out[item.id] = await inFlight.get(item.id);
    else missing.push(item);
  }
  if (!missing.length) return out;

  for (let i = 0; i < missing.length; i += settings.batchSize) {
    const batch = missing.slice(i, i + settings.batchSize);
    const job = invertBatch(settings, batch);
    const perId = new Map();
    for (const item of batch) {
      const p = job.then((r) => r[item.id]);
      perId.set(item.id, p);
      inFlight.set(item.id, p);
      p.catch(() => {}); // the real error surfaces on the awaited job below
    }
    try {
      const results = await job;
      Object.assign(out, results);
      await writeCache(results);
    } finally {
      for (const id of perId.keys()) inFlight.delete(id);
    }
  }
  return out;
}

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'invert') {
    invert(msg.items)
      .then((results) => sendResponse({ ok: true, results }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }
  if (msg?.type === 'test') {
    const probe = [
      { id: 'test-1', text: 'Honestly, NVDA at these levels is a gift. Loading up.' },
      { id: 'test-2', text: 'gm' }
    ];
    loadSettings()
      .then((s) => invertBatch(s, probe))
      .then((results) => sendResponse({ ok: true, results }))
      .catch((err) => sendResponse({ ok: false, error: String(err.message || err) }));
    return true;
  }
  if (msg?.type === 'clearCache') {
    chrome.storage.local.remove(CACHE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }
  return false;
});
