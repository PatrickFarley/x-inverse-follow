// Content script. Reads the timeline, swaps in inverted text, never fetches.
//
// Two invariants everything else follows from:
//   1. X virtualises the timeline and recycles DOM nodes, so no state lives on
//      an element. State is keyed by status id and reapplied on every pass.
//   2. The genuine text is never destroyed. The real tweetText node is hidden
//      and our replacement sits next to it, so restoring is a class flip and
//      React keeps ownership of its own children.

(() => {
  const DEFAULTS = {
    enabled: true,
    targets: [],
    routes: ['/home'],
    invertAvatar: true,
    avatarFilter: 'invert(1)',
    renameAuthor: true,
    namePrefix: 'inverse-',
    showBadge: true
  };

  let settings = DEFAULTS;
  let targets = new Set();

  const inverted = new Map(); // statusId -> inverted text
  const originals = new Map(); // statusId -> genuine text
  const requested = new Set(); // statusIds already sent to the worker
  const failed = new Set(); // statusIds the backend choked on

  let queue = new Map(); // statusId -> text, awaiting dispatch
  let flushTimer = null;
  let scanScheduled = false;

  // ------------------------------------------------------------- settings

  function applySettings(raw) {
    settings = { ...DEFAULTS, ...(raw || {}) };
    targets = new Set(
      (settings.targets || []).map((t) => String(t).replace(/^@/, '').toLowerCase())
    );
  }

  chrome.storage.local.get('settings').then((got) => {
    applySettings(got.settings);
    scheduleScan();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    applySettings(changes.settings.newValue);
    // Targets or routes may have changed; re-evaluate everything on screen.
    scheduleScan();
  });

  // Paths that look like a handle but are not. Kept in sync with popup.js.
  const RESERVED = new Set([
    'home', 'explore', 'notifications', 'messages', 'settings', 'compose',
    'search', 'i', 'bookmarks', 'jobs', 'lists', 'topics', 'tos', 'privacy'
  ]);

  // ---------------------------------------------------------------- helpers

  const routeActive = () =>
    settings.enabled && (settings.routes || []).some((r) => location.pathname.startsWith(r));

  /**
   * True when el sits inside a quote-tweet card rather than the post itself.
   *
   * X puts an explicit `role="link"` on its own anchors, so the obvious
   * `el.closest('[role="link"]')` matched the timestamp link itself and
   * rejected every candidate in the article — every post came back
   * unidentified. The quote card is a *container*, so: start the walk at the
   * parent, stop at the article, and ignore anchors.
   */
  function inQuoteCard(el, article) {
    for (let node = el.parentElement; node && node !== article; node = node.parentElement) {
      if (node.tagName !== 'A' && node.getAttribute('role') === 'link') return true;
    }
    return false;
  }

  function ownPart(article, selector) {
    for (const el of article.querySelectorAll(selector)) {
      if (!inQuoteCard(el, article)) return el;
    }
    return null;
  }

  /** { id, handle } of the post itself, ignoring anything it quotes. */
  function identify(article) {
    let id = null;
    let handle = null;
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (inQuoteCard(a, article)) continue;
      const m = a.getAttribute('href').match(/^\/([^/]+)\/status\/(\d+)/);
      if (m) {
        handle = m[1].toLowerCase();
        id = m[2];
        break;
      }
    }
    if (!handle) {
      const nameLink = ownPart(article, '[data-testid="User-Name"] a[href^="/"]');
      const m = nameLink?.getAttribute('href').match(/^\/([^/?#]+)$/);
      if (m) handle = m[1].toLowerCase();
    }
    return { id, handle };
  }

  // ------------------------------------------------------------- rendering

  function showInverted(article, id, text) {
    const el = ownPart(article, '[data-testid="tweetText"]');
    if (!el) return;

    let shadow = el.nextElementSibling;
    if (!shadow || !shadow.hasAttribute('data-af-text')) {
      shadow = document.createElement('div');
      shadow.setAttribute('data-af-text', '');
      el.after(shadow);
    }
    if (shadow.getAttribute('data-af-id') !== id || shadow.getAttribute('data-af-state') !== 'done') {
      shadow.setAttribute('data-af-id', id);
      shadow.setAttribute('data-af-state', 'done');
      shadow.className = `${el.className} af-shadow`;
      shadow.textContent = '';
      const body = document.createElement('span');
      body.textContent = text;
      shadow.append(body);
      if (settings.showBadge) {
        const badge = document.createElement('span');
        badge.className = 'af-badge';
        badge.textContent = 'inverted';
        shadow.append(badge);
      }
    }
    el.classList.add('af-hidden');
    el.classList.remove('af-pending');
    markAuthor(article, true);
  }

  function showPending(article, id) {
    const el = ownPart(article, '[data-testid="tweetText"]');
    if (!el) return;
    // Dim the genuine text in place rather than blanking it: a failed or slow
    // backend then degrades to "the real tweet, slightly greyed".
    el.classList.add('af-pending');
    el.classList.remove('af-hidden');
    const shadow = el.nextElementSibling;
    if (shadow?.hasAttribute('data-af-text')) shadow.remove();
    markAuthor(article, !failed.has(id));
  }

  function restore(article) {
    const el = ownPart(article, '[data-testid="tweetText"]');
    if (el) {
      el.classList.remove('af-hidden', 'af-pending');
      const shadow = el.nextElementSibling;
      if (shadow?.hasAttribute('data-af-text')) shadow.remove();
    }
    markAuthor(article, false);
  }

  /** Avatar negative + display-name prefix, applied and cleared together. */
  function markAuthor(article, on) {
    paintAvatar(article, on);
    renameAuthor(article, on);
  }

  function paintAvatar(article, on) {
    const avatar = ownPart(article, '[data-testid="Tweet-User-Avatar"]');
    if (!avatar) return;
    if (on && settings.invertAvatar) {
      avatar.classList.add('af-negative');
      avatar.style.setProperty('--af-avatar-filter', settings.avatarFilter);
    } else {
      avatar.classList.remove('af-negative');
    }
  }

  /**
   * Prefixes the display name: "Jane Doe" -> "inverse-Jane Doe".
   *
   * This prefixes rather than rewrites, which is why it needs no model call and
   * cannot mangle a name: the genuine name stays untouched in its own text node
   * and removing our span restores it exactly. The @handle is deliberately left
   * alone — it is a link target and our own identification key.
   *
   * The one place we insert a node inside X's own subtree. React tolerates a
   * child it does not own, and a re-render that drops it is fixed on the next
   * scan pass.
   */
  function renameAuthor(article, on) {
    const userName = ownPart(article, '[data-testid="User-Name"]');
    // First child of User-Name is the display-name link; the second holds the
    // @handle and timestamp.
    const holder = userName?.firstElementChild?.querySelector('span');
    if (!holder) return;

    const existing = holder.querySelector(':scope > [data-af-prefix]');
    if (on && settings.renameAuthor && settings.namePrefix) {
      if (!existing) {
        const prefix = document.createElement('span');
        prefix.setAttribute('data-af-prefix', '');
        prefix.textContent = settings.namePrefix;
        holder.prepend(prefix);
      } else if (existing.textContent !== settings.namePrefix) {
        existing.textContent = settings.namePrefix;
      }
    } else if (existing) {
      existing.remove();
    }
  }

  // ------------------------------------------------- profile page control

  /** The handle whose profile we are on, or null. */
  function profileHandle() {
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    if (!m || RESERVED.has(m[1].toLowerCase())) return null;
    return m[1];
  }

  async function toggleTarget(handle) {
    const h = handle.toLowerCase();
    const { settings: stored } = await chrome.storage.local.get('settings');
    const current = (stored?.targets || []).map((t) => String(t).replace(/^@/, '').toLowerCase());
    const next = current.includes(h) ? current.filter((t) => t !== h) : [...current, h];
    // The storage listener picks this up and re-renders everything on screen.
    await chrome.storage.local.set({ settings: { ...(stored || {}), targets: next } });
  }

  /**
   * Anti-following is a purely local list, so it gets its own control rather
   * than touching X's Follow button. Sits next to it on the profile header.
   */
  function syncProfileButton() {
    const handle = profileHandle();
    const existing = document.getElementById('af-profile-toggle');
    const column = document.querySelector('[data-testid="primaryColumn"]');

    const followBtn = handle && column
      ? [...column.querySelectorAll('button[data-testid$="-follow"], button[data-testid$="-unfollow"]')]
          .find((b) => !b.closest('article') && !b.closest('[data-testid="UserCell"]'))
      : null;
    if (!followBtn) {
      existing?.remove();
      return;
    }

    const anchor = followBtn.closest('[data-testid="placementTracking"]') || followBtn;
    const on = targets.has(handle.toLowerCase());

    let btn = existing;
    if (!btn || btn.dataset.handle !== handle.toLowerCase() || btn.parentElement !== anchor.parentElement) {
      existing?.remove();
      btn = document.createElement('button');
      btn.id = 'af-profile-toggle';
      btn.dataset.handle = handle.toLowerCase();
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        toggleTarget(btn.dataset.handle);
      });
      anchor.before(btn);
    }
    btn.textContent = on ? 'Anti-following' : 'Anti-follow';
    btn.classList.toggle('af-on', on);
    btn.title = on
      ? `Posts by @${handle} are inverted on your timeline. Local to this browser; unrelated to whether you follow them.`
      : `Invert posts by @${handle} on your timeline. Local to this browser; unrelated to whether you follow them.`;
  }

  // ---------------------------------------------------------------- queue

  function enqueue(id, text) {
    if (requested.has(id) || failed.has(id)) return;
    queue.set(id, text);
    if (!flushTimer) flushTimer = setTimeout(flush, 120);
  }

  async function flush() {
    flushTimer = null;
    const items = [...queue.entries()].map(([id, text]) => ({ id, text }));
    queue = new Map();
    if (!items.length) return;
    for (const item of items) requested.add(item.id);

    let res;
    try {
      res = await chrome.runtime.sendMessage({ type: 'invert', items });
    } catch (err) {
      res = { ok: false, error: String(err) };
    }
    if (!res?.ok) {
      console.warn('[anti-follow]', res?.error || 'no response from worker');
      for (const item of items) {
        requested.delete(item.id);
        failed.add(item.id);
      }
      scheduleScan();
      return;
    }
    for (const [id, text] of Object.entries(res.results)) inverted.set(id, text);
    scheduleScan();
  }

  // ----------------------------------------------------------------- scan

  function scan() {
    scanScheduled = false;
    syncProfileButton();
    const active = routeActive();

    for (const article of document.querySelectorAll('article[data-testid="tweet"]')) {
      const { id, handle } = identify(article);
      if (!id || !handle) continue;

      if (!active || !targets.has(handle)) {
        restore(article);
        continue;
      }
      if (inverted.has(id)) {
        showInverted(article, id, inverted.get(id));
        continue;
      }
      if (failed.has(id)) {
        restore(article);
        continue;
      }
      if (!originals.has(id)) {
        const el = ownPart(article, '[data-testid="tweetText"]');
        const text = el ? el.innerText.trim() : '';
        if (!text) {
          // Media-only post: no text to invert, but the author still gets the
          // negative avatar and the renamed byline.
          markAuthor(article, true);
          continue;
        }
        originals.set(id, text);
      }
      showPending(article, id);
      enqueue(id, originals.get(id));
    }
  }

  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    requestAnimationFrame(scan);
  }

  // ---------------------------------------------------------------- probe

  /**
   * Selector health for whatever is on screen. Surfaced in the popup and on
   * `__antiFollow.probe()` from the extension's isolated world in devtools.
   * Reports counts rather than content, so it is safe to paste.
   */
  function probe() {
    const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
    const identified = articles.map(identify);
    const first = articles[0];
    return {
      path: location.pathname,
      routeActive: routeActive(),
      enabled: settings.enabled,
      targets: [...targets],
      counts: {
        articles: articles.length,
        tweetText: document.querySelectorAll('[data-testid="tweetText"]').length,
        userName: document.querySelectorAll('[data-testid="User-Name"]').length,
        avatar: document.querySelectorAll('[data-testid="Tweet-User-Avatar"]').length,
        identified: identified.filter((i) => i.id && i.handle).length,
        matched: identified.filter((i) => i.handle && targets.has(i.handle)).length
      },
      handles: [...new Set(identified.map((i) => i.handle).filter(Boolean))].slice(0, 12),
      firstArticleParts: first
        ? {
            text: !!ownPart(first, '[data-testid="tweetText"]'),
            name: !!ownPart(first, '[data-testid="User-Name"]'),
            avatar: !!ownPart(first, '[data-testid="Tweet-User-Avatar"]'),
            statusHrefs: [...first.querySelectorAll('a[href*="/status/"]')]
              .map((a) => a.getAttribute('href'))
              .slice(0, 3)
          }
        : null,
      pending: requested.size,
      failed: failed.size,
      cached: inverted.size
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'probe') {
      sendResponse(probe());
      return true;
    }
    return false;
  });

  globalThis.__antiFollow = { probe, scan, settings: () => settings, targets: () => [...targets] };

  // `__antiFollow` lives in the content script's isolated world, so the page
  // console cannot see it without switching the devtools context dropdown.
  // This attribute is on the shared DOM, so `document.documentElement.dataset
  // .antiFollow` answers "is the content script alive?" from the normal console.
  document.documentElement.dataset.antiFollow = chrome.runtime.getManifest().version;

  // Unconditional positive signal. "No such line in the console" is a far
  // cleaner diagnosis than any absence-of-behaviour check.
  console.info(
    `[anti-follow] content script loaded, v${chrome.runtime.getManifest().version}, path ${location.pathname}`
  );

  // scan() reads location.pathname every pass, so pushState navigation needs no
  // separate hook: any route change on X also mutates the DOM, which wakes this
  // observer, and the scan then re-evaluates every article against the new
  // route. scan() is also idempotent — reapplying a finished state is a no-op —
  // so our own writes cannot drive the observer into a loop.
  new MutationObserver(scheduleScan).observe(document.body, {
    childList: true,
    subtree: true
  });

  window.addEventListener('popstate', scheduleScan);
  scheduleScan();
})();
