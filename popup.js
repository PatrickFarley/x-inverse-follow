// Action popup: master switch, setup/error banner, one-click inverse-follow for
// the profile you are looking at, and the current target list.

import { loadSettings, isConfigured, PLACES, withMode } from './settings.js';

// Paths that look like a handle but are not. Kept in sync with content.js.
const RESERVED = new Set([
  'home', 'explore', 'notifications', 'messages', 'settings', 'compose',
  'search', 'i', 'bookmarks', 'jobs', 'lists', 'topics', 'tos', 'privacy',
  'hashtag', 'communities', 'premium', 'login', 'logout', 'signup', 'account',
  'help', 'about', 'download', 'grok', 'chat'
]);

const $ = (id) => document.getElementById(id);

const getSettings = loadSettings;

async function patch(changes) {
  const { settings } = await chrome.storage.local.get('settings');
  await chrome.storage.local.set({ settings: { ...(settings || {}), ...changes } });
}

const activeTab = async () =>
  (await chrome.tabs.query({ active: true, currentWindow: true }))[0] || null;

/**
 * Live selector health from the content script on the active tab. The fastest
 * way to tell "nothing happened" apart from "the markup moved".
 */
async function renderDiagnostics() {
  const diag = $('diag');
  const wrap = $('diagwrap');
  const tab = await activeTab();
  if (!tab?.url || !/(^|\.)(x|twitter)\.com$/.test(new URL(tab.url).hostname)) {
    wrap.hidden = true;
    return;
  }
  let p = null;
  try {
    p = await chrome.tabs.sendMessage(tab.id, { type: 'probe' });
  } catch {
    wrap.hidden = false;
    wrap.open = true;
    diag.textContent = 'Not running on this tab yet. Reload the X page.';
    return;
  }
  if (!p) return;
  const c = p.counts;
  const warn = (label, n) => (n ? `${label} ${n}` : `<b>${label} 0</b>`);
  wrap.hidden = false;
  diag.innerHTML =
    `${p.path} · ${p.routeActive ? 'route active' : '<b>route inactive</b>'}\n` +
    `${warn('posts', c.articles)} · ${warn('identified', c.identified)} · ` +
    `${warn('text', c.tweetText)} · ${warn('name', c.userName)} · ${warn('avatar', c.avatar)}\n` +
    `matched ${c.matched}${c.matched ? '' : ' (no inverse-followed account on screen)'}` +
    (p.failed ? ` · <b>failed ${p.failed}</b>` : '') +
    (p.pending ? ` · pending ${p.pending}` : '') +
    // When posts exist but none could be identified, the parsing is at fault
    // rather than the markup — show what it had to work with.
    (c.articles && !c.identified && p.firstArticleParts
      ? `\nfirst post: text ${p.firstArticleParts.text} name ${p.firstArticleParts.name} ` +
        `avatar ${p.firstArticleParts.avatar}\nhrefs ${JSON.stringify(p.firstArticleParts.statusHrefs)}`
      : '') +
    (c.identified && !c.matched && p.handles.length
      ? `\non screen: ${p.handles.join(' ')}`
      : '');
}

/** The handle whose profile the active tab is showing, or null. */
async function activeProfileHandle() {
  const tab = await activeTab();
  if (!tab?.url) return null;
  let url;
  try {
    url = new URL(tab.url);
  } catch {
    return null;
  }
  if (!/(^|\.)(x|twitter)\.com$/.test(url.hostname)) return null;
  const m = url.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
  if (!m || RESERVED.has(m[1].toLowerCase())) return null;
  return m[1];
}

function modelLabel(s) {
  const model = s[s.backend]?.model || '';
  const v = chrome.runtime.getManifest().version;
  return `v${v} · ${model ? `${s.backend} · ${model}` : s.backend}`;
}

// Plain-language headline per failure kind (see BackendError in background.js).
const FAILURE_TEXT = {
  setup: 'Finish setup →',
  auth: 'Your API key was rejected →',
  network: 'Can’t reach the model →',
  rate: 'The model is rate-limiting you →',
  other: 'Inversion is failing →'
};

/** Setup nudge, or the last backend failure, as one clickable banner. */
async function renderBanner(s) {
  const banner = $('banner');
  const { status } = await chrome.storage.local.get('status');
  banner.classList.remove('bad');
  if (!isConfigured(s)) {
    banner.hidden = false;
    banner.innerHTML = '<b>Finish setup →</b><br>Connect an AI model so posts can be inverted.';
  } else if (status && !status.ok) {
    banner.hidden = false;
    banner.classList.add('bad');
    banner.textContent = '';
    const b = document.createElement('b');
    b.textContent = FAILURE_TEXT[status.kind] || FAILURE_TEXT.other;
    const detail = document.createElement('div');
    detail.className = 'detail';
    detail.textContent = String(status.error || '').slice(0, 140);
    banner.append(b, detail);
  } else {
    banner.hidden = true;
  }
}

/** "inverting everywhere except DMs", or the places that are on, in words. */
function describePlaces(places) {
  const names = PLACES.filter((p) => places[p.key]).map((p) => p.short);
  if (names.length === PLACES.length) return 'inverting everywhere except DMs';
  if (!names.length) return 'on, but no pages selected';
  return `inverting on ${names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names[0]}`;
}

async function render() {
  const s = await getSettings();
  const targets = s.targets.map((t) => t.toLowerCase());
  const amplified = (s.amplified || []).map((t) => t.toLowerCase()).filter((t) => !targets.includes(t));
  const modeOf = (h) => (targets.includes(h) ? 'inverse' : amplified.includes(h) ? 'amplify' : null);
  renderBanner(s);

  $('enabled').checked = !!s.enabled;
  $('scope').textContent = s.enabled
    ? describePlaces(s.places)
    : 'paused — showing genuine posts';
  $('backend').textContent = modelLabel(s);

  const handle = await activeProfileHandle();
  const current = $('current');
  if (handle) {
    const h = handle.toLowerCase();
    const mode = modeOf(h);
    current.hidden = false;
    $('currentHandle').textContent = `@${handle}`;
    const labels = { inverse: ['Inverse-follow', 'Inverse-following'], amplify: ['2x-follow', '2x-following'] };
    for (const [id, m] of [['toggleInverse', 'inverse'], ['toggleAmplify', 'amplify']]) {
      const btn = $(id);
      const on = mode === m;
      btn.textContent = labels[m][on ? 1 : 0];
      btn.classList.toggle('on', on);
      btn.setAttribute('aria-pressed', String(on));
      // One mode or the other, never both: choosing one replaces the other.
      btn.onclick = async () => {
        await patch(withMode(await getSettings(), h, on ? null : m));
        render();
      };
    }
  } else {
    current.hidden = true;
  }

  const list = $('list');
  list.textContent = '';
  if (!targets.length && !amplified.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'Nobody yet.';
    list.append(li);
  }
  for (const t of [...targets, ...amplified]) {
    const li = document.createElement('li');
    const name = document.createElement('span');
    const link = document.createElement('a');
    link.href = `https://x.com/${t}`;
    link.target = '_blank';
    link.textContent = `@${t}`;
    name.append(link);
    if (amplified.includes(t)) {
      const tag = document.createElement('span');
      tag.className = 'tag2x';
      tag.textContent = '2x';
      tag.title = '2x-followed';
      name.append(tag);
    }
    const remove = document.createElement('button');
    remove.className = 'x';
    remove.textContent = '×';
    remove.title = `Remove @${t}`;
    remove.onclick = async () => {
      await patch(withMode(await getSettings(), t, null));
      render();
    };
    li.append(name, remove);
    list.append(li);
  }

  renderDiagnostics();
}

$('enabled').addEventListener('change', async (e) => {
  await patch({ enabled: e.target.checked });
  render();
});

for (const id of ['options', 'banner']) {
  $(id).addEventListener('click', (e) => {
    e.preventDefault();
    chrome.runtime.openOptionsPage();
  });
}

// Reflect changes made elsewhere (x.com menu, settings page) while open.
chrome.storage.onChanged.addListener((changes, area) => {
  if (area === 'local' && (changes.settings || changes.status)) render();
});

render();
