import { describe, expect, it } from 'vitest';
import {
  getProviderOriginPattern,
  getProviderProfile,
  listProviderProfiles,
  normalizeProviderBaseUrl,
  PROVIDER_IDS,
  PROVIDER_REGISTRY,
  resolveProviderBaseUrl,
  toOriginMatchPattern,
} from '../src/providers/registry';

describe('WS-2 Provider registry', () => {
  it('registers all 11 required providers with expected wire protocols and auth headers', () => {
    const profiles = listProviderProfiles();
    expect(profiles.map((p) => p.id)).toEqual([...PROVIDER_IDS]);
    expect(profiles).toHaveLength(11);

    expect(getProviderProfile('openai-responses').wire).toBe(
      'openai-responses',
    );
    expect(getProviderProfile('openai-chat').wire).toBe('openai-chat');
    expect(getProviderProfile('anthropic').authHeader).toBe('x-api-key');
    expect(getProviderProfile('gemini').authHeader).toBe('x-goog-api-key');
    expect(getProviderProfile('openrouter').defaultBaseUrl).toBe(
      'https://openrouter.ai/api/v1',
    );
    expect(getProviderProfile('azure-foundry').requiresCustomBaseUrl).toBe(
      true,
    );
    expect(getProviderProfile('ollama').defaultBaseUrl).toBe(
      'http://localhost:11434/v1',
    );
    expect(getProviderProfile('lmstudio').defaultBaseUrl).toBe(
      'http://localhost:1234/v1',
    );
    expect(getProviderProfile('llamacpp').defaultBaseUrl).toBe(
      'http://localhost:8080/v1',
    );
    expect(getProviderProfile('custom-openai').requiresCustomBaseUrl).toBe(
      true,
    );
    expect(getProviderProfile('mock').wire).toBe('mock');
  });

  it('computes MV3 origin match patterns without ports', () => {
    expect(toOriginMatchPattern('http://localhost:11434/v1')).toBe(
      'http://localhost/*',
    );
    expect(toOriginMatchPattern('https://api.openai.com/v1/')).toBe(
      'https://api.openai.com/*',
    );

    expect(getProviderOriginPattern('ollama')).toBe('http://localhost/*');
    expect(
      getProviderOriginPattern('ollama', 'http://127.0.0.1:11434/v1'),
    ).toBe('http://127.0.0.1/*');
    expect(
      getProviderOriginPattern(
        'azure-foundry',
        'https://my-hub.services.ai.azure.com/openai/v1',
      ),
    ).toBe('https://my-hub.services.ai.azure.com/*');
    expect(getProviderOriginPattern('azure-foundry')).toBeNull();
    expect(getProviderOriginPattern('mock')).toBeNull();
  });

  it('rejects non-HTTP(S) schemes, credentials in URLs, and missing required base URLs', () => {
    expect(() => normalizeProviderBaseUrl('javascript:alert(1)')).toThrow();
    expect(() => normalizeProviderBaseUrl('file:///etc/passwd')).toThrow();
    expect(() => normalizeProviderBaseUrl('chrome://settings')).toThrow();
    expect(() =>
      normalizeProviderBaseUrl('https://user:pass@api.openai.com/v1'),
    ).toThrow();
    expect(() => normalizeProviderBaseUrl('http://2130706433/v1')).toThrow();
    expect(() =>
      normalizeProviderBaseUrl('https://api.openai.com/v1\u200b'),
    ).toThrow();

    expect(() => resolveProviderBaseUrl('azure-foundry')).toThrow();
    expect(() => resolveProviderBaseUrl('custom-openai')).toThrow();
    expect(resolveProviderBaseUrl('mock')).toBe('');
    expect(
      resolveProviderBaseUrl('custom-openai', 'https://llm.internal/v1/'),
    ).toBe('https://llm.internal/v1');

    expect(Object.keys(PROVIDER_REGISTRY)).toHaveLength(11);
  });
});
