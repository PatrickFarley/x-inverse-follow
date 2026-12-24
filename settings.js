// Shared settings schema + loader. Imported by background.js and options.js.
// content.js cannot use ES modules, so it reads storage directly with the same keys.

export const DEFAULTS = {
  enabled: true,
  // Hosted Anthropic is the easiest setup for most people: paste one key.
  backend: 'anthropic', // 'anthropic' | 'openai' | 'ollama'
  targets: [], // inverse-followed: lowercase handles, no leading @
  // 2x-followed, same format. A handle is in one list or neither, never
  // both: every writer removes it from the other list.
  amplified: [],
  // Where inversion runs; everywhere by default, since "Show original" is the
  // way back to the genuine text. Direct messages are never touched. Keep in
  // sync with DEFAULTS.places and placeFor() in content.js.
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
  flipImages: true, // and upside down
  invertBio: true,
  renameAuthor: true,
  namePrefix: 'inverse-', // display name becomes "inverse-Jane Doe"
  // 2x-follow, the side feature. Its own switches, so neither mode's look
  // depends on the other's.
  amplifyBio: true,
  boostImages: true, // vivid colour, hard contrast, zoomed in 20%, inner glow
  deepFry: true, // ...plus sharpening and grain
  amplifyBadge: true, // a "2x" badge on their avatar's corner
  amplifyRename: true,
  amplifyPrefix: '2x-',
  batchSize: 8,
  anthropic: {
    apiKey: '',
    model: 'claude-haiku-5-5'
  },
  ollama: {
    baseUrl: 'http://localhost:11434',
    model: 'llama3.1:8b'
  },
  openai: {
    // Any OpenAI-compatible /chat/completions endpoint: LM Studio, vLLM,
    // OpenRouter, llama.cpp server, or OpenAI itself.
    baseUrl: 'https://api.openai.com/v1',
    apiKey: '',
    model: 'gpt-4.1-mini'
  }
};

// Earlier versions' default model ids, upgraded on read. Only a stored value
// equal to an old *default* is changed; a model the user typed is kept.
const RETIRED_DEFAULTS = { 'claude-haiku-4-5-20251001': DEFAULTS.anthropic.model };

export async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = stored.settings || {};
  const anthropic = { ...DEFAULTS.anthropic, ...(s.anthropic || {}) };
  anthropic.model = RETIRED_DEFAULTS[anthropic.model] || anthropic.model;
  return {
    ...DEFAULTS,
    ...s,
    places: { ...DEFAULTS.places, ...(s.places || {}) },
    anthropic,
    ollama: { ...DEFAULTS.ollama, ...(s.ollama || {}) },
    openai: { ...DEFAULTS.openai, ...(s.openai || {}) }
  };
}

/** The places a user can switch inversion on for, in display order. */
export const PLACES = [
  { key: 'home', label: 'Home timeline', short: 'Home' },
  { key: 'posts', label: 'A post’s own page and its replies', short: 'post pages' },
  { key: 'profiles', label: 'Profiles, including their bio, photo and banner', short: 'profiles' },
  { key: 'notifications', label: 'Notifications', short: 'notifications' },
  { key: 'search', label: 'Search and hashtags', short: 'search' },
  { key: 'lists', label: 'Lists', short: 'lists' },
  { key: 'other', label: 'Everywhere else (bookmarks, Explore, communities…)', short: 'other pages' }
];

/**
 * Whether the chosen backend has what it needs to make a call. Ollama and
 * local endpoints need no key, so they count as configured.
 */
export function isConfigured(s) {
  if (s.backend === 'anthropic') return !!s.anthropic.apiKey;
  if (s.backend === 'openai') {
    return !!s.openai.apiKey || /^https?:\/\/(localhost|127\.0\.0\.1)(:|\/|$)/.test(s.openai.baseUrl);
  }
  return s.backend === 'ollama';
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
}

/**
 * Puts handle in the list for mode ('inverse' or 'amplify') and out of the
 * other, or out of both when mode is null. Returns the changed fields.
 */
export function withMode(s, handle, mode) {
  const h = handle.toLowerCase();
  const strip = (list) => (list || []).map((t) => String(t).replace(/^@/, '').toLowerCase()).filter((t) => t !== h);
  const targets = strip(s.targets);
  const amplified = strip(s.amplified);
  if (mode === 'inverse') targets.push(h);
  if (mode === 'amplify') amplified.push(h);
  return { targets, amplified };
}
