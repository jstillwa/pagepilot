import { canonicalizeHttpUrl } from '../net/url-kernel';

type WireProtocol =
  | 'openai-responses'
  | 'openai-chat'
  | 'anthropic'
  | 'gemini'
  | 'mock';

type ProviderAuthHeader =
  | 'authorization-bearer'
  | 'x-api-key'
  | 'x-goog-api-key'
  | 'api-key'
  | 'none';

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
] as const;

export type ProviderId = (typeof PROVIDER_IDS)[number];

export interface ProviderProfile {
  readonly id: ProviderId;
  readonly name: string;
  readonly wire: WireProtocol;
  readonly defaultBaseUrl: string;
  readonly placeholderBaseUrl?: string;
  readonly defaultModel: string;
  readonly requiresApiKey: boolean;
  readonly requiresCustomBaseUrl: boolean;
  readonly isLocal: boolean;
  readonly supportsCustomBaseUrl: boolean;
  readonly authHeader: ProviderAuthHeader;
  readonly requiredOriginPattern: string | null;
}

interface ProfileInput {
  readonly id: ProviderId;
  readonly name: string;
  readonly wire: WireProtocol;
  readonly defaultBaseUrl: string;
  readonly placeholderBaseUrl?: string;
  readonly defaultModel: string;
  readonly requiresApiKey?: boolean;
  readonly requiresCustomBaseUrl?: boolean;
  readonly isLocal?: boolean;
  readonly authHeader?: ProviderAuthHeader;
  readonly requiredOriginPattern?: string | null;
}

function parseProviderBaseUrl(rawUrl: string): {
  normalizedUrl: string;
  protocol: 'http:' | 'https:';
  hostname: string;
} {
  const result = canonicalizeHttpUrl(rawUrl);
  if (!result.ok) {
    if (result.reason === 'EMPTY_URL') {
      throw new Error('Provider base URL must not be empty.');
    }
    if (result.reason === 'USERINFO_NOT_ALLOWED') {
      throw new Error('Provider base URL must not embed credentials.');
    }
    if (
      result.reason === 'PRIVILEGED_SCHEME' ||
      result.reason === 'DISALLOWED_SCHEME'
    ) {
      throw new Error(
        `Unsupported provider URL protocol (${result.detail}). Only http: and https: are allowed.`,
      );
    }
    throw new Error(`Provider base URL is not a valid URL: ${result.detail}.`);
  }

  const normalizedPath = result.pathname.replace(/\/+$/, '');
  return {
    normalizedUrl: `${result.origin}${normalizedPath}`,
    protocol: result.protocol,
    hostname: result.hostname,
  };
}

function toPatternFromUrl(rawUrl: string): string {
  const { protocol, hostname } = parseProviderBaseUrl(rawUrl);
  // WebExtension MV3 host match patterns omit port numbers.
  return `${protocol}//${hostname}/*`;
}

function defineProfile(input: ProfileInput): ProviderProfile {
  return {
    id: input.id,
    name: input.name,
    wire: input.wire,
    defaultBaseUrl: input.defaultBaseUrl,
    ...(input.placeholderBaseUrl !== undefined
      ? { placeholderBaseUrl: input.placeholderBaseUrl }
      : {}),
    defaultModel: input.defaultModel,
    requiresApiKey: input.requiresApiKey ?? true,
    requiresCustomBaseUrl: input.requiresCustomBaseUrl ?? false,
    isLocal: input.isLocal ?? false,
    supportsCustomBaseUrl: input.id !== 'mock',
    authHeader: input.authHeader ?? 'authorization-bearer',
    requiredOriginPattern:
      input.requiredOriginPattern !== undefined
        ? input.requiredOriginPattern
        : input.defaultBaseUrl
          ? toPatternFromUrl(input.defaultBaseUrl)
          : null,
  };
}

export const PROVIDER_REGISTRY: Readonly<Record<ProviderId, ProviderProfile>> =
  {
    'openai-responses': defineProfile({
      id: 'openai-responses',
      name: 'OpenAI (Responses)',
      wire: 'openai-responses',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1',
    }),
    'openai-chat': defineProfile({
      id: 'openai-chat',
      name: 'OpenAI (Chat Completions)',
      wire: 'openai-chat',
      defaultBaseUrl: 'https://api.openai.com/v1',
      defaultModel: 'gpt-4.1-mini',
    }),
    anthropic: defineProfile({
      id: 'anthropic',
      name: 'Anthropic',
      wire: 'anthropic',
      defaultBaseUrl: 'https://api.anthropic.com/v1',
      defaultModel: 'claude-sonnet-4-20250514',
      authHeader: 'x-api-key',
    }),
    gemini: defineProfile({
      id: 'gemini',
      name: 'Google Gemini',
      wire: 'gemini',
      defaultBaseUrl: 'https://generativelanguage.googleapis.com/v1beta',
      defaultModel: 'gemini-2.5-flash',
      authHeader: 'x-goog-api-key',
    }),
    openrouter: defineProfile({
      id: 'openrouter',
      name: 'OpenRouter',
      wire: 'openai-chat',
      defaultBaseUrl: 'https://openrouter.ai/api/v1',
      defaultModel: 'openai/gpt-4.1-mini',
    }),
    'azure-foundry': defineProfile({
      id: 'azure-foundry',
      name: 'Azure AI Foundry (v1)',
      wire: 'openai-responses',
      defaultBaseUrl: '',
      placeholderBaseUrl:
        'https://your-resource.services.ai.azure.com/openai/v1',
      defaultModel: 'gpt-4.1',
      requiresCustomBaseUrl: true,
      authHeader: 'api-key',
    }),
    ollama: defineProfile({
      id: 'ollama',
      name: 'Ollama (Local)',
      wire: 'openai-chat',
      defaultBaseUrl: 'http://localhost:11434/v1',
      defaultModel: 'qwen2.5:7b',
      requiresApiKey: false,
      isLocal: true,
      authHeader: 'none',
    }),
    lmstudio: defineProfile({
      id: 'lmstudio',
      name: 'LM Studio (Local)',
      wire: 'openai-chat',
      defaultBaseUrl: 'http://localhost:1234/v1',
      defaultModel: 'local-model',
      requiresApiKey: false,
      isLocal: true,
      authHeader: 'none',
    }),
    llamacpp: defineProfile({
      id: 'llamacpp',
      name: 'llama.cpp (Local)',
      wire: 'openai-chat',
      defaultBaseUrl: 'http://localhost:8080/v1',
      defaultModel: 'default',
      requiresApiKey: false,
      isLocal: true,
      authHeader: 'none',
    }),
    'custom-openai': defineProfile({
      id: 'custom-openai',
      name: 'Custom OpenAI-Compatible',
      wire: 'openai-chat',
      defaultBaseUrl: '',
      placeholderBaseUrl: 'https://api.example.com/v1',
      defaultModel: '',
      requiresApiKey: false,
      requiresCustomBaseUrl: true,
    }),
    mock: defineProfile({
      id: 'mock',
      name: 'Mock (Demo / Test)',
      wire: 'mock',
      defaultBaseUrl: '',
      defaultModel: 'mock-agent-v1',
      requiresApiKey: false,
      isLocal: true,
      authHeader: 'none',
    }),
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
  return parseProviderBaseUrl(rawUrl).normalizedUrl;
}

export function toOriginMatchPattern(rawUrl: string): string {
  return toPatternFromUrl(rawUrl);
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
    return toPatternFromUrl(resolveProviderBaseUrl(id, customBaseUrl));
  }
  return profile.requiredOriginPattern;
}
