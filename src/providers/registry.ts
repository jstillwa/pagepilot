export type WireProtocol =
  | 'openai-responses'
  | 'openai-chat'
  | 'anthropic'
  | 'gemini'
  | 'mock';

export type ProviderId =
  | 'openai-responses'
  | 'openai-chat'
  | 'anthropic'
  | 'gemini'
  | 'openrouter'
  | 'azure-foundry'
  | 'ollama'
  | 'lmstudio'
  | 'llamacpp'
  | 'custom-openai'
  | 'mock';

export type ProviderAuthHeader =
  | 'authorization-bearer'
  | 'x-api-key'
  | 'x-goog-api-key'
  | 'api-key'
  | 'none';

export interface ProviderProfile {
  readonly id: ProviderId;
  readonly name: string;
  readonly wire: WireProtocol;
  readonly supportedWires: readonly WireProtocol[];
  readonly defaultBaseUrl: string;
  readonly placeholderBaseUrl?: string;
  readonly defaultModel: string;
  readonly requiresApiKey: boolean;
  readonly requiresCustomBaseUrl: boolean;
  readonly isLocal: boolean;
  readonly supportsCustomBaseUrl: boolean;
  readonly supportsVision: boolean;
  readonly supportsToolCalls: boolean;
  readonly supportsReasoning: boolean;
  readonly authHeader: ProviderAuthHeader;
  readonly requiredOriginPattern: string | null;
  readonly notes?: string;
}

export const PROVIDER_IDS = [
  'openai-responses',
  'openai-chat',
  'anthropic',
  'gemini',
  'openrouter',
  'azure-foundry',
  'ollama',
  'lmstudio',
  'llamacpp',
  'custom-openai',
  'mock',
] as const satisfies readonly ProviderId[];

export const PROVIDER_REGISTRY: Readonly<Record<ProviderId, ProviderProfile>> =
  {
    'openai-responses': {
      id: 'openai-responses',
      name: 'OpenAI (Responses)',
      wire: 'openai-responses',
      supportedWires: ['openai-responses', 'openai-chat'],
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
      requiresApiKey: true,
      requiresCustomBaseUrl: false,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'authorization-bearer',
      requiredOriginPattern: 'https://api.openai.com/*',
    },
    'openai-chat': {
      id: 'openai-chat',
      name: 'OpenAI (Chat Completions)',
      wire: 'openai-chat',
      supportedWires: ['openai-chat', 'openai-responses'],
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
      requiresApiKey: true,
      requiresCustomBaseUrl: false,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: false,
      authHeader: 'authorization-bearer',
      requiredOriginPattern: 'https://api.openai.com/*',
    },
    anthropic: {
      id: 'anthropic',
      name: 'Anthropic',
      wire: 'anthropic',
      supportedWires: ['anthropic'],
      defaultBaseUrl: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-sonnet-4-20250514',
      requiresApiKey: true,
      requiresCustomBaseUrl: false,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'x-api-key',
      requiredOriginPattern: 'https://api.anthropic.com/*',
      notes:
        'Browser extension requests require anthropic-dangerous-direct-browser-access: true.',
    },
    gemini: {
      id: 'gemini',
      name: 'Google Gemini',
      wire: 'gemini',
      supportedWires: ['gemini'],
      defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      requiresApiKey: true,
      requiresCustomBaseUrl: false,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'x-goog-api-key',
      requiredOriginPattern: 'https://generativelanguage.googleapis.com/*',
      notes:
        'Pass API key via x-goog-api-key header; never via ?key= query param.',
    },
    openrouter: {
      id: 'openrouter',
      name: 'OpenRouter',
      wire: 'openai-chat',
      supportedWires: ['openai-chat'],
      defaultBaseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-4.1-mini',
      requiresApiKey: true,
      requiresCustomBaseUrl: false,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'authorization-bearer',
      requiredOriginPattern: 'https://openrouter.ai/*',
    },
    'azure-foundry': {
      id: 'azure-foundry',
      name: 'Azure AI Foundry (v1)',
      wire: 'openai-responses',
      supportedWires: ['openai-responses', 'openai-chat'],
      defaultBaseUrl: '',
      placeholderBaseUrl:
        'https://your-resource.services.ai.azure.com/openai/v1',
      defaultModel: 'gpt-4.1',
      requiresApiKey: true,
      requiresCustomBaseUrl: true,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'api-key',
      requiredOriginPattern: null,
      notes: 'Requires your Azure AI Foundry v1 resource endpoint URL.',
    },
    ollama: {
      id: 'ollama',
      name: 'Ollama (Local)',
      wire: 'openai-chat',
      supportedWires: ['openai-chat'],
      defaultBaseUrl: 'http://localhost:11434/v1',
      defaultModel: 'qwen2.5:7b',
      requiresApiKey: false,
      requiresCustomBaseUrl: false,
      isLocal: true,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'none',
      requiredOriginPattern: 'http://localhost/*',
      notes:
        'Requires localhost host permission and Origin-stripping DNR rule or OLLAMA_ORIGINS.',
    },
    lmstudio: {
      id: 'lmstudio',
      name: 'LM Studio (Local)',
      wire: 'openai-chat',
      supportedWires: ['openai-chat'],
      defaultBaseUrl: 'http://localhost:1234/v1',
      defaultModel: 'local-model',
      requiresApiKey: false,
      requiresCustomBaseUrl: false,
      isLocal: true,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: false,
      authHeader: 'none',
      requiredOriginPattern: 'http://localhost/*',
    },
    llamacpp: {
      id: 'llamacpp',
      name: 'llama.cpp (Local)',
      wire: 'openai-chat',
      supportedWires: ['openai-chat'],
      defaultBaseUrl: 'http://localhost:8080/v1',
      defaultModel: 'default',
      requiresApiKey: false,
      requiresCustomBaseUrl: false,
      isLocal: true,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: false,
      authHeader: 'none',
      requiredOriginPattern: 'http://localhost/*',
    },
    'custom-openai': {
      id: 'custom-openai',
      name: 'Custom OpenAI-Compatible',
      wire: 'openai-chat',
      supportedWires: ['openai-chat', 'openai-responses'],
      defaultBaseUrl: '',
      placeholderBaseUrl: 'https://api.example.com/v1',
      defaultModel: '',
      requiresApiKey: false,
      requiresCustomBaseUrl: true,
      isLocal: false,
      supportsCustomBaseUrl: true,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'authorization-bearer',
      requiredOriginPattern: null,
    },
    mock: {
      id: 'mock',
      name: 'Mock (Demo / Test)',
      wire: 'mock',
      supportedWires: ['mock'],
      defaultBaseUrl: '',
      defaultModel: 'mock-agent-v1',
      requiresApiKey: false,
      requiresCustomBaseUrl: false,
      isLocal: true,
      supportsCustomBaseUrl: false,
      supportsVision: true,
      supportsToolCalls: true,
      supportsReasoning: true,
      authHeader: 'none',
      requiredOriginPattern: null,
    },
  };

export function isProviderId(value: string): value is ProviderId {
  return Object.hasOwn(PROVIDER_REGISTRY, value);
}

export function getProviderProfile(id: ProviderId): ProviderProfile {
  if (!isProviderId(id)) {
    throw new Error(`Unknown provider: ${String(id)}`);
  }
  return PROVIDER_REGISTRY[id];
}

export function listProviderProfiles(): ProviderProfile[] {
  return PROVIDER_IDS.map((id) => PROVIDER_REGISTRY[id]);
}

export function normalizeProviderBaseUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim();
  if (!trimmed) {
    throw new Error('Provider base URL must not be empty.');
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error('Provider base URL is not a valid URL.');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(
      `Unsupported provider URL protocol "${parsed.protocol}". Only http: and https: are allowed.`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error('Provider base URL must not embed credentials.');
  }
  if (!parsed.hostname) {
    throw new Error('Provider base URL must include a hostname.');
  }

  const normalizedPath = parsed.pathname.replace(/\/+$/, '');
  return `${parsed.origin}${normalizedPath}`;
}

export function toOriginMatchPattern(rawUrl: string): string {
  const normalized = normalizeProviderBaseUrl(rawUrl);
  const parsed = new URL(normalized);
  // WebExtension MV3 host match patterns omit port numbers.
  return `${parsed.protocol}//${parsed.hostname}/*`;
}

export function resolveProviderBaseUrl(
  id: ProviderId,
  customBaseUrl?: string,
): string {
  const profile = getProviderProfile(id);
  if (profile.id === 'mock') {
    return '';
  }

  const candidate =
    typeof customBaseUrl === 'string' && customBaseUrl.trim().length > 0
      ? customBaseUrl
      : profile.defaultBaseUrl;

  if (!candidate) {
    throw new Error(`Provider "${profile.id}" requires a configured base URL.`);
  }

  if (
    typeof customBaseUrl === 'string' &&
    customBaseUrl.trim().length > 0 &&
    !profile.supportsCustomBaseUrl
  ) {
    throw new Error(
      `Provider "${profile.id}" does not support custom base URLs.`,
    );
  }

  return normalizeProviderBaseUrl(candidate);
}

export function getProviderOriginPattern(
  id: ProviderId,
  customBaseUrl?: string,
): string | null {
  const profile = getProviderProfile(id);
  if (profile.id === 'mock') {
    return null;
  }

  if (typeof customBaseUrl === 'string' && customBaseUrl.trim().length > 0) {
    return toOriginMatchPattern(resolveProviderBaseUrl(id, customBaseUrl));
  }

  if (profile.requiredOriginPattern) {
    return profile.requiredOriginPattern;
  }

  if (profile.requiresCustomBaseUrl) {
    return null;
  }

  return toOriginMatchPattern(resolveProviderBaseUrl(id));
}
