// Action popup: master switch, one-click anti-follow for the profile you are
// looking at, and the current target list. Not a module — popups load fine
// either way, but plain script keeps it consistent with content.js.

// Paths that look like a handle but are not. Kept in sync with content.js.
const RESERVED = new Set([
  'home', 'explore', 'notifications', 'messages', 'settings', 'compose',
  'search', 'i', 'bookmarks', 'jobs', 'lists', 'topics', 'tos', 'privacy'
]);

const $ = (id) => document.getElementById(id);

async function getSettings() {
  const { settings } = await chrome.storage.local.get('settings');
  return {
    enabled: true,
    backend: 'ollama',
    targets: [],
    routes: ['/home'],
    ...(settings || {}),
    ollama: { model: 'llama3.1:8b', ...(settings?.ollama || {}) },
    anthropic: { model: 'claude-haiku-4-5-20251001', ...(settings?.anthropic || {}) },
    openai: { model: '', ...(settings?.openai || {}) }
  };
}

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
  const tab = await activeTab();
  if (!tab?.url || !/(^|\.)(x|twitter)\.com$/.test(new URL(tab.url).hostname)) {
    diag.hidden = true;
    return;
  }
  let p = null;
  try {
    p = await chrome.tabs.sendMessage(tab.id, { type: 'probe' });
  } catch {
    diag.hidden = false;
    diag.textContent = 'Content script not loaded on this tab — reload the page.';
    return;
  }
  if (!p) return;
  const c = p.counts;
  const warn = (label, n) => (n ? `${label} ${n}` : `<b>${label} 0</b>`);
  diag.hidden = false;
  diag.innerHTML =
    `${p.path} · ${p.routeActive ? 'route active' : '<b>route inactive</b>'}\n` +
    `${warn('posts', c.articles)} · ${warn('identified', c.identified)} · ` +
    `${warn('text', c.tweetText)} · ${warn('name', c.userName)} · ${warn('avatar', c.avatar)}\n` +
    `matched ${c.matched}${c.matched ? '' : ' (no anti-followed account on screen)'}` +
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

async function render() {
  const s = await getSettings();
  const targets = s.targets.map((t) => t.toLowerCase());

  $('enabled').checked = !!s.enabled;
  $('scope').textContent = s.enabled
    ? `inverting on ${s.routes.join(', ')}`
    : 'paused — showing genuine posts';
  $('backend').textContent = modelLabel(s);

  const handle = await activeProfileHandle();
  const current = $('current');
  if (handle) {
    const on = targets.includes(handle.toLowerCase());
    current.hidden = false;
    $('currentHandle').textContent = `@${handle}`;
    const btn = $('toggleCurrent');
    btn.textContent = on ? 'Remove anti-follow' : 'Anti-follow';
    btn.classList.toggle('on', on);
    btn.onclick = async () => {
      const next = on
        ? targets.filter((t) => t !== handle.toLowerCase())
        : [...targets, handle.toLowerCase()];
      await patch({ targets: next });
      render();
    };
  } else {
    current.hidden = true;
  }

  const list = $('list');
  list.textContent = '';
  if (!targets.length) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No accounts yet.';
    list.append(li);
  }
  for (const t of targets) {
    const li = document.createElement('li');
    const link = document.createElement('a');
    link.href = `https://x.com/${t}`;
    link.target = '_blank';
    link.textContent = `@${t}`;
    const remove = document.createElement('button');
    remove.className = 'x';
    remove.textContent = '×';
    remove.title = `Remove @${t}`;
    remove.onclick = async () => {
      await patch({ targets: targets.filter((x) => x !== t) });
      render();
    };
    li.append(link, remove);
    list.append(li);
  }

  renderDiagnostics();
}

$('enabled').addEventListener('change', async (e) => {
  await patch({ enabled: e.target.checked });
  render();
});

$('options').addEventListener('click', (e) => {
  e.preventDefault();
  chrome.runtime.openOptionsPage();
});

render();
