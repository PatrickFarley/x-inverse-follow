import { loadSettings, saveSettings } from './settings.js';

const $ = (id) => document.getElementById(id);
const statusEl = $('status');
const resultEl = $('result');

function showStatus(text, ms = 2500) {
  statusEl.textContent = text;
  if (ms) setTimeout(() => { if (statusEl.textContent === text) statusEl.textContent = ''; }, ms);
}

function syncFieldsets() {
  const active = $('backend').value;
  for (const fs of document.querySelectorAll('fieldset[data-backend]')) {
    fs.hidden = fs.dataset.backend !== active;
  }
}

// What the targets textarea held when it was last rendered. If it still holds
// exactly this at save time, the field was never edited here and the stored
// list wins — otherwise saving the options page would silently wipe accounts
// added from the popup or a profile button since this page was opened.
let renderedTargets = '';

async function render() {
  const s = await loadSettings();
  renderedTargets = (s.targets || []).join('\n');
  $('targets').value = renderedTargets;
  $('routes').value = (s.routes || []).join(', ');
  $('enabled').checked = !!s.enabled;
  $('invertAvatar').checked = !!s.invertAvatar;
  $('renameAuthor').checked = !!s.renameAuthor;
  $('showBadge').checked = !!s.showBadge;
  $('avatarFilter').value = s.avatarFilter;
  $('namePrefix').value = s.namePrefix;
  $('backend').value = s.backend;
  $('ollamaBaseUrl').value = s.ollama.baseUrl;
  $('ollamaModel').value = s.ollama.model;
  $('anthropicKey').value = s.anthropic.apiKey;
  $('anthropicModel').value = s.anthropic.model;
  $('openaiBaseUrl').value = s.openai.baseUrl;
  $('openaiKey').value = s.openai.apiKey;
  $('openaiModel').value = s.openai.model;
  syncFieldsets();
}

const parseTargets = (text) =>
  text.split('\n').map((t) => t.trim().replace(/^@/, '').toLowerCase()).filter(Boolean);

async function collect() {
  const stored = await loadSettings();
  const edited = $('targets').value !== renderedTargets;
  return {
    enabled: $('enabled').checked,
    backend: $('backend').value,
    targets: edited ? parseTargets($('targets').value) : stored.targets,
    routes: $('routes').value.split(',').map((r) => r.trim()).filter(Boolean),
    invertAvatar: $('invertAvatar').checked,
    renameAuthor: $('renameAuthor').checked,
    showBadge: $('showBadge').checked,
    avatarFilter: $('avatarFilter').value.trim() || 'invert(1)',
    // Not trimmed: a trailing space is a legitimate separator.
    namePrefix: $('namePrefix').value,
    anthropic: { apiKey: $('anthropicKey').value.trim(), model: $('anthropicModel').value.trim() },
    ollama: { baseUrl: $('ollamaBaseUrl').value.trim(), model: $('ollamaModel').value.trim() },
    openai: {
      baseUrl: $('openaiBaseUrl').value.trim(),
      apiKey: $('openaiKey').value.trim(),
      model: $('openaiModel').value.trim()
    }
  };
}

/** Custom endpoints need their host granted at runtime, not at install. */
async function ensureHostPermission(settings) {
  const url = settings.backend === 'openai' ? settings.openai.baseUrl
    : settings.backend === 'ollama' ? settings.ollama.baseUrl
    : null;
  if (!url) return true;
  let origin;
  try {
    origin = `${new URL(url).origin}/*`;
  } catch {
    showStatus('Base URL is not a valid URL.', 4000);
    return false;
  }
  if (await chrome.permissions.contains({ origins: [origin] })) return true;
  const granted = await chrome.permissions.request({ origins: [origin] });
  if (!granted) showStatus(`Permission for ${origin} denied — calls will fail.`, 5000);
  return granted;
}

$('backend').addEventListener('change', syncFieldsets);

$('save').addEventListener('click', async () => {
  const settings = await collect();
  await ensureHostPermission(settings);
  await saveSettings(settings);
  renderedTargets = settings.targets.join('\n');
  $('targets').value = renderedTargets;
  showStatus('Saved.');
});

$('test').addEventListener('click', async () => {
  const settings = await collect();
  await ensureHostPermission(settings);
  await saveSettings(settings);
  showStatus('Testing…', 0);
  resultEl.hidden = true;
  const res = await chrome.runtime.sendMessage({ type: 'test' });
  resultEl.hidden = false;
  if (res?.ok) {
    showStatus('Backend OK.');
    resultEl.textContent =
      `"Honestly, NVDA at these levels is a gift. Loading up."\n  -> ${res.results['test-1']}\n\n` +
      `"gm"  (nothing to invert, should come back unchanged)\n  -> ${res.results['test-2']}`;
  } else {
    showStatus('Backend failed.');
    resultEl.textContent = res?.error || 'No response from the service worker.';
  }
});

$('clear').addEventListener('click', async () => {
  await chrome.runtime.sendMessage({ type: 'clearCache' });
  showStatus('Cache cleared.');
});

// Keep the textarea fresh when a target is added elsewhere, unless it is being
// edited here right now.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && changes.settings && $('targets').value === renderedTargets) render();
});

render();
