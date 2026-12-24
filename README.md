# X Inverse-Follow

A Chrome extension. Pick X accounts to *inverse-follow*; wherever their posts
appear on x.com (Home, post pages, their profile, notifications, search,
lists and the rest) they are rewritten by an AI model to argue the opposite.
Direct messages are never touched. Their bio is rewritten too. Their profile
photo and banner show as an upside-down photographic negative, and their name
reads `inverse-Jane Doe` wherever it appears: posts, their profile, hover
cards, lists, notifications and the browser tab. A small grey
**Inverted · Show original** line under each rewritten post or bio takes you
back to the real text in one click.

**2x-follow** is the side feature: a leveraged follow. A 2x-followed account's
posts keep their position but are stated at twice the strength: hedges gone,
claims certain and pushed further along whatever quality dominates the post. Their photo and banner get vivid colour, hard contrast, a
20% zoom, a white glow inside the edge and a deep-fried finish (sharpened and
grainy); their avatar wears a small orange **2x** badge, and their name reads
`2x-Jane Doe`. An account is inverse-followed or
2x-followed, never both.

## Install (unpacked)

1. Download or clone this folder.
2. Open `chrome://extensions` (or `brave://extensions`), turn on **Developer
   mode**, click **Load unpacked**, and pick the folder.
3. The settings page opens by itself. Connect a model (an Anthropic API key is
   quickest) and press **Test connection**.
4. Pin the extension: puzzle-piece icon right of the address bar → pin
   *X Inverse-Follow*.

After updating the folder, press reload on the extension's card **and** refresh
your X tab. Until you do, X shows a "Reload this page" note.

## Using it

- **Inverse-follow someone:** open the **⋯** menu on one of their posts (or on
  their profile) and choose **Inverse-follow @name**. The same item reads
  **Stop inverse-following @name** once they are on your list. There is also an
  **Inverse-follow** button next to Follow on their profile. A toast confirms
  every change and offers **Undo**.
- **Reposts and quotes:** a repost of an inverse-followed account's post is
  inverted like the post itself. When someone *quotes* them, the quoted post is
  shown as written. When they quote someone else, their own words are inverted
  and the post they quote is left alone.
- **Read the original:** click **Show original** under a rewritten post;
  **Show inverted** flips it back.
- **States you may see under a post:** *Inverting…* (in progress, the real text
  shown dimmed); *Nothing to invert* (the post had no opinion to reverse); a red
  note with **Retry** or **Open setup** when the model could not be reached.
- **Toolbar popup:** on/off switch, the list with one-click removal, and a
  banner when setup is unfinished or calls are failing.
- **Settings page:** an on/off switch in the header, then four numbered
  sections. **1. AI model**: provider, key and a model picked from a dropdown
  the provider's own API fills, with **Other…** to type any name. **2.
  Accounts**: add handles or profile URLs, several at once. **3. What
  changes**: bio on or off; photo and banner *Unchanged*, *Negative* or
  *Negative, upside down*; and the name prefix, with a live preview. **4.
  Where it runs**: one switch per kind of page. **Advanced** holds the
  rewrite cache button.

**Inverse-following is not following.** The list lives in this browser only. X is
never told, nothing is posted, and whether you follow the account is
unaffected. Each place inversion runs (Home, post pages, profiles,
notifications, search, lists, everywhere else) has its own switch in settings,
all on by default. Direct messages are always left alone.

**What is sent where:** the text of posts by inverse-followed accounts goes to the
model provider you chose, and nowhere else. Your API key stays in this
browser's extension storage (unencrypted) and is sent only to that provider.
No key ships with the extension.

## Debugging

- **Popup → Diagnostics** shows selector health for the active X tab: posts on
  screen, how many were identified, how many matched your list.
- **Is the content script alive?** From the page console:
  `document.documentElement.dataset.inverseFollow` gives the extension version.
- **Deeper:** `__inverseFollow.probe()` lives in the content script's isolated
  world; switch the devtools console context from `top` to *X Inverse-Follow*.

## Backends

Picked in options; all three go through the service worker, never the content
script, so x.com's CSP and CORS are both out of the picture.

| Backend | Config | Notes |
| --- | --- | --- |
| `ollama` | base URL + model | Free, local. Start Ollama with `OLLAMA_ORIGINS=chrome-extension://*` or it rejects the extension's origin. |
| `anthropic` | API key + model | Default backend and model `claude-haiku-5-5`, at low effort. Sends `anthropic-dangerous-direct-browser-access: true`, which is required from a browser context. |
| `openai` | base URL + key + model | Any OpenAI-compatible `/chat/completions`: LM Studio, vLLM, llama.cpp, OpenRouter, OpenAI. |

Hosts outside the manifest's list are requested as an optional permission when
you press **Test connection**.

Failures are classified (`setup`, `auth`, `network`, `rate`, `other`) in the
worker, so the post, popup and settings page can each say what went wrong in
plain words. The last outcome is kept under the `status` storage key.

## Design notes

**Node recycling.** X virtualises the timeline, so an element that has been
processed comes back holding a different post. No state lives on a DOM node:
everything is keyed by status id and reapplied on every scan pass.

**Nothing is destroyed.** The genuine `[data-testid="tweetText"]` node is hidden
with a class and our box (rewritten text plus label bar) is inserted as a
sibling. The text copies the original's `className` for typography. Restoring is
a class removal, React keeps ownership of its own children, and links inside the
original survive intact.

**Theme colour.** One of the copied classes (`css-146c3p1`) hard-codes black;
X overrides it with an inline `color` on the original. So the box copies the
original's *computed* colour and font on every scan pass, and a theme change
(attribute changes on `<html>`/`<body>`, or a system colour-scheme change)
triggers a rescan. No colour is hard-coded per theme.

**The ⋯ menu item.** X renders a post's menu in a portal that does not say whose
post it is. A capture-phase `pointerdown`/`keydown` listener records which
post's ⋯ button was pressed; when a `[role="menu"] [data-testid="Dropdown"]`
appears, the item is inserted only if the menu's text mentions that `@handle`
(X's own "Block @handle"). The item is a clone of a native item, minus X's
transient highlight class, so it inherits padding, type and colour. Hover uses
a 3% wash of the menu's text colour, which is what X uses. Arrow keys,
Home/End move focus over all items in DOM order, wrapping; Enter or Space
activates; the menu closes with a synthetic Escape.

**Quote-tweets are excluded.** A quoted post has no `article` of its own — it is
a nested `div[role="link"]` card. Any candidate node whose nearest
`[role="link"]` ancestor sits inside the article is skipped, which also stops the
quoted author's handle from being read as the post author.

**Where it runs.** `placeFor()` in `content.js` sorts the current path into
`home`, `posts` (`/<user>/status/<id>`), `profiles`, `notifications`, `search`
(including hashtags), `lists`, `other` or `dms`. Each but `dms` has a switch
in `settings.places`, all on by default; `dms` (`/messages`, `/i/chat`) is
never inverted. The scan reads `location.pathname` every pass, so `pushState`
navigation needs no hook: any route change on X also mutates the DOM, which
wakes the observer. Back-navigation to the feed re-inverts recycled nodes for
free.

**Failure mode is the truth.** While a rewrite is in flight the real text is
shown dimmed, not blanked. A backend error leaves the genuine post in place
with a note saying why. A post the model drops from its response falls back to
its original text and is labelled *Nothing to invert*. Changing any setting
retries failed posts.

**Profile images outside posts.** X names the owner of every avatar
(`data-testid="UserAvatar-Container-<handle>"`) and banner (a link to
`/<handle>/header_photo`), so a sweep on each scan inverts those belonging to
inverse-followed accounts on the profile header, hover cards, "Who to follow"
and the full-size photo viewer. Avatars inside posts are left to the per-post
logic, so a quoted post keeps its original photo.

**Names outside posts.** Hover cards, "Who to follow", follower, like and list
member lists, People search results and notification lines all show a name as
a link to `/<handle>` whose text is the name, so one sweep prefixes those. It
skips posts (handled per post, so a quoted author keeps their real name),
`nav`, tab bars (the "Profile" and "Posts" links point at a handle too) and the
DM drawer. The profile header has no such link; its `UserName` block is
prefixed directly, and the sticky top bar's `h2` is matched to it by text.

**Two modes, one table.** `MODES` in `content.js` holds everything that
differs between inverse-follow and 2x-follow: wording, name prefix, image look
(`data-af-look` = `negative`, `flip` or `boost`) and a cache-key suffix
(`#2x`) so the two rewrites of one post never share a cache entry. Settings
keep two lists, `targets` (inverse) and `amplified` (2x). Every writer removes
the handle from the other list (`withMode()` in `settings.js`, `setMode()` in
`content.js`), and if they ever overlap, inverse wins. Queued posts go to the
worker one request per mode, and the worker picks the prompt by mode.

**The 2x prompt** names the post's bottom line (`point`) and the quality that
most defines it (`axis`: alarm, contempt, hype, gloom, certainty...), then
rewrites it to argue the point harder and push the axis further. Hedges go,
claims become certainties, numbers and predictions move further the same way,
and the subject and targets stay. Harsh or cruel posts are amplified like any
other, with no softening. The one limit is that it does not introduce slurs,
threats or calls for violence the original lacks. Those are what models most
often refuse, and a refusal fails the whole batch of posts.

**The 2x look.** `data-af-look="boost"` is CSS only: `saturate(2.4)
contrast(1.5)` and `scale(1.2)` on the picture, and an inward white glow from
an `::after` overlay (rounded to the circle on avatars, square on the banner).
`boost-fried` adds `url(#af-deepfry)`, an SVG filter that `content.js` puts on
the page once: a 3x3 sharpen, then fine monochrome grain, then the original
alpha restored. SVG filters run on the CPU, but only over avatar-sized areas
and the one banner, and only when they repaint. The badge is an `::before` on
the avatar box (`data-af-badge`), larger under the profile header's
`/<handle>/photo` link. X clips avatars to their circle on an outer element, so
the zoom stays inside it; the banner link gets `overflow: hidden`; the
full-size photo viewer skips the zoom. Deep-fried and the badge each have
their own switch.

**Marks are attributes, not classes.** Hiding the genuine text, the dimmed
pending state and the image negative are all data attributes
(`data-af-hidden`, `data-af-pending`, `data-af-negative`). React rewrites an
element's class list when its hover or scroll styling changes; that wiped an
added class off the banner link without any DOM insertion to trigger a rescan,
so the banner flipped back on mouse-over. React leaves attributes it does not
manage alone.

**Translations.** A post can show more than one block of its own text: X's
**Translate post** (or its automatic translation) either replaces the text in
place, which changes the text hash and so gets a rewrite of its own, or adds a
second `tweetText` block, which is rewritten alongside the first. Either way
the reader sees the translation inverted. The popup's Diagnostics counts posts
showing two text blocks.

**Bio.** `UserDescription` on the profile and in hover cards goes through the
same queue, cache and Show original as posts, keyed `bio:<handle>#<hash>`. A
bio with no stance comes back unchanged and is left without a note.

**Tab title.** X titles a post's page `Jane on X: "the whole post" / X`, so the
genuine text would sit in the tab, history and bookmarks. On a post page the
title shows no text while the rewrite loads, then the rewrite; on a profile the
name is prefixed. Only X's English title formats are recognised.

**Model list.** The worker fetches the chosen provider's models: Anthropic
`GET /v1/models?lifecycle[]=active` (display names, newest first), an
OpenAI-compatible `GET /models` (chat models only: ids matching embedding,
audio, image and similar are dropped), or Ollama `GET /api/tags`. The list
reloads when the provider, key or URL changes, and on **↻**.

**Icon.** `icons/*.png` is a black X-style mark on red, drawn by a short Pillow
script rather than taken from X's artwork. At 16 and 32 px the wide stroke is
solid so it stays legible.

**Author treatment.** On an altered post the avatar renders as a negative and
the display name is prefixed — `inverse-Jane Doe`. The prefix is a span
prepended to the name, not a rewrite: the genuine name stays in its own text
node, removing the span restores it exactly, and no model call is involved. The
@handle is deliberately untouched, being both a link target and our own
identification key. Avatar, name and text are applied and cleared together, so
they can never disagree about whether a post is inverted.

**Marker.** Altered posts always get a small grey `INVERTED · Show original`
line, deliberately quiet so it does not compete with the post. Its grey is the
post's own text colour at 45%, so it suits every theme. It cannot be turned off,
because it is the way back to the genuine text.

**Prompt.** The model first states the post's bottom line (`point`) and its
reverse (`opposite`), then writes `text`. Only `text` is used; the other two
fields make the model commit to what it is reversing. The prompt also warns
against two opposite failures:

- *Too little:* flipping only the last line and leaving the sentences before it
  arguing the original point. Every sentence that takes a side must flip.
- *Too much:* the double flip inside one sentence. Negating both the condition
  and the result of "if you yield, they'll make your life hell" gives "if you
  don't yield, life will be peaceful", which still argues the original point.

It then checks the rewrite one sentence at a time. The worked example is
invented on purpose: an earlier version used a real post's sentence as its
example, and for that post the model copied the example answer and left the
rest unchanged.

## Known gaps

- **Selectors churn.** `tweet`, `tweetText`, `User-Name`, `Tweet-User-Avatar`,
  `caret`, `Dropdown`, `block` and the `role="link"` quote card were verified on
  a logged-in timeline in December 2026, but X changes its markup. If nothing
  happens, check these first (the popup's Diagnostics helps).
- Media-only posts get the avatar negative but no text change.
- Rewrites are keyed by status id **plus a hash of the post's text**. The
  timeline cuts long posts short ("Show more") and the post's own page shows
  them whole; keying by id alone made the full page show the rewrite of the
  shortened text. Each version now gets its own rewrite.
- Changing the prompt means bumping
  `PROMPT_VERSION` in `background.js`, which discards old rewrites; after
  switching models, use **Advanced → Clear rewrite cache**.
- On a post's page, replies from other people still respond to the genuine
  post, so a rewritten post can sit above replies that no longer fit it.
- Posts with a poll are left exactly as written, author marks included: an
  inverted question over the genuine options would make no sense.
- Not inverted yet: long-form Articles, Community Notes (written about the
  genuine post), and names in the search box's typeahead list.
