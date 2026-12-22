// Shared settings schema + loader. Imported by background.js and options.js.
// content.js cannot use ES modules, so it reads storage directly with the same keys.

export const DEFAULTS = {
  enabled: true,
  backend: 'ollama', // 'ollama' | 'anthropic' | 'openai'
  targets: [], // lowercase handles, no leading @
  routes: ['/home'], // pathname prefixes where inversion is active
  invertAvatar: true,
  avatarFilter: 'invert(1)', // try 'invert(1) hue-rotate(180deg)' to keep hues
  renameAuthor: true,
  namePrefix: 'inverse-', // display name becomes "inverse-Jane Doe"
  showBadge: true,
  batchSize: 8,
  anthropic: {
    apiKey: '',
    model: 'claude-haiku-4-5-20251001'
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

export async function loadSettings() {
  const stored = await chrome.storage.local.get('settings');
  const s = stored.settings || {};
  return {
    ...DEFAULTS,
    ...s,
    anthropic: { ...DEFAULTS.anthropic, ...(s.anthropic || {}) },
    ollama: { ...DEFAULTS.ollama, ...(s.ollama || {}) },
    openai: { ...DEFAULTS.openai, ...(s.openai || {}) }
  };
}

export async function saveSettings(settings) {
  await chrome.storage.local.set({ settings });
}
