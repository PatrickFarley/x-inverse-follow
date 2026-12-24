// Settings page. Every control saves as soon as it changes; there is no Save
// button to forget. Writes are patches over the stored object, so a target
// added on x.com while this page is open is never overwritten.

import { loadSettings, isConfigured, PLACES } from './settings.js';

const $ = (id) => document.getElementById(id);

// ------------------------------------------------------------- storage

/** Applies changes on top of whatever is stored right now. */
async function patch(changes) {
  const { settings: stored } = await chrome.storage.local.get('settings');
  const next = { ...(stored || {}) };
  for (const [key, value] of Object.entries(changes)) {
    // Backend sub-objects merge one level deep, so editing the model does not
    // drop the key.
    next[key] =
      value && typeof value === 'object' && !Array.isArray(value)
        ? { ...(next[key] || {}), ...value }
        : value;
  }
  await chrome.storage.local.set({ settings: next });
  flashSaved();
}

let savedTimer = null;
function flashSaved() {
  $('saved').classList.add('show');
  clearTimeout(savedTimer);
  savedTimer = setTimeout(() => $('saved').classList.remove('show'), 1200);
}

const normaliseHandle = (t) =>
  t.trim().replace(/^https?:\/\/(www\.)?(x|twitter)\.com\//i, '').replace(/^@/, '').split(/[/?#]/)[0].toLowerCase();

// ------------------------------------------------------------- rendering

function syncFieldsets(backend) {
  for (const fs of document.querySelectorAll('fieldset[data-backend]')) {
    fs.hidden = fs.dataset.backend !== backend;
  }
}

/** Fills one input unless the user is typing in it right now. */
function fill(id, value) {
  const el = $(id);
  if (document.activeElement !== el) el.value = value ?? '';
}

async function render() {
  const s = await loadSettings();
  for (const radio of document.querySelectorAll('input[name="backend"]')) {
    radio.checked = radio.value === s.backend;
  }
  syncFieldsets(s.backend);
  fill('anthropicKey', s.anthropic.apiKey);
  fill('anthropicModel', s.anthropic.model);
  for (const b of BACKENDS) syncModelPicker(b, s[b].model);
  fill('openaiBaseUrl', s.openai.baseUrl);
  fill('openaiKey', s.openai.apiKey);
  fill('openaiModel', s.openai.model);
  fill('ollamaBaseUrl', s.ollama.baseUrl);
  fill('ollamaModel', s.ollama.model);

  $('enabled').checked = !!s.enabled;
  $('enabledLabel').textContent = s.enabled ? 'On' : 'Off';
  $('offNote').hidden = !!s.enabled;
  $('invertBio').checked = !!s.invertBio;
  // Two stored switches, one three-way choice on the page.
  const effect = !s.invertAvatar ? 'none' : s.flipImages ? 'flip' : 'negative';
  for (const radio of document.querySelectorAll('input[name="images"]')) radio.checked = radio.value === effect;
  $('renameAuthor').checked = !!s.renameAuthor;
  fill('namePrefix', s.namePrefix);
  $('namePrefix').disabled = !s.renameAuthor;
  syncNamePreview();
  renderPlaces(s.places);

  renderList(s.targets || []);
  await renderStatus(s);

  // The welcome card shows on first install, and until a model is set up.
  $('welcome').hidden = !(location.hash === '#welcome' || !isConfigured(s) || !(s.targets || []).length);
}

/** "Jane Doe → inverse-Jane Doe", following the field as it is typed. */
function syncNamePreview() {
  const on = $('renameAuthor').checked && $('namePrefix').value;
  $('namePreview').textContent = on ? `Jane Doe → ${$('namePrefix').value}Jane Doe` : 'Jane Doe stays Jane Doe';
}

/** One checkbox per place where inversion can run. */
function renderPlaces(places) {
  const box = $('places');
  box.textContent = '';
  for (const place of PLACES) {
    const row = document.createElement('div');
    row.className = 'row';
    const input = document.createElement('input');
    input.type = 'checkbox';
    input.id = `place-${place.key}`;
    input.checked = !!places[place.key];
    // patch() merges objects one level deep, so this flips just one place.
    input.addEventListener('change', () => patch({ places: { [place.key]: input.checked } }));
    const label = document.createElement('label');
    label.htmlFor = input.id;
    label.textContent = place.label;
    row.append(input, label);
    box.append(row);
  }
}

function renderList(targets) {
  const list = $('list');
  list.textContent = '';
  if (!targets.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nobody yet.';
    list.append(li);
    return;
  }
  for (const t of targets) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = `https://x.com/${t}`;
    link.target = '_blank';
    link.rel = 'noopener';
    link.textContent = `@${t}`;
    const remove = document.createElement('button');
    remove.textContent = 'Remove';
    remove.setAttribute('aria-label', `Stop inverse-following @${t}`);
    remove.addEventListener('click', async () => {
      const s = await loadSettings();
      await patch({ targets: s.targets.filter((x) => x !== t) });
    });
    li.append(link, remove);
    list.append(li);
  }
}

/** Status line: configured? last call ok? */
async function renderStatus(s) {
  const box = $('status');
  const text = $('statusText');
  const { status } = await chrome.storage.local.get('status');
  box.classList.remove('ok', 'bad');
  if (!isConfigured(s)) {
    text.textContent =
      s.backend === 'anthropic' ? 'Paste an API key to start.' : 'Add an API key, or point the base URL at a local server.';
    return;
  }
  if (!status) {
    text.textContent = 'Set up. Press Test connection to check it works.';
  } else if (status.ok) {
    box.classList.add('ok');
    text.textContent = `Working. Last successful call ${ago(status.at)}.`;
  } else {
    box.classList.add('bad');
    text.textContent = `Last call failed ${ago(status.at)}: ${status.error}`;
  }
}

function ago(t) {
  const s = Math.round((Date.now() - t) / 1000);
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return new Date(t).toLocaleDateString();
}

// ------------------------------------------------------------- model picker

// Each backend gets a dropdown filled from the provider's own model list, plus
// "Other…" for typing any name. The typed name lives in the text input
// `${backend}Model`, which stays the single source the settings are saved from.
const BACKENDS = ['anthropic', 'openai', 'ollama'];
const PROVIDER = { anthropic: 'Anthropic', openai: 'the endpoint', ollama: 'Ollama' };
const CUSTOM = '__custom__';
const modelLists = {}; // backend -> [{ id, label }] once loaded
const customMode = {}; // backend -> true while "Other…" is chosen

function syncModelPicker(b, current) {
  const select = $(`${b}ModelSelect`);
  const text = $(`${b}Model`);
  const list = modelLists[b] || [];
  const listed = list.some((m) => m.id === current);
  // Rebuild only when something changed, so a storage update elsewhere does
  // not snap shut a dropdown the user has open.
  const sig = JSON.stringify([list.map((m) => m.id), current, !!customMode[b]]);
  if (select.dataset.sig !== sig) {
    select.dataset.sig = sig;
    select.textContent = '';
    const add = (value, label) => {
      const o = document.createElement('option');
      o.value = value;
      o.textContent = label;
      select.append(o);
    };
    if (current && !listed) add(current, list.length ? `${current} (not in the provider’s list)` : current);
    for (const m of list) add(m.id, m.label === m.id ? m.id : `${m.label} (${m.id})`);
    add(CUSTOM, 'Other… (type a model name)');
  }
  select.value = customMode[b] || !current ? CUSTOM : current;
  text.hidden = !(customMode[b] || !current);
}

/** Fetches the provider's models through the worker and refreshes the picker. */
async function loadModels(b, { interactive = false } = {}) {
  const s = await loadSettings();
  if (s.backend !== b) return;
  const note = $(`${b}ModelNote`);
  if (interactive) {
    // A click may grant a host the manifest does not cover; an automatic load
    // cannot ask, so it just reports the failure.
    try {
      await ensureHostPermission(s);
    } catch (err) {
      note.textContent = err.message;
      return;
    }
  }
  note.textContent = 'Loading models…';
  let res;
  try {
    res = await chrome.runtime.sendMessage({ type: 'listModels' });
  } catch (err) {
    res = { ok: false, error: String(err) };
  }
  if (res?.ok) {
    modelLists[b] = res.models;
    note.textContent = res.models.length
      ? `${res.models.length} models from ${PROVIDER[b]}.`
      : `${PROVIDER[b]} returned no models. Type a name under Other….`;
  } else {
    note.textContent =
      res?.kind === 'setup'
        ? res.error
        : `Couldn’t load the model list (${String(res?.error || 'no response').slice(0, 140)}). Press ↻ to retry, or type a name under Other….`;
  }
  syncModelPicker(b, (await loadSettings())[b].model);
}

for (const b of BACKENDS) {
  $(`${b}ModelSelect`).addEventListener('change', (e) => {
    const value = e.target.value;
    const text = $(`${b}Model`);
    if (value === CUSTOM) {
      customMode[b] = true;
      text.hidden = false;
      text.focus();
      return;
    }
    customMode[b] = false;
    text.hidden = true;
    text.value = value;
    chrome.storage.local.remove('status');
    patch({ [b]: { model: value } });
  });
  document.querySelector(`[data-refresh="${b}"]`).addEventListener('click', () => loadModels(b, { interactive: true }));
}

// ------------------------------------------------------------- wiring

/** Saves a text field shortly after typing stops, and immediately on blur. */
function onText(id, toChanges, { resetsStatus = false, after = null } = {}) {
  let timer = null;
  let last = null;
  const save = async () => {
    clearTimeout(timer);
    const value = $(id).value;
    if (value === last) return; // blur after the debounced save already ran
    last = value;
    // New credentials make the last success or failure meaningless.
    if (resetsStatus) chrome.storage.local.remove('status');
    await patch(toChanges(value));
    after?.();
  };
  $(id).addEventListener('input', () => {
    clearTimeout(timer);
    timer = setTimeout(save, 500);
  });
  $(id).addEventListener('change', save);
}

for (const radio of document.querySelectorAll('input[name="backend"]')) {
  radio.addEventListener('change', () => {
    syncFieldsets(radio.value);
    // A different provider makes the last test result meaningless.
    chrome.storage.local.remove('status');
    patch({ backend: radio.value }).then(() => loadModels(radio.value));
  });
}

// A new key or URL can change which models are available: reload the list.
onText('anthropicKey', (v) => ({ anthropic: { apiKey: v.trim() } }), { resetsStatus: true, after: () => loadModels('anthropic') });
onText('anthropicModel', (v) => ({ anthropic: { model: v.trim() } }), { resetsStatus: true });
onText('openaiBaseUrl', (v) => ({ openai: { baseUrl: v.trim() } }), { resetsStatus: true, after: () => loadModels('openai') });
onText('openaiKey', (v) => ({ openai: { apiKey: v.trim() } }), { resetsStatus: true, after: () => loadModels('openai') });
onText('openaiModel', (v) => ({ openai: { model: v.trim() } }), { resetsStatus: true });
onText('ollamaBaseUrl', (v) => ({ ollama: { baseUrl: v.trim() } }), { resetsStatus: true, after: () => loadModels('ollama') });
onText('ollamaModel', (v) => ({ ollama: { model: v.trim() } }), { resetsStatus: true });
// Not trimmed: a trailing space is a legitimate separator ("inv Jane").
onText('namePrefix', (v) => ({ namePrefix: v }));
$('namePrefix').addEventListener('input', syncNamePreview);

for (const id of ['enabled', 'invertBio', 'renameAuthor']) {
  $(id).addEventListener('change', () => patch({ [id]: $(id).checked }));
}

for (const radio of document.querySelectorAll('input[name="images"]')) {
  radio.addEventListener('change', () =>
    patch({ invertAvatar: radio.value !== 'none', flipImages: radio.value === 'flip' })
  );
}

$('addForm').addEventListener('submit', async (e) => {
  e.preventDefault();
  const entries = $('addHandle').value.split(/[\s,]+/).filter(Boolean);
  const valid = (h) => /^[a-z0-9_]{1,15}$/.test(h);
  const handles = entries.map(normaliseHandle).filter(valid);
  const skipped = entries.filter((e) => !valid(normaliseHandle(e)));
  // All or nothing: one bad entry usually means the whole line was a typo
  // ("not a handle" would otherwise add @not and @a). Keep the text to fix.
  $('addNote').hidden = !skipped.length;
  $('addNote').textContent = skipped.length
    ? `Nothing added. “${skipped.join(' ')}” is not a handle: X handles are 1–15 letters, digits or underscores.`
    : '';
  if (skipped.length || !handles.length) return;
  const s = await loadSettings();
  await patch({ targets: [...new Set([...(s.targets || []), ...handles])] });
  $('addHandle').value = '';
});

/** Hosts outside the manifest's list must be granted at runtime. */
async function ensureHostPermission(s) {
  const url = s.backend === 'openai' ? s.openai.baseUrl : s.backend === 'ollama' ? s.ollama.baseUrl : null;
  if (!url) return true;
  let origin;
  try {
    origin = `${new URL(url).origin}/*`;
  } catch {
    throw new Error('The base URL is not a valid URL.');
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return true;
  if (await chrome.permissions.request({ origins: [origin] })) return true;
  throw new Error(`Permission to contact ${new URL(url).origin} was declined.`);
}

$('test').addEventListener('click', async () => {
  const btn = $('test');
  const result = $('result');
  btn.disabled = true;
  btn.textContent = 'Testing…';
  result.hidden = true;
  try {
    const s = await loadSettings();
    await ensureHostPermission(s);
    const res = await chrome.runtime.sendMessage({ type: 'test' });
    result.hidden = false;
    if (res?.ok) {
      result.textContent =
        `“Honestly, NVDA at these levels is a gift. Loading up.”\n→ ${res.results['test-1']}\n\n` +
        `“gm” (nothing to invert, should come back unchanged)\n→ ${res.results['test-2']}`;
    } else {
      result.textContent = res?.error || 'No response from the extension. Try reloading it.';
    }
  } catch (err) {
    result.hidden = false;
    result.textContent = err.message;
  } finally {
    btn.disabled = false;
    btn.textContent = 'Test connection';
    render();
  }
});

$('clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearCache' });
  $('clear').textContent = 'Cache cleared';
  setTimeout(() => ($('clear').textContent = 'Clear rewrite cache'), 1500);
});

// Any change from elsewhere (popup, x.com, another tab of this page).
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.settings || changes.status)) render();
});

render().then(async () => loadModels((await loadSettings()).backend));
