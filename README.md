# X Anti-Follow

MV3 extension. Posts by designated accounts are rewritten to argue the opposite
on the home timeline; their avatar renders as a photographic negative. Click
through to the post and you see the genuine text.

## Install (unpacked)

1. `chrome://extensions` → enable **Developer mode** → **Load unpacked** →
   select this directory.
2. **Pin it** — click the puzzle-piece icon right of the address bar, find
   *X Anti-Follow*, click the pin. Without this there is no toolbar button and
   the popup looks like it does not exist.
3. Open the popup → **Options** → pick a backend → **Test backend** → **Save**.
4. Visit the profile of an account you want inverted and hit **Anti-follow**.

After a `git pull`, hit **Reload** on the extension card *and* refresh the x.com
tab — the old content script stays live in the page otherwise.

## Debugging

- **Popup diagnostics** — the popup reads selector health from the active tab:
  path, route state, posts on screen, how many were identified, how many matched
  the target list, and a count per selector. Zeros are highlighted.
- **Is the content script alive?** From the ordinary page console:
  `document.documentElement.dataset.antiFollow` → the extension version.
- **Deeper** — `__antiFollow.probe()` lives in the content script's *isolated
  world*. The page console cannot see it; switch the devtools console context
  dropdown from `top` to *X Anti-Follow* first, or it throws
  `__antiFollow is not defined`.

## Where anti-following is controlled

Three surfaces, one list in `chrome.storage.local`; a change on any of them
re-renders the others immediately.

- **Profile header** — an `Anti-follow` / `Anti-following` pill injected next to
  X's own Follow button. The primary control, and the only one that needs no
  typing.
- **Toolbar popup** — master on/off switch, one-click anti-follow for whatever
  profile the active tab is showing, and the full list with per-account removal.
- **Options page** — bulk textarea, routes, avatar filter, backend credentials.

**Anti-following is orthogonal to following.** It is a local list in this
browser; X is never told anything, nothing is posted, and the account's actual
follow state is untouched. You can anti-follow someone you do not follow — but
since inversion is gated to `/home`, it only has an effect where their posts
actually reach your timeline: accounts you follow, or anything the algorithm
pushes into **For you**.

## Backends

Picked in options; all three go through the service worker, never the content
script, so x.com's CSP and CORS are both out of the picture.

| Backend | Config | Notes |
| --- | --- | --- |
| `ollama` | base URL + model | Free, local. Start Ollama with `OLLAMA_ORIGINS=chrome-extension://*` or it rejects the extension's origin. |
| `anthropic` | API key + model | Default `claude-haiku-4-5-20251001`. Sends `anthropic-dangerous-direct-browser-access: true`, which is required from a browser context. |
| `openai` | base URL + key + model | Any OpenAI-compatible `/chat/completions`: LM Studio, vLLM, llama.cpp, OpenRouter, OpenAI. |

Non-default hosts are requested as an optional permission when you save.

## Design notes

**Node recycling.** X virtualises the timeline, so an element that has been
processed comes back holding a different post. No state lives on a DOM node:
everything is keyed by status id and reapplied on every scan pass.

**Nothing is destroyed.** The genuine `[data-testid="tweetText"]` node is hidden
with a class and the rewritten text is inserted as a sibling that copies its
`className` for typography. Restoring is a class removal, React keeps ownership
of its own children, and links inside the original survive intact.

**Quote-tweets are excluded.** A quoted post has no `article` of its own — it is
a nested `div[role="link"]` card. Any candidate node whose nearest
`[role="link"]` ancestor sits inside the article is skipped, which also stops the
quoted author's handle from being read as the post author.

**Route gating.** `settings.routes` is a list of pathname prefixes, `/home` by
default. The scan reads `location.pathname` every pass, so `pushState`
navigation needs no hook: any route change on X also mutates the DOM, which
wakes the observer. Back-navigation to the feed re-inverts recycled nodes for
free.

**Failure mode is the truth.** While a rewrite is in flight the real text is
shown dimmed, not blanked. A backend error leaves the genuine post in place and
logs to the console. A post the model drops from its response falls back to its
original text.

**Author treatment.** On an altered post the avatar renders as a negative and
the display name is prefixed — `inverse-Jane Doe`. The prefix is a span
prepended to the name, not a rewrite: the genuine name stays in its own text
node, removing the span restores it exactly, and no model call is involved. The
@handle is deliberately untouched, being both a link target and our own
identification key. Avatar, name and text are applied and cleared together, so
they can never disagree about whether a post is inverted.

**Marker.** Altered posts get a pink outline and an `INVERTED` badge so a
screenshot can't escape looking like a real post. The name prefix is in the same
accent colour for the same reason. All of it can be turned off, but then nothing
distinguishes fabricated text from real text.

## Known gaps

- **Selectors are unverified against a logged-in timeline.** `tweet`,
  `tweetText`, `User-Name`, `Tweet-User-Avatar` and the `role="link"` quote card
  are all current as of writing, but X churns its markup. If nothing happens,
  check these first in devtools.
- Media-only posts get the avatar negative but no text change.
- The rewrite cache is keyed by status id and never invalidated, so editing the
  prompt means **Clear cache** to see the effect.
- Only the home timeline is gated on purpose. Adding `/search` or a list path to
  `routes` works, but inversion then follows the account into contexts where
  other people reply to it, which reads strangely.
