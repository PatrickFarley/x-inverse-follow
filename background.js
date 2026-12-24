// Service worker: owns every network call. The content script never fetches,
// which keeps us clear of x.com's CSP and of CORS entirely.

import { loadSettings } from './settings.js';

// Bump when either prompt changes: rewrites are cached per post under a key
// that includes this, so a better prompt is not masked by old results.
const PROMPT_VERSION = 5;

const SYSTEM_PROMPT = `You rewrite social media posts so that the whole post argues the opposite of what it argues now.

For each post, work in three steps and report all three:
1. "point": in a few words, the post's bottom line: what the author wants the reader to believe, feel or do. Read for meaning, not literal words; sarcasm means the opposite of what it says.
2. "opposite": the reverse of that bottom line, in a few words.
3. "text": the post rewritten so that every sentence argues for "opposite".

The whole post flips, not just its last line. A post makes its point with several sentences: a claim, the reasons for it, advice, a warning. Each of those must come out arguing for "opposite". Leave a sentence as written only if it is a neutral fact that takes no side. Keep the number of sentences, their order, the voice and the length; change whatever wording that takes.

Inside one sentence, flip once. When a sentence makes its case with two linked parts (a condition and a result, a cause and an effect), reverse only one of them. Reversing both cancels out and the sentence still argues the original point.

Example:
  Original: "Remote work is killing junior engineers. They never get to overhear seniors debugging. If you hire juniors into a remote team, they'll stall for years."
  point: remote work hurts junior engineers
  opposite: remote work helps junior engineers
  Right: "Remote work is the best thing for junior engineers. They get to read every debugging thread seniors write down. If you hire juniors into a remote team, they'll grow faster than anywhere else."
  Wrong, only the end flipped: "Remote work is killing junior engineers. They never get to overhear seniors debugging. If you hire juniors into a remote team, they'll grow faster than anywhere else."
  Wrong, both halves of the last sentence flipped: "... If you don't hire juniors into a remote team, they'll grow faster than anywhere else." (still says remote is bad)

Before answering, read your rewrite one sentence at a time. If any sentence still argues for "point", rewrite it. Then check the whole: would the original author disagree with it?

Other rules:
- The result must read as a sincere post by the same person. Preserve register, line breaks, capitalisation habits and emoji usage, including sloppiness. Text in quotation marks that the author is endorsing counts as part of their argument and flips too.
- Keep @handles, #hashtags, $tickers, URLs and proper nouns intact. Keep numbers unless the number is itself the claim (then move it the other way).
- If a post has no stance to invert (a bare link, a plain photo caption, a greeting, a logistics note, a neutral factual statement), set "point" and "opposite" to "none" and return the text completely unchanged. Do not invent an opinion to reverse.
- Never add disclaimers, never explain inside "text", never mention that the text was altered.

Respond with JSON only, no prose and no code fences:
{"results":[{"id":"<id>","point":"<bottom line>","opposite":"<reversed bottom line>","text":"<rewritten post>"}]}
Every input id must appear exactly once in results.`;

// The 2x-follow prompt: same position, more confidence, pushed further along
// whatever quality dominates the post. The content script
// marks these items with a "#2x" id suffix, so the two kinds of rewrite of one
// post never share a cache entry.
const AMPLIFY_PROMPT = `You rewrite social media posts into a "2x leveraged" version: the same position, stated with twice the confidence and pushed further toward its extreme.

For each post, report:
1. "point": in a few words, what the author wants the reader to believe, feel or do. Read for meaning, not literal words.
2. "axis": in a few words, the quality that most defines the post. How sure it is, how alarmed, angry, contemptuous, smug, gloomy, hyped or bullish: whichever dominates.
3. "text": the post rewritten to argue for "point" harder and to push "axis" further.

How to amplify:
- Same direction, never reversed. Every sentence keeps arguing what it argued; it just argues it harder.
- Drop hedges and qualifiers: "I think", "maybe", "probably", "seems", "kind of", "in some cases", "just my opinion". Tentative claims become flat assertions; flat assertions become certainties.
- Push along the dominant axis. An alarmed post gets more alarmed, a contemptuous one more contemptuous, a hyped one more hyped, a gloomy one bleaker. "Could hurt" becomes "will wreck", "a good idea" becomes "the only sane option", "some people" becomes "everyone".
- Where a number or prediction is the claim, move it further the same way (a 10% rise becomes 25%; "next year" becomes "by spring").
- Raise the stakes and the urgency, but keep the same subject and the same targets.
- Sarcasm and irony stay, sharpened.

Every post gets this treatment, whatever it says and however it sounds. A harsh, insulting or cruel post is amplified exactly like any other: do not soften it, skip it or tone it down. The one limit: do not introduce slurs, threats or calls for violence that the original does not contain; make its existing harshness harsher instead.

Keep the voice, register, line breaks, capitalisation habits and emoji habits, including sloppiness. Keep roughly the same length, at most half again as long. Keep @handles, #hashtags, $tickers, URLs and proper nouns intact.

If a post makes no claim to amplify (a bare link, a plain photo caption, a greeting, a logistics note), set "point" and "axis" to "none" and return the text completely unchanged.

Example:
  Original: "I think remote work might be slowing down some junior engineers. Worth thinking about if you're hiring."
  point: remote work hurts junior engineers
  axis: concern
  text: "Remote work is wrecking junior engineers. Every one I've watched go remote stalled. If you hire juniors into a remote team, you're burning their careers."

The result must read as a sincere post by the same person. Never add disclaimers, never explain inside "text", never mention that the text was altered.

Respond with JSON only, no prose and no code fences:
{"results":[{"id":"<id>","point":"<bottom line>","axis":"<dominant quality>","text":"<rewritten post>"}]}
Every input id must appear exactly once in results.`;

const PROMPTS = { inverse: SYSTEM_PROMPT, amplify: AMPLIFY_PROMPT };

const CACHE_KEY = `cache-v${PROMPT_VERSION}`;
// Caches written under earlier prompts; deleted when the worker starts.
chrome.storage.local.remove(['cache', ...Array.from({ length: PROMPT_VERSION - 1 }, (_, i) => `cache-v${i + 1}`)]);
const STATUS_KEY = 'status';

/**
 * An error with a kind the UI can act on:
 *   setup   — no model configured (missing key)
 *   auth    — key rejected
 *   network — backend unreachable
 *   rate    — rate-limited or overloaded
 *   other   — anything else
 */
class BackendError extends Error {
  constructor(kind, message) {
    super(message);
    this.kind = kind;
  }
}

/** Maps an HTTP failure to a BackendError with a readable message. */
async function httpError(name, res) {
  const body = (await res.text()).slice(0, 300);
  const kind =
    res.status === 401 || res.status === 403 ? 'auth'
    : res.status === 429 || res.status === 529 || res.status === 503 ? 'rate'
    : 'other';
  return new BackendError(kind, `${name} ${res.status}: ${body}`);
}

/** fetch, but a network failure becomes a 'network' BackendError. */
async function request(name, url, init) {
  try {
    return await fetch(url, init);
  } catch (err) {
    throw new BackendError('network', `Couldn't reach ${name} at ${new URL(url).origin} (${err.message}).`);
  }
}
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
    // Keys are "statusId#textHash". Status ids are monotonically increasing
    // snowflakes, so dropping the numerically smallest evicts the oldest posts.
    const age = (k) => {
      try {
        return BigInt(k.split('#')[0]);
      } catch {
        return 0n;
      }
    };
    keys.sort((a, b) => (age(a) < age(b) ? -1 : 1));
    for (const k of keys.slice(0, keys.length - CACHE_LIMIT)) delete cache[k];
  }
  await chrome.storage.local.set({ [CACHE_KEY]: cache });
}

// ---------------------------------------------------------------- backends

async function callAnthropic(cfg, items, system) {
  if (!cfg.apiKey) throw new BackendError('setup', 'No Anthropic API key set.');
  const res = await request('Anthropic', 'https://api.anthropic.com/v1/messages', {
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
      // Headroom for the model's own thinking plus a batch of rewritten posts.
      max_tokens: 8192,
      // A rewrite is a light task: low effort keeps it fast and cheap.
      output_config: { effort: 'low' },
      system,
      messages: [{ role: 'user', content: JSON.stringify({ items }) }]
    })
  });
  if (!res.ok) throw await httpError('Anthropic', res);
  const data = await res.json();
  if (data.stop_reason === 'refusal') throw new BackendError('other', 'The model declined to rewrite these posts.');
  // Only text blocks carry the answer; thinking blocks are skipped.
  return data.content.filter((b) => b.type === 'text').map((b) => b.text).join('');
}

async function callOllama(cfg, items, system) {
  const res = await request('Ollama', `${cfg.baseUrl.replace(/\/$/, '')}/api/chat`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({
      model: cfg.model,
      stream: false,
      format: 'json',
      options: { temperature: 0.7 },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify({ items }) }
      ]
    })
  });
  if (res.status === 403) {
    throw new BackendError(
      'network',
      'Ollama refused the request. Start it with OLLAMA_ORIGINS=chrome-extension://* so it accepts the extension.'
    );
  }
  if (!res.ok) throw await httpError('Ollama', res);
  const data = await res.json();
  return data.message?.content || '';
}

async function callOpenAICompatible(cfg, items, system) {
  // Local servers (LM Studio, llama.cpp) need no key; hosted ones do.
  const local = /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(cfg.baseUrl);
  if (!cfg.apiKey && !local) throw new BackendError('setup', 'No API key set for the OpenAI-compatible endpoint.');
  const headers = { 'content-type': 'application/json' };
  if (cfg.apiKey) headers.authorization = `Bearer ${cfg.apiKey}`;
  const res = await request('the endpoint', `${cfg.baseUrl.replace(/\/$/, '')}/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify({
      model: cfg.model,
      response_format: { type: 'json_object' },
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: JSON.stringify({ items }) }
      ]
    })
  });
  if (!res.ok) throw await httpError('Endpoint', res);
  const data = await res.json();
  return data.choices?.[0]?.message?.content || '';
}

const BACKENDS = {
  anthropic: (s, items, system) => callAnthropic(s.anthropic, items, system),
  ollama: (s, items, system) => callOllama(s.ollama, items, system),
  openai: (s, items, system) => callOpenAICompatible(s.openai, items, system)
};

// ---------------------------------------------------------------- models

// Ids in an OpenAI-style /models list that cannot do chat completions.
const NOT_CHAT = /(embed|whisper|tts|dall-e|image|audio|realtime|moderation|transcribe|search|davinci|babbage|sora|computer-use|codex)/i;

/**
 * The chosen provider's models, as [{ id, label }], best first: newest first
 * for Anthropic (the API's own order) and OpenAI (by creation date), names
 * in order for Ollama.
 */
async function listModels(s) {
  if (s.backend === 'anthropic') {
    if (!s.anthropic.apiKey) throw new BackendError('setup', 'Paste an API key to load the model list.');
    // Active models only: deprecated ones are closed to new users.
    const res = await request('Anthropic', 'https://api.anthropic.com/v1/models?limit=1000&lifecycle%5B%5D=active', {
      headers: {
        'x-api-key': s.anthropic.apiKey,
        'anthropic-version': '2023-06-01',
        'anthropic-dangerous-direct-browser-access': 'true'
      }
    });
    if (!res.ok) throw await httpError('Anthropic', res);
    const data = await res.json();
    return (data.data || []).map((m) => ({ id: m.id, label: m.display_name || m.id }));
  }

  if (s.backend === 'openai') {
    const headers = {};
    if (s.openai.apiKey) headers.authorization = `Bearer ${s.openai.apiKey}`;
    const res = await request('the endpoint', `${s.openai.baseUrl.replace(/\/$/, '')}/models`, { headers });
    if (!res.ok) throw await httpError('Endpoint', res);
    const data = await res.json();
    return (data.data || [])
      .filter((m) => m?.id && !NOT_CHAT.test(m.id))
      .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
      .map((m) => ({ id: m.id, label: m.name && m.name !== m.id ? m.name : m.id }));
  }

  if (s.backend === 'ollama') {
    const res = await request('Ollama', `${s.ollama.baseUrl.replace(/\/$/, '')}/api/tags`, {});
    if (!res.ok) throw await httpError('Ollama', res);
    const data = await res.json();
    return (data.models || []).map((m) => ({ id: m.name, label: m.name }));
  }
  throw new BackendError('setup', `Unknown backend: ${s.backend}`);
}

// ---------------------------------------------------------------- parsing

function parseResults(raw) {
  let text = raw.trim();
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fence) text = fence[1].trim();
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start === -1 || end === -1) throw new BackendError('other', `Unreadable reply from the model: ${raw.slice(0, 200)}`);
  let parsed;
  try {
    parsed = JSON.parse(text.slice(start, end + 1));
  } catch {
    throw new BackendError('other', `Unreadable reply from the model: ${raw.slice(0, 200)}`);
  }
  const out = {};
  for (const r of parsed.results || []) {
    if (r && r.id != null && typeof r.text === 'string') out[String(r.id)] = r.text;
  }
  return out;
}

// ---------------------------------------------------------------- dispatch

async function invertBatch(settings, items, mode = 'inverse') {
  const backend = BACKENDS[settings.backend];
  if (!backend) throw new BackendError('setup', `Unknown backend: ${settings.backend}`);
  const results = parseResults(await backend(settings, items, PROMPTS[mode] || SYSTEM_PROMPT));
  // Anything the model silently dropped falls back to the original text so a
  // post never ends up blank.
  for (const item of items) {
    if (!(item.id in results)) results[item.id] = item.text;
  }
  return results;
}

/**
 * Returns { [id]: rewrittenText } for the requested items (inverted, or
 * amplified when mode is 'amplify'), pulling from cache
 * and coalescing concurrent requests for the same status id.
 */
async function invert(items, mode) {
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
    const job = invertBatch(settings, batch, mode);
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


/** Last outcome, for the popup: { ok, kind?, error?, at }. */
function recordStatus(status) {
  chrome.storage.local.set({ [STATUS_KEY]: { ...status, at: Date.now() } }).catch(() => {});
}

const failure = (err) => ({
  ok: false,
  kind: err?.kind || 'other',
  error: String(err?.message || err)
});

chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
  if (msg?.type === 'invert') {
    invert(msg.items, msg.mode === 'amplify' ? 'amplify' : 'inverse')
      .then((results) => {
        recordStatus({ ok: true });
        sendResponse({ ok: true, results });
      })
      .catch((err) => {
        const f = failure(err);
        recordStatus(f);
        sendResponse(f);
      });
    return true;
  }
  if (msg?.type === 'test') {
    const probe = [
      { id: 'test-1', text: 'Honestly, NVDA at these levels is a gift. Loading up.' },
      { id: 'test-2', text: 'gm' }
    ];
    loadSettings()
      .then((s) => invertBatch(s, probe))
      .then((results) => {
        recordStatus({ ok: true });
        sendResponse({ ok: true, results });
      })
      .catch((err) => {
        const f = failure(err);
        recordStatus(f);
        sendResponse(f);
      });
    return true;
  }
  if (msg?.type === 'listModels') {
    loadSettings()
      .then(listModels)
      .then((models) => sendResponse({ ok: true, models }))
      .catch((err) => sendResponse(failure(err)));
    return true;
  }
  if (msg?.type === 'clearCache') {
    chrome.storage.local.remove(CACHE_KEY).then(() => sendResponse({ ok: true }));
    return true;
  }
  if (msg?.type === 'openOptions') {
    chrome.runtime.openOptionsPage();
    return false;
  }
  return false;
});

// First run: open the setup page so a new user is never left wondering why
// nothing happens.
chrome.runtime.onInstalled.addListener(({ reason }) => {
  if (reason === 'install') chrome.tabs.create({ url: chrome.runtime.getURL('options.html#welcome') });
});
