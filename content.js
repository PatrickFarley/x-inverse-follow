// Content script. Reads the timeline, swaps in inverted text, never fetches.
//
// Two invariants everything else follows from:
//   1. X virtualises the timeline and recycles DOM nodes, so no state lives on
//      an element. State is keyed by status id and reapplied on every pass.
//   2. The genuine text is never destroyed. The real tweetText node is hidden
//      and our box sits next to it, so restoring is a class flip and React
//      keeps ownership of its own children.

(() => {
  const DEFAULTS = {
    enabled: true,
    targets: [],
    // Where inversion runs. Direct messages are never touched. Keep in sync
    // with DEFAULTS.places in settings.js.
    places: {
      home: true,
      posts: true,
      profiles: true,
      notifications: true,
      search: true,
      lists: true,
      other: true
    },
    invertAvatar: true,
    flipImages: true,
    invertBio: true,
    renameAuthor: true,
    namePrefix: 'inverse-',
    // 2x-follow, the side feature. Keep in sync with settings.js.
    amplified: [],
    amplifyBio: true,
    boostImages: true,
    deepFry: true,
    amplifyBadge: true,
    amplifyRename: true,
    amplifyPrefix: '2x-'
  };

  let settings = DEFAULTS;
  let targets = new Set(); // inverse-followed handles
  let amplified = new Set(); // 2x-followed handles; never also in targets

  // Rewrites are keyed by "statusId#textHash", not the status id alone: the
  // timeline shows long posts cut short ("Show more"), and the post's own page
  // shows them in full. Each version of the text gets its own rewrite.
  const rewritten = new Map(); // key -> rewritten text (inverted or 2x)
  const originals = new Map(); // key -> genuine text
  const requested = new Set(); // keys already sent to the worker
  const failed = new Map(); // key -> { kind, message } from the backend
  const revealed = new Set(); // statusIds the user flipped back to the original

  let queue = new Map(); // key -> { text, mode }, awaiting dispatch
  let flushTimer = null;
  let scanScheduled = false;

  // ------------------------------------------------------------- settings

  function applySettings(raw) {
    settings = { ...DEFAULTS, ...(raw || {}) };
    settings.places = { ...DEFAULTS.places, ...(raw?.places || {}) };
    const norm = (list) => (list || []).map((t) => String(t).replace(/^@/, '').toLowerCase());
    targets = new Set(norm(settings.targets));
    // The two modes never stack. Writers keep the lists apart; if they ever
    // overlap anyway, inverse-follow wins.
    amplified = new Set(norm(settings.amplified).filter((h) => !targets.has(h)));
  }

  chrome.storage.local.get('settings').then((got) => {
    applySettings(got.settings);
    scheduleScan();
  });

  chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== 'local' || !changes.settings) return;
    applySettings(changes.settings.newValue);
    // A settings change is usually the fix for whatever failed (a key was
    // pasted in, a backend switched), so give every failed post another go.
    failed.clear();
    scheduleScan();
  });

  // Paths that look like a handle but are not. Kept in sync with popup.js.
  const RESERVED = new Set([
    'home', 'explore', 'notifications', 'messages', 'settings', 'compose',
    'search', 'i', 'bookmarks', 'jobs', 'lists', 'topics', 'tos', 'privacy',
    'hashtag', 'communities', 'premium', 'login', 'logout', 'signup', 'account',
    'help', 'about', 'download', 'grok', 'chat'
  ]);

  // ---------------------------------------------------------------- helpers

  /**
   * Which kind of X page a path is. 'dms' is never inverted; every other
   * place has an on/off switch in settings.places.
   */
  function placeFor(path) {
    if (/^\/(messages|i\/chat)(\/|$)/.test(path)) return 'dms';
    if (path === '/home' || path.startsWith('/home/')) return 'home';
    if (/^\/[^/]+\/status\/\d+/.test(path) || path.startsWith('/i/web/status/')) return 'posts';
    if (path.startsWith('/notifications')) return 'notifications';
    if (/^\/(search|hashtag)(\/|$)/.test(path)) return 'search';
    if (/^\/i\/lists(\/|$)/.test(path)) return 'lists';
    const m = path.match(/^\/([A-Za-z0-9_]{1,15})(\/[a-z_]+)?\/?$/);
    if (m && !RESERVED.has(m[1].toLowerCase())) return 'profiles';
    return 'other';
  }

  const routeActive = () => {
    if (!settings.enabled) return false;
    const place = placeFor(location.pathname);
    return place !== 'dms' && !!settings.places[place];
  };

  // ------------------------------------------------------------------ modes

  /**
   * The two ways to follow someone here. Inverse-follow is the main feature;
   * 2x-follow ("amplify") is the side feature. Everything mode-specific is in
   * this table: wording, name prefix, image look and the cache-key suffix
   * that keeps the two rewrites of one post apart.
   */
  const MODES = {
    inverse: {
      suffix: '',
      ing: 'inverse-following',
      follow: 'Inverse-follow',
      following: 'Inverse-following',
      menuStart: (d, other) => `Inverse-follow @${d}${other ? ' instead' : ''}`,
      menuStop: (d) => `Stop inverse-following @${d}`,
      toastOn: 'Their posts will be inverted.',
      titleOn: (d) => `@${d}'s posts are inverted wherever they appear on X. Click to stop. Only this browser knows; X is never told.`,
      titleOff: (d) => `Invert @${d}'s posts wherever they appear on X. Only this browser knows; X is never told.`,
      label: 'Inverted',
      pending: 'Inverting…',
      back: 'Show inverted',
      same: 'Nothing to invert',
      sameTitle: 'The model found no opinion in this post to reverse, so it is shown as written.',
      doneTitle: (d) => `Rewritten by X Inverse-Follow to argue the opposite. This is not what @${d} wrote.`,
      failed: 'Couldn’t invert this post.',
      bio: () => settings.invertBio,
      prefix: () => (settings.renameAuthor ? settings.namePrefix : ''),
      look: () => (settings.invertAvatar ? (settings.flipImages ? 'flip' : 'negative') : null)
    },
    amplify: {
      suffix: '#2x',
      ing: '2x-following',
      follow: '2x-follow',
      following: '2x-following',
      menuStart: (d, other) => `2x-follow @${d}${other ? ' instead' : ''}`,
      menuStop: (d) => `Stop 2x-following @${d}`,
      toastOn: 'Their posts will be amplified.',
      titleOn: (d) => `@${d}'s posts are rewritten with twice the conviction. Click to stop.`,
      titleOff: (d) => `2x-follow: rewrite @${d}'s posts with twice the conviction. Replaces inverse-follow for them.`,
      label: '2x',
      pending: 'Amplifying…',
      back: 'Show 2x',
      same: 'Nothing to amplify',
      sameTitle: 'The model found no claim in this post to amplify, so it is shown as written.',
      doneTitle: (d) => `Rewritten by X Inverse-Follow to state @${d}'s claims with twice the conviction. This is not what they wrote.`,
      failed: 'Couldn’t amplify this post.',
      bio: () => settings.amplifyBio,
      prefix: () => (settings.amplifyRename ? settings.amplifyPrefix : ''),
      look: () => (settings.boostImages ? (settings.deepFry ? 'boost-fried' : 'boost') : null),
      badge: () => !!settings.amplifyBadge
    }
  };

  /** 'inverse', 'amplify' or null for one lowercase handle. */
  const modeOf = (h) => (targets.has(h) ? 'inverse' : amplified.has(h) ? 'amplify' : null);

  /** Every followed handle with its mode, as [handle, mode] pairs. */
  const followed = () => [
    ...[...targets].map((h) => [h, 'inverse']),
    ...[...amplified].map((h) => [h, 'amplify'])
  ];

  /** Short, stable fingerprint of a post's text (FNV-1a, plus length). */
  function hashText(text) {
    let h = 0x811c9dc5;
    for (let i = 0; i < text.length; i++) {
      h ^= text.charCodeAt(i);
      h = Math.imul(h, 0x01000193);
    }
    return `${text.length.toString(36)}${(h >>> 0).toString(36)}`;
  }

  /**
   * True when el sits inside a quote-tweet card rather than the post itself.
   *
   * X puts an explicit `role="link"` on its own anchors, so the obvious
   * `el.closest('[role="link"]')` matched the timestamp link itself and
   * rejected every candidate in the article. The quote card is a *container*,
   * so: start the walk at the parent, stop at the article, and ignore anchors.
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

  function ownParts(article, selector) {
    return [...article.querySelectorAll(selector)].filter((el) => !inQuoteCard(el, article));
  }

  /**
   * { id, handle, display } of the post itself, ignoring anything it quotes.
   *
   * This is what makes the rule "reposts of an inverse-followed account are
   * inverted, quotes of it are not" hold:
   *   - A repost's "Jane reposted" line links to a profile, not a status, so
   *     the first status link is the original author's: their post is judged
   *     by their handle, wherever it is reposted.
   *   - A quoted post lives inside a quote card, which every lookup here
   *     skips, so it is never identified, rewritten or marked.
   * handle is lowercased (our key); display keeps the author's own casing.
   */
  function identify(article) {
    let id = null;
    let display = null;
    for (const a of article.querySelectorAll('a[href*="/status/"]')) {
      if (inQuoteCard(a, article)) continue;
      const m = a.getAttribute('href').match(/^\/([^/]+)\/status\/(\d+)/);
      if (m) {
        display = m[1];
        id = m[2];
        break;
      }
    }
    if (!display) {
      const nameLink = ownPart(article, '[data-testid="User-Name"] a[href^="/"]');
      const m = nameLink?.getAttribute('href').match(/^\/([^/?#]+)$/);
      if (m) display = m[1];
    }
    return { id, handle: display ? display.toLowerCase() : null, display };
  }

  const normalise = (s) => s.replace(/\s+/g, ' ').trim();

  const sendToWorker = (msg) => chrome.runtime.sendMessage(msg);

  // ------------------------------------------------------------- rendering

  /**
   * Draws one post in one of these states:
   *   pending  — rewrite in flight: genuine text dimmed, "Inverting…" bar
   *   done     — inverted text shown, genuine hidden, "Show original" bar
   *   revealed — the user flipped back: genuine text, "Show inverted" bar
   *   same     — the model found nothing to invert: genuine text, quiet note
   *   error    — the backend failed: genuine text, reason + Retry/Settings
   *
   * Our box is a sibling right after X's tweetText. It is rebuilt only when
   * its signature changes, so repeated scans are no-ops and our own writes
   * cannot drive the MutationObserver into a loop.
   */
  function render(el, id, key, display, state, mode) {
    let box = el.nextElementSibling;
    if (!box || !box.hasAttribute('data-af-box')) {
      box = document.createElement('div');
      box.setAttribute('data-af-box', '');
      el.after(box);
    }
    const err = failed.get(key);
    const sig = `${key}|${mode}|${state}|${err?.kind || ''}|${err?.message || ''}`;
    if (box.dataset.afSig !== sig) {
      box.dataset.afSig = sig;
      box.dataset.afState = state;
      box.textContent = '';
      if (state === 'done') {
        const text = document.createElement('div');
        text.className = 'af-text';
        text.textContent = rewritten.get(key);
        box.append(text);
      }
      box.append(buildBar(id, display, state, err, mode));
    }
    flag(el, 'data-af-hidden', state === 'done' ? '' : null);
    flag(el, 'data-af-pending', state === 'pending' ? '' : null);
    syncTypography(el, box);
  }

  /**
   * The inverted text borrows the genuine node's typography classes, but X
   * sets the text colour as an *inline* style that tracks the theme, and one
   * of those classes hard-codes black. So the colour (and font) are copied
   * from the computed style on every pass: a theme switch or re-render is
   * picked up by the next scan without any per-theme knowledge.
   */
  function syncTypography(el, box) {
    const cs = getComputedStyle(el);
    if (box.style.getPropertyValue('--af-fg') !== cs.color) {
      box.style.setProperty('--af-fg', cs.color);
    }
    if (box.style.fontFamily !== cs.fontFamily) box.style.fontFamily = cs.fontFamily;
    const text = box.querySelector(':scope > .af-text');
    if (!text) return;
    const cls = `${el.className} af-text`;
    if (text.className !== cls) text.className = cls;
    if (text.style.color !== cs.color) text.style.color = cs.color;
    if (text.dir !== el.dir) text.dir = el.dir;
    if (el.lang && text.lang !== el.lang) text.lang = el.lang;
  }

  function button(label, onClick, title) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'af-link';
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('click', (e) => {
      // The whole article is a click target that opens the post; keep our
      // controls from doing that.
      e.preventDefault();
      e.stopPropagation();
      onClick();
    });
    return b;
  }

  function tag(text, extra = '') {
    const t = document.createElement('span');
    t.className = `af-tag ${extra}`.trim();
    t.textContent = text;
    return t;
  }

  const ERROR_TEXT = {
    setup: 'Inversion is off until you pick a model in setup.',
    auth: 'The model provider rejected your API key.',
    network: 'Couldn’t reach the model.',
    rate: 'The model provider is rate-limiting requests.',
    stale: 'X Inverse-Follow was updated. Reload this page.',
    other: 'Couldn’t invert this post.'
  };

  function buildBar(id, display, state, err, mode) {
    const m = MODES[mode];
    const bar = document.createElement('div');
    bar.className = 'af-bar';
    // Clicks on the bar's empty space should not open the post either.
    bar.addEventListener('click', (e) => e.stopPropagation());

    if (state === 'pending') {
      const spin = document.createElement('span');
      spin.className = 'af-spinner';
      spin.setAttribute('aria-hidden', 'true');
      bar.append(spin, tag(m.pending));
      bar.setAttribute('role', 'status');
    } else if (state === 'done') {
      const t = tag(m.label, 'af-label');
      t.title = m.doneTitle(display);
      bar.append(
        t,
        button('Show original', () => {
          revealed.add(id);
          scheduleScan();
        })
      );
    } else if (state === 'revealed') {
      bar.append(
        tag('Original', 'af-label'),
        button(m.back, () => {
          revealed.delete(id);
          scheduleScan();
        })
      );
    } else if (state === 'same') {
      const t = tag(m.same);
      t.title = m.sameTitle;
      bar.append(t);
    } else if (state === 'error') {
      const kind = err?.kind || 'other';
      const t = tag(kind === 'other' || !ERROR_TEXT[kind] ? m.failed : ERROR_TEXT[kind]);
      if (err?.message) t.title = err.message;
      bar.append(t);
      if (kind === 'stale') {
        bar.append(button('Reload', () => location.reload()));
      } else {
        if (kind !== 'setup') {
          bar.append(
            button('Retry', () => {
              failed.clear();
              scheduleScan();
            })
          );
        }
        if (kind === 'setup' || kind === 'auth' || kind === 'network') {
          bar.append(
            button(kind === 'setup' ? 'Open setup' : 'Settings', () =>
              sendToWorker({ type: 'openOptions' }).catch(() => {})
            )
          );
        }
      }
    }
    return bar;
  }

  /**
   * Where one piece of text stands: rewrite pending, done, revealed by the
   * user, left unchanged by the model ("same"), or failed. Queues the text the
   * first time it is seen. Posts and bios both go through here, so they share
   * the cache, retries and Show original.
   */
  function stateFor(revealId, key, readText, mode) {
    if (!originals.has(key)) originals.set(key, readText());
    if (rewritten.has(key)) {
      if (normalise(rewritten.get(key)) === normalise(originals.get(key))) return 'same';
      return revealed.has(revealId) ? 'revealed' : 'done';
    }
    if (failed.has(key)) return 'error';
    enqueue(key, originals.get(key), mode);
    return 'pending';
  }

  /** Shows X's genuine text again and drops our box next to it. */
  function clearBox(el) {
    if (!el) return;
    flag(el, 'data-af-hidden', null);
    flag(el, 'data-af-pending', null);
    const box = el.nextElementSibling;
    if (box?.hasAttribute('data-af-box')) box.remove();
  }

  /** Undo everything we did to one article. */
  function clear(article) {
    for (const el of ownParts(article, '[data-testid="tweetText"]')) clearBox(el);
    markAuthor(article, null);
  }

  /**
   * Avatar look + display-name prefix for one post's author, in mode
   * ('inverse' or 'amplify'), or cleared when mode is null. Applied and
   * cleared together.
   */
  function markAuthor(article, mode) {
    paintAvatar(article, mode);
    renameAuthor(article, mode);
  }

  function paintAvatar(article, mode) {
    const avatar = ownPart(article, '[data-testid="Tweet-User-Avatar"]');
    if (avatar) setLook(avatar, mode ? MODES[mode].look() : null, !!mode && !!MODES[mode].badge?.());
  }

  /**
   * Sets attribute name to value on one of X's elements, or removes it when
   * value is null, touching the DOM only on a real change so our writes do
   * not wake the observers for nothing.
   */
  function flag(el, name, value) {
    if (value === null) {
      if (el.hasAttribute(name)) el.removeAttribute(name);
    } else if (el.getAttribute(name) !== value) {
      el.setAttribute(name, value);
    }
  }

  /**
   * How every image inside el is drawn: 'negative', 'flip' (negative and
   * upside down), 'boost' (2x: richer, harsher, zoomed in), or null for as X
   * drew it. The look itself is in content.css.
   */
  function setLook(el, look, badge = false) {
    flag(el, 'data-af-look', look || null);
    flag(el, 'data-af-badge', badge ? '2x' : null);
  }

  /**
   * The deep-fried filter that content.css refers to as url(#af-deepfry):
   * a 3x3 sharpen, then fine monochrome grain mixed in, then the original
   * alpha put back so transparent edges stay transparent. Added to the page
   * once, and again if anything ever removes it.
   */
  function ensureFilters() {
    if (document.getElementById('af-filters')) return;
    const svg = document.createElementNS(SVG_NS, 'svg');
    svg.id = 'af-filters';
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('width', '0');
    svg.setAttribute('height', '0');
    svg.style.position = 'absolute';
    const el = (name, attrs, parent) => {
      const node = document.createElementNS(SVG_NS, name);
      for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, v);
      parent.append(node);
      return node;
    };
    const f = el('filter', { id: 'af-deepfry', 'color-interpolation-filters': 'sRGB', x: '0', y: '0', width: '100%', height: '100%' }, svg);
    el('feConvolveMatrix', { order: '3', kernelMatrix: '0 -1 0 -1 5 -1 0 -1 0', preserveAlpha: 'true', result: 'sharp' }, f);
    el('feTurbulence', { type: 'fractalNoise', baseFrequency: '0.85', numOctaves: '1', seed: '7', result: 'noise' }, f);
    el('feColorMatrix', { in: 'noise', type: 'saturate', values: '0', result: 'grain' }, f);
    el('feComposite', { in: 'sharp', in2: 'grain', operator: 'arithmetic', k1: '0', k2: '1', k3: '0.22', k4: '-0.11', result: 'fried' }, f);
    el('feComposite', { in: 'fried', in2: 'SourceAlpha', operator: 'in' }, f);
    document.documentElement.append(svg);
  }

  /**
   * Profile photos and banners outside posts: the profile header, hover
   * cards, "Who to follow" and similar lists, and the full-size viewer. X
   * names the owner in each: avatars carry
   * data-testid="UserAvatar-Container-<handle>", the banner links to
   * /<handle>/header_photo, and the viewer lives at /<handle>/photo.
   *
   * Avatars inside posts are left to markAuthor, which keeps a post's photo,
   * name and text in agreement, and leaves quoted posts as written.
   */
  const AVATAR_PREFIX = 'UserAvatar-Container-';

  function sweepProfileImages(active) {
    const lookFor = (handle) => {
      const mode = active && handle ? modeOf(handle.toLowerCase()) : null;
      return mode ? MODES[mode].look() : null;
    };
    const badgeFor = (handle) => {
      const mode = active && handle ? modeOf(handle.toLowerCase()) : null;
      return !!mode && !!MODES[mode].badge?.();
    };
    for (const c of document.querySelectorAll(`[data-testid^="${AVATAR_PREFIX}"]`)) {
      if (c.closest('article[data-testid="tweet"]')) continue;
      const handle = c.getAttribute('data-testid').slice(AVATAR_PREFIX.length);
      setLook(c, lookFor(handle), badgeFor(handle));
    }
    for (const a of document.querySelectorAll('a[href$="/header_photo"]')) {
      const m = a.getAttribute('href').match(/^\/([^/]+)\/header_photo$/);
      setLook(a, lookFor(m?.[1]));
    }
    // The full-size photo or banner viewer is a modal over the profile.
    const viewer = location.pathname.match(/^\/([^/]+)\/(photo|header_photo)$/);
    for (const modal of document.querySelectorAll('[aria-modal="true"]')) {
      setLook(modal, lookFor(viewer?.[1]));
    }
  }

  /**
   * Prefixes the display name: "Jane Doe" -> "inverse-Jane Doe".
   *
   * This prefixes rather than rewrites, so it needs no model call and cannot
   * mangle a name: the genuine name stays in its own text node and removing
   * our span restores it exactly. The @handle is deliberately left alone — it
   * is a link target and our own identification key.
   */
  function renameAuthor(article, mode) {
    const userName = ownPart(article, '[data-testid="User-Name"]');
    // First child of User-Name is the display-name link; the second holds the
    // @handle and timestamp.
    const holder = userName?.firstElementChild?.querySelector('span');
    if (holder) setPrefix(holder, mode ? MODES[mode].prefix() : null);
  }

  /**
   * Puts our prefix span (text) at the start of holder, or removes it when
   * text is empty. owner marks
   * prefixes placed by sweepNames, which removes its own stale ones.
   */
  function setPrefix(holder, text, owner = null) {
    const existing = holder.querySelector(':scope > [data-af-prefix]');
    if (!text) {
      existing?.remove();
      return;
    }
    let prefix = existing;
    if (!prefix) {
      prefix = document.createElement('span');
      prefix.setAttribute('data-af-prefix', '');
      holder.prepend(prefix);
    }
    if (prefix.textContent !== text) prefix.textContent = text;
    if (owner && prefix.dataset.afOwner !== owner) prefix.dataset.afOwner = owner;
  }

  /**
   * The span that holds a display name inside root: the first, and so the
   * outermost, span with visible text that is not an @handle. Emoji-only
   * names (drawn as images) have none and are left alone.
   */
  function nameHolder(root) {
    for (const span of root.querySelectorAll('span')) {
      if (span.closest('[data-af-prefix]')) continue;
      if (span.querySelector(':scope > [data-af-prefix]')) return span;
      const t = span.textContent.trim();
      if (t && !t.startsWith('@')) return span;
    }
    return null;
  }

  /** A name's text without our prefix, for comparing two copies of it. */
  function bareName(holder) {
    let t = '';
    for (const node of holder.childNodes) {
      if (node.nodeType === 1 && node.hasAttribute('data-af-prefix')) continue;
      t += node.textContent;
    }
    return normalise(t);
  }

  // Names inside posts belong to markAuthor (a quoted post keeps its author's
  // real name). Navigation and tab bars link to profiles under labels like
  // "Profile" or "Posts", which are not names. DMs are never touched.
  const NAME_SKIP = 'article[data-testid="tweet"], nav, [role="tablist"], [data-testid="DMDrawer"]';

  /**
   * Prefixes an inverse-followed account's display name everywhere outside
   * posts: their profile header and its sticky top bar, hover cards,
   * "Who to follow", follower and like lists, People search results, and
   * notification lines such as "Jane liked your post". Outside the profile
   * header, every one of these is a link to /<handle> whose text is the name.
   */
  function sweepNames(active) {
    const placed = new Set();
    const mark = (holder, handle, text) => {
      if (!holder) return;
      setPrefix(holder, text, handle);
      placed.add(holder);
    };

    if (active) {
      for (const [t, mode] of followed()) {
        const text = MODES[mode].prefix();
        if (!text) continue;
        for (const a of document.querySelectorAll(`a[href="${CSS.escape(`/${t}`)}" i]`)) {
          if (a.closest(NAME_SKIP)) continue;
          mark(nameHolder(a), t, text);
        }
      }

      const h = profileHandle();
      const mode = h ? modeOf(h.toLowerCase()) : null;
      const text = mode ? MODES[mode].prefix() : '';
      if (text) {
        const column = document.querySelector('[data-testid="primaryColumn"]');
        const header = column?.querySelector('[data-testid="UserName"]');
        const holder = header && nameHolder(header);
        if (holder) {
          mark(holder, h.toLowerCase(), text);
          // The sticky bar above the banner repeats the name in an h2. Match
          // it by text, so no other heading in the column is touched.
          const name = bareName(holder);
          for (const h2 of column.querySelectorAll('h2[role="heading"]')) {
            const hold = nameHolder(h2);
            if (hold && bareName(hold) === name) {
              mark(hold, h.toLowerCase(), text);
              break;
            }
          }
        }
      }
    }

    // Prefixes this sweep placed earlier that no longer apply: the account
    // was removed, the setting turned off, or X reused the node for another.
    for (const p of document.querySelectorAll('[data-af-prefix][data-af-owner]')) {
      if (!placed.has(p.parentElement)) p.remove();
    }
  }

  /** Whose bio this is: the hover card's account, or the open profile's. */
  function bioOwner(el) {
    const card = el.closest('[data-testid="HoverCard"]');
    if (card) {
      const avatar = card.querySelector(`[data-testid^="${AVATAR_PREFIX}"]`);
      return avatar ? avatar.getAttribute('data-testid').slice(AVATAR_PREFIX.length) : null;
    }
    return el.closest('[data-testid="primaryColumn"]') ? profileHandle() : null;
  }

  /**
   * An inverse-followed account's bio, on their profile and in hover cards,
   * rewritten like a post and with the same Show original control. The key
   * "bio:<handle>#<hash>" lets it share the post machinery. A bio with no
   * stance (a job title, a link) comes back unchanged and is left without a
   * note, since "Nothing to invert" under a bio reads as clutter.
   */
  function syncBios(active) {
    for (const el of document.querySelectorAll('[data-testid="UserDescription"]')) {
      const owner = bioOwner(el);
      const handle = owner?.toLowerCase();
      const raw = el.textContent;
      const mode = active && handle ? modeOf(handle) : null;
      if (!mode || !MODES[mode].bio() || !raw.trim()) {
        clearBox(el);
        continue;
      }
      const revealId = `bio:${handle}`;
      const key = `${revealId}#${hashText(raw)}${MODES[mode].suffix}`;
      const state = stateFor(revealId, key, () => el.innerText.trim() || raw.trim(), mode);
      if (state === 'same') clearBox(el);
      else render(el, revealId, key, owner, state, mode);
    }
  }

  // ------------------------------------------------------------ tab title

  // X titles a profile "Jane Doe (@jane) / X" and a post
  // 'Jane Doe on X: "the whole post" / X', so the browser tab, its history
  // and any bookmark would carry the genuine post. These are rewritten to
  // match the page. Matching is on X's English titles; others are left alone.
  let titleOurs = null; // the last title we wrote
  let titleBase = null; // X's own title that it replaced
  let focal = null; // { handle, key, state, mode } of the post a status page is about

  function syncTitle(active) {
    const current = document.title;
    if (current !== titleOurs) titleBase = current; // X has set a new title
    const want = active ? titleFor(titleBase) : null;
    if (want && want !== current) {
      titleOurs = want;
      document.title = want;
    } else if (!want && titleOurs && current === titleOurs) {
      titleOurs = null;
      document.title = titleBase;
    }
  }

  function titleFor(base) {
    if (!base) return null;
    // Keep an unread count such as "(3) " in front.
    const [, count = '', rest] = base.match(/^(\(\d+\+?\) )?([\s\S]*)$/);
    const place = placeFor(location.pathname);

    if (place === 'profiles') {
      const h = location.pathname.split('/')[1].toLowerCase();
      const mode = modeOf(h);
      const prefix = mode ? MODES[mode].prefix() : '';
      if (!prefix) return null;
      // Titles vary by tab ("Jane Doe (@jane)", "Media posts by Jane Doe
      // (@jane)"), so find the name the profile header shows and prefix
      // exactly that. Pages without the header are left alone.
      const header = document.querySelector('[data-testid="primaryColumn"] [data-testid="UserName"]');
      const holder = header && nameHolder(header);
      const name = holder && bareName(holder);
      const at = name ? rest.toLowerCase().indexOf(`${name} (@${h})`.toLowerCase()) : -1;
      if (at < 0) return null;
      return `${count}${rest.slice(0, at)}${prefix}${rest.slice(at)}`;
    }

    if (place === 'posts' && focal) {
      const prefix = MODES[focal.mode].prefix() || '';
      const quoted = rest.match(/^([\s\S]*?) on X: "([\s\S]*)" \/ X$/);
      const bare = quoted ? null : rest.match(/^([\s\S]*?) on X \/ X$/);
      const name = quoted?.[1] ?? bare?.[1];
      if (name == null) return null;
      const who = `${prefix}${name}`;
      if (!quoted) return `${count}${who} on X / X`;
      // While the rewrite is on its way, the tab shows no text at all rather
      // than the genuine post.
      if (focal.state === 'pending') return `${count}${who} on X / X`;
      if (focal.state === 'done') {
        const text = normalise(rewritten.get(focal.key) || '');
        const clipped = text.length > 200 ? `${text.slice(0, 199)}…` : text;
        return `${count}${who} on X: "${clipped}" / X`;
      }
      return prefix ? `${count}${who} on X: "${quoted[2]}" / X` : null;
    }
    return null;
  }

  // --------------------------------------------------------- target list

  /**
   * Puts one handle in mode ('inverse' or 'amplify'), out of the other list,
   * or out of both when mode is null. Resolves to the mode it had before, so
   * Undo can put it back exactly. Same rule as withMode() in settings.js.
   */
  async function setMode(handle, mode) {
    const h = handle.toLowerCase();
    const { settings: stored } = await chrome.storage.local.get('settings');
    const s = stored || {};
    const norm = (list) => (list || []).map((t) => String(t).replace(/^@/, '').toLowerCase());
    const prev = norm(s.targets).includes(h) ? 'inverse' : norm(s.amplified).includes(h) ? 'amplify' : null;
    const nextTargets = norm(s.targets).filter((t) => t !== h);
    const nextAmplified = norm(s.amplified).filter((t) => t !== h);
    if (mode === 'inverse') nextTargets.push(h);
    if (mode === 'amplify') nextAmplified.push(h);
    // The storage listener picks this up and re-renders everything on screen.
    await chrome.storage.local.set({ settings: { ...s, targets: nextTargets, amplified: nextAmplified } });
    return prev;
  }

  const capitalise = (t) => t.charAt(0).toUpperCase() + t.slice(1);

  /**
   * Turns mode on for handle (switching from the other mode if need be), or
   * off if it is already on, then confirms with a toast that has Undo.
   * Shared by every entry point.
   */
  async function toggleWithToast(handle, display, mode) {
    const next = modeOf(handle.toLowerCase()) === mode ? null : mode;
    let prev;
    try {
      prev = await setMode(handle, next);
    } catch {
      showToast('X Inverse-Follow was updated. Reload this page to use it.');
      return;
    }
    const text = !next
      ? `Stopped ${MODES[mode].ing} @${display}.`
      : prev
        ? `${capitalise(MODES[next].ing)} @${display} instead of ${MODES[prev].ing}.`
        : `${capitalise(MODES[next].ing)} @${display}. ${MODES[next].toastOn}`;
    showToast(text, { label: 'Undo', run: () => setMode(handle, prev) });
  }

  let toastTimer = null;
  function showToast(text, action) {
    let toast = document.getElementById('af-toast');
    if (!toast) {
      toast = document.createElement('div');
      toast.id = 'af-toast';
      toast.setAttribute('role', 'status');
      toast.setAttribute('aria-live', 'polite');
      // Stay up while the pointer is on it, so Undo is never snatched away.
      toast.addEventListener('mouseenter', () => clearTimeout(toastTimer));
      toast.addEventListener('mouseleave', () => {
        toastTimer = setTimeout(() => toast.classList.remove('af-show'), 2500);
      });
      document.body.append(toast);
    }
    toast.textContent = '';
    const msg = document.createElement('span');
    msg.textContent = text;
    toast.append(msg);
    if (action) {
      const b = document.createElement('button');
      b.type = 'button';
      b.textContent = action.label;
      b.addEventListener('click', () => {
        action.run();
        toast.classList.remove('af-show');
      });
      toast.append(b);
    }
    toast.classList.add('af-show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toast.classList.remove('af-show'), 8000);
  }

  // ------------------------------------------------- profile page control

  /** The handle whose profile we are on, or null. */
  function profileHandle() {
    const m = location.pathname.match(/^\/([A-Za-z0-9_]{1,15})\/?$/);
    if (!m || RESERVED.has(m[1].toLowerCase())) return null;
    return m[1];
  }

  /**
   * Inverse-following is a purely local list, so it gets its own controls
   * rather than touching X's Follow button: "Inverse-follow", and the smaller
   * side feature "2x-follow", next to Follow on the profile header. They are
   * sized down from X's buttons so both fit beside it.
   */
  function syncProfileButton() {
    const handle = profileHandle();
    const existing = document.getElementById('af-profile-controls');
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
    const h = handle.toLowerCase();

    let wrap = existing;
    if (!wrap || wrap.dataset.handle !== h || wrap.parentElement !== anchor.parentElement) {
      existing?.remove();
      wrap = document.createElement('span');
      wrap.id = 'af-profile-controls';
      wrap.dataset.handle = h;
      for (const mode of ['inverse', 'amplify']) {
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'af-profile-btn';
        btn.dataset.mode = mode;
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          toggleWithToast(h, handle, mode);
        });
        wrap.append(btn);
      }
      anchor.before(wrap);
    }

    // The header around the buttons has no font of its own; borrow X's from
    // the Follow button so ours do not fall back to the browser's serif.
    const font = getComputedStyle(followBtn.querySelector('span') || followBtn).fontFamily;
    if (wrap.style.fontFamily !== font) wrap.style.fontFamily = font;
    const current = modeOf(h);
    for (const btn of wrap.children) {
      const m = MODES[btn.dataset.mode];
      const on = current === btn.dataset.mode;
      const label = on ? m.following : m.follow;
      if (btn.textContent !== label) btn.textContent = label;
      btn.classList.toggle('af-on', on);
      btn.setAttribute('aria-pressed', String(on));
      btn.title = on ? m.titleOn(handle) : m.titleOff(handle);
    }
  }

  // ------------------------------------------------- post "⋯" menu item

  /**
   * X renders a post's ⋯ menu in a portal far from the post, so the menu
   * itself does not say whose post it belongs to. We remember which post's
   * button was pressed (pointer or keyboard) and add our item when a menu
   * appears shortly after. The menu's own "Block @handle" text is then used
   * to confirm we have the right account before inserting anything.
   */
  let menuContext = null; // { handle, display, at }

  function onMenuTrigger(e) {
    const btn = e.target?.closest?.('[data-testid="caret"], [data-testid="userActions"]');
    if (!btn) return;
    const article = btn.closest('article[data-testid="tweet"]');
    let display = null;
    if (article) display = identify(article).display;
    else if (btn.getAttribute('data-testid') === 'userActions') display = profileHandle();
    menuContext = display ? { handle: display.toLowerCase(), display, at: Date.now() } : null;
  }
  document.addEventListener('pointerdown', onMenuTrigger, true);
  document.addEventListener(
    'keydown',
    (e) => {
      if (e.key === 'Enter' || e.key === ' ') onMenuTrigger(e);
    },
    true
  );

  const SVG_NS = 'http://www.w3.org/2000/svg';
  // Two opposed arrows: "the opposite of what they said".
  const ICONS = {
    // Two opposed arrows: inverse-follow.
    inverse: 'M6.99 11 3 15l3.99 4v-3H14v-2H6.99v-3zM21 9l-3.99-4v3H10v2h7.01v3L21 9z',
    // A rising line: 2x-follow.
    amplify: 'M16 6l2.29 2.29-4.88 4.88-4-4L2 16.59 3.41 18l6-6 4 4 6.3-6.29L22 12V6z'
  };

  function syncMenu() {
    const dd = document.querySelector('[role="menu"] [data-testid="Dropdown"]');
    if (!dd) {
      // Forget a press that never produced a menu, so a later unrelated menu
      // cannot inherit it.
      if (menuContext && Date.now() - menuContext.at > 3000) menuContext = null;
      return;
    }
    const ctx = menuContext;
    let ours = [...dd.querySelectorAll(':scope > [data-af-menuitem]')];
    if (!ctx || !dd.textContent.toLowerCase().includes(`@${ctx.handle}`)) {
      ours.forEach((item) => item.remove());
      return;
    }

    // Two items, main feature first: "Inverse-follow @x", then "2x-follow @x".
    if (ours.length !== 2) {
      ours.forEach((item) => item.remove());
      const natives = [...dd.querySelectorAll(':scope > [role="menuitem"]')];
      const block = dd.querySelector(':scope > [data-testid="block"]');
      const template =
        block || natives.find((n) => n.tagName === 'DIV' && n.querySelector('svg') && n.querySelector('span'));
      if (!template) return;
      let after = block || natives[natives.length - 1];
      for (const mode of ['inverse', 'amplify']) {
        const item = makeMenuItem(template, natives, mode);
        after.after(item);
        after = item;
      }
      wireMenuKeys(dd);
      ours = [...dd.querySelectorAll(':scope > [data-af-menuitem]')];
    }

    const current = modeOf(ctx.handle);
    for (const item of ours) {
      const mode = item.dataset.afMenuitem;
      item.dataset.handle = ctx.handle;
      item.dataset.display = ctx.display;
      const label =
        current === mode ? MODES[mode].menuStop(ctx.display) : MODES[mode].menuStart(ctx.display, !!current);
      const span = item.querySelector('span');
      if (span && span.textContent !== label) span.textContent = label;
      // Our hover colour is a faint wash of the menu's own text colour, which
      // matches X's highlight in every theme.
      const fg = getComputedStyle(span || item).color;
      if (item.style.getPropertyValue('--af-fg') !== fg) item.style.setProperty('--af-fg', fg);
    }
  }

  /** One menu item for mode, cloned from a native item so it looks native. */
  function makeMenuItem(template, natives, mode) {
    const item = template.cloneNode(true);
    // The template may be the hovered or focused item and carry X's
    // highlight class. Keep only the classes every plain item shares.
    const plain = natives.filter((n) => n.tagName === 'DIV');
    item.className = [...template.classList].filter((c) => plain.every((n) => n.classList.contains(c))).join(' ');
    item.removeAttribute('data-testid');
    item.setAttribute('data-af-menuitem', mode);
    item.setAttribute('role', 'menuitem');
    item.setAttribute('tabindex', '0');

    const svg = item.querySelector('svg');
    if (svg) {
      svg.setAttribute('viewBox', '0 0 24 24');
      svg.replaceChildren();
      const g = document.createElementNS(SVG_NS, 'g');
      const path = document.createElementNS(SVG_NS, 'path');
      path.setAttribute('d', ICONS[mode]);
      g.append(path);
      svg.append(g);
    }

    const activate = (e) => {
      e.preventDefault();
      e.stopPropagation();
      closeMenu();
      toggleWithToast(item.dataset.handle, item.dataset.display, mode);
    };
    item.addEventListener('click', activate);
    item.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' || e.key === ' ') activate(e);
    });
    return item;
  }

  /**
   * Arrow-key navigation over the menu's items in DOM order, so ours is part
   * of the cycle exactly like a native item (wrapping at both ends).
   */
  function wireMenuKeys(dd) {
    if (dd.dataset.afKeys) return;
    dd.dataset.afKeys = '1';
    dd.addEventListener(
      'keydown',
      (e) => {
        if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
        const items = [...dd.querySelectorAll(':scope > [role="menuitem"]')];
        if (!items.length) return;
        const i = items.indexOf(document.activeElement);
        let next;
        if (e.key === 'Home') next = 0;
        else if (e.key === 'End') next = items.length - 1;
        else if (e.key === 'ArrowDown') next = i < 0 ? 0 : (i + 1) % items.length;
        else next = i < 0 ? items.length - 1 : (i - 1 + items.length) % items.length;
        e.preventDefault();
        e.stopPropagation();
        items[next].focus();
      },
      true
    );
  }

  /** Closes X's open menu the way a user would: Escape. */
  function closeMenu() {
    const target = document.activeElement || document.body;
    for (const type of ['keydown', 'keyup']) {
      target.dispatchEvent(
        new KeyboardEvent(type, { key: 'Escape', code: 'Escape', keyCode: 27, which: 27, bubbles: true, cancelable: true })
      );
    }
  }

  // ---------------------------------------------------------------- queue

  function enqueue(id, text, mode) {
    if (requested.has(id) || failed.has(id)) return;
    queue.set(id, { text, mode });
    if (!flushTimer) flushTimer = setTimeout(flush, 120);
  }

  /** Sends everything queued, one request per mode, since each has its own prompt. */
  function flush() {
    flushTimer = null;
    const byMode = {};
    for (const [id, { text, mode }] of queue) (byMode[mode] ||= []).push({ id, text });
    queue = new Map();
    for (const [mode, items] of Object.entries(byMode)) send(items, mode);
  }

  async function send(items, mode) {
    for (const item of items) requested.add(item.id);

    let res;
    try {
      res = await sendToWorker({ type: 'invert', items, mode });
    } catch (err) {
      // After the extension is reloaded or updated, this old copy of the
      // content script can no longer reach the worker.
      const stale = /context invalidated|receiving end does not exist/i.test(String(err));
      res = { ok: false, kind: stale ? 'stale' : 'other', error: String(err) };
    }
    for (const item of items) requested.delete(item.id);
    if (!res?.ok) {
      console.warn('[inverse-follow]', res?.error || 'no response from worker');
      const err = { kind: res?.kind || 'other', message: res?.error || '' };
      for (const item of items) failed.set(item.id, err);
      scheduleScan();
      return;
    }
    for (const [id, text] of Object.entries(res.results)) rewritten.set(id, text);
    scheduleScan();
  }

  // ----------------------------------------------------------------- scan

  function scan() {
    scanScheduled = false;
    syncProfileButton();
    syncMenu();
    const active = routeActive();
    ensureFilters();
    sweepProfileImages(active);
    sweepNames(active);
    syncBios(active);

    // On a post's own page, the post the URL names; its state feeds the title.
    const statusId = location.pathname.match(/\/status\/(\d+)/)?.[1] || null;
    focal = null;

    for (const article of document.querySelectorAll('article[data-testid="tweet"]')) {
      const { id, handle, display } = identify(article);
      if (!id || !handle) continue;

      const mode = active ? modeOf(handle) : null;
      if (!mode) {
        clear(article);
        continue;
      }

      // Polls stay as written, author marks included: an inverted question
      // above the genuine answer options would make no sense.
      if (ownPart(article, '[data-testid="cardPoll"]')) {
        clear(article);
        continue;
      }

      // The post's own text blocks. Usually one. A translation (X's
      // "Translate post", or its automatic one) either replaces the text in
      // place, which changes the hash and so gets a rewrite of its own, or
      // adds a second block, which is rewritten alongside the first.
      // textContent, not innerText, for the key: it reads the same whether or
      // not we have hidden the element, so hiding it cannot change the key.
      const blocks = ownParts(article, '[data-testid="tweetText"]').filter((el) => el.textContent.trim());
      if (!blocks.length) {
        // Media-only post: no text to rewrite, but the author still gets the
        // avatar look and the renamed byline.
        markAuthor(article, mode);
        continue;
      }
      let anyOk = false;
      blocks.forEach((el, i) => {
        const raw = el.textContent;
        const key = `${id}#${hashText(raw)}${MODES[mode].suffix}`;
        const state = stateFor(id, key, () => el.innerText.trim() || raw.trim(), mode);
        if (state !== 'error') anyOk = true;
        if (id === statusId && i === 0) focal = { handle, key, state, mode };
        render(el, id, key, display, state, mode);
      });
      markAuthor(article, anyOk ? mode : null);
    }
    syncTitle(active);

    // A box whose tweetText was swapped out from under it by a re-render
    // would otherwise linger with another post's text.
    for (const box of document.querySelectorAll('[data-af-box]')) {
      if (!box.previousElementSibling?.matches('[data-testid="tweetText"], [data-testid="UserDescription"]')) {
        box.remove();
      }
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
   * `__inverseFollow.probe()` from the extension's isolated world in devtools.
   * Reports counts rather than content, so it is safe to paste.
   */
  function probe() {
    const articles = [...document.querySelectorAll('article[data-testid="tweet"]')];
    const identified = articles.map(identify);
    const first = articles[0];
    const lastError = [...failed.values()].pop();
    return {
      path: location.pathname,
      place: placeFor(location.pathname),
      routeActive: routeActive(),
      enabled: settings.enabled,
      targets: [...targets],
      amplified: [...amplified],
      counts: {
        articles: articles.length,
        tweetText: document.querySelectorAll('[data-testid="tweetText"]').length,
        userName: document.querySelectorAll('[data-testid="User-Name"]').length,
        avatar: document.querySelectorAll('[data-testid="Tweet-User-Avatar"]').length,
        identified: identified.filter((i) => i.id && i.handle).length,
        matched: identified.filter((i) => i.handle && modeOf(i.handle)).length,
        polls: document.querySelectorAll('article [data-testid="cardPoll"]').length,
        // Posts showing two text blocks of their own: usually a translation.
        twoTextBlocks: articles.filter((a) => ownParts(a, '[data-testid="tweetText"]').length > 1).length,
        bios: document.querySelectorAll('[data-testid="UserDescription"]').length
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
      lastError: lastError ? lastError.kind : null,
      cached: rewritten.size
    };
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type === 'probe') {
      sendResponse(probe());
      return true;
    }
    return false;
  });

  globalThis.__inverseFollow = {
    probe,
    scan,
    settings: () => settings,
    targets: () => [...targets],
    amplified: () => [...amplified]
  };

  // `__inverseFollow` lives in the content script's isolated world, so the page
  // console cannot see it without switching the devtools context dropdown.
  // This attribute is on the shared DOM, so `document.documentElement.dataset
  // .inverseFollow` answers "is the content script alive?" from the normal console.
  document.documentElement.dataset.inverseFollow = chrome.runtime.getManifest().version;

  console.info(
    `[inverse-follow] content script loaded, v${chrome.runtime.getManifest().version}, path ${location.pathname}`
  );

  // scan() reads location.pathname every pass, so pushState navigation needs no
  // separate hook: any route change on X also mutates the DOM, which wakes this
  // observer. scan() is idempotent, so our own writes cannot loop it.
  new MutationObserver(scheduleScan).observe(document.body, {
    childList: true,
    subtree: true
  });

  // A theme switch restyles <html>/<body> and re-renders the inline colour on
  // every tweetText without necessarily adding or removing nodes. Rescan on
  // those attribute changes, and once more after X's re-render settles.
  const onTheme = () => {
    scheduleScan();
    setTimeout(scheduleScan, 300);
  };
  const themeObserver = new MutationObserver(onTheme);
  for (const node of [document.documentElement, document.body]) {
    themeObserver.observe(node, { attributes: true, attributeFilter: ['style', 'class'] });
  }
  matchMedia('(prefers-color-scheme: dark)').addEventListener('change', onTheme);

  // X sets the tab title after navigating, sometimes without touching the
  // body. Writing our own title wakes this too; the rescan finds nothing to
  // change, so it settles at once.
  new MutationObserver(scheduleScan).observe(document.head, {
    childList: true,
    subtree: true,
    characterData: true
  });

  window.addEventListener('popstate', scheduleScan);
  scheduleScan();
})();
