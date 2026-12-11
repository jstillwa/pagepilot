import {
  canonicalizeHttpUrl,
  isAlwaysBlockedHost,
  isLocalOrLanHost,
} from '../net/url-kernel';
import { isSensitiveQueryParam } from '../safety/secret-patterns';
import { LlmError, type LlmProviderTarget } from './types';

const SECRET_QUERY_SUFFIX_RE =
  /(?:^|[_-])(?:key|token|secret|password|auth)(?:$|[_-])/i;

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function urlContainsApiKey(parsed: URL, apiKey: string | undefined): boolean {
  if (!apiKey || apiKey.length === 0) return false;

  const lowerKey = apiKey.toLowerCase();
  const lowerHost = parsed.hostname.toLowerCase();
  const hostLabels = lowerHost.split('.').filter(Boolean);
  if (
    hostLabels.includes(lowerKey) ||
    (apiKey.length >= 4 && lowerHost.includes(lowerKey))
  ) {
    return true;
  }

  for (const val of parsed.searchParams.values()) {
    if (val === apiKey) return true;
    if (apiKey.length >= 4 && val.includes(apiKey)) return true;
  }

  const hashValue = parsed.hash.startsWith('#')
    ? parsed.hash.slice(1)
    : parsed.hash;
  if (hashValue === apiKey || decodeURIComponentSafe(hashValue) === apiKey) {
    return true;
  }

  const segments = parsed.pathname.split('/').filter(Boolean);
  for (const seg of segments) {
    if (seg === apiKey || decodeURIComponentSafe(seg) === apiKey) return true;
  }

  if (apiKey.length >= 4) {
    const encodedKey = encodeURIComponent(apiKey);
    const haystack = `${parsed.pathname}${parsed.search}${parsed.hash}`;
    const decodedHaystack = decodeURIComponentSafe(haystack);
    if (
      haystack.includes(apiKey) ||
      haystack.includes(encodedKey) ||
      decodedHaystack.includes(apiKey)
    ) {
      return true;
    }
  }

  return false;
}

export function validateProviderUrl(rawUrl: string, apiKey?: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LlmError('INVALID_CONFIG', 'Provider baseUrl is required', {
      retryable: false,
    });
  }

  const trimmed = rawUrl.trim();
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider baseUrl is not a valid URL',
      { retryable: false },
    );
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    throw new LlmError(
      'INVALID_CONFIG',
      `Unsupported URL protocol: ${parsed.protocol}`,
      { retryable: false },
    );
  }

  if (parsed.username !== '' || parsed.password !== '') {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider URL must not contain embedded credentials',
      { retryable: false },
    );
  }

  // Check raw parsed.hostname BEFORE canonicalizeHttpUrl normalizes [::ffff:127.0.0.1] -> 127.0.0.1.
  if (isAlwaysBlockedHost(parsed.hostname)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider host is a blocked link-local, metadata, or unspecified address',
      { retryable: false },
    );
  }

  const canonical = canonicalizeHttpUrl(trimmed);
  if (!canonical.ok) {
    throw new LlmError('INVALID_CONFIG', canonical.detail, {
      retryable: false,
    });
  }
  if (isAlwaysBlockedHost(canonical.hostname)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider host is a blocked link-local, metadata, or unspecified address',
      { retryable: false },
    );
  }

  if (parsed.protocol === 'http:' && !isLocalOrLanHost(parsed.hostname)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Plaintext http:// is permitted only for loopback or local network model servers; use https:// for remote endpoints',
      { retryable: false },
    );
  }

  for (const param of parsed.searchParams.keys()) {
    if (isSensitiveQueryParam(param) || SECRET_QUERY_SUFFIX_RE.test(param)) {
      throw new LlmError(
        'INVALID_CONFIG',
        `Provider URL must not include sensitive query parameter "${param}"`,
        { retryable: false },
      );
    }
  }

  if (urlContainsApiKey(parsed, apiKey)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider URL must not embed the API key in path, query, or hash',
      { retryable: false },
    );
  }

  return parsed;
}

export function isLocalModelTarget(
  target: LlmProviderTarget,
  parsedUrl: URL,
): boolean {
  const pid = target.providerId?.toLowerCase();
  if (
    pid === 'ollama' ||
    pid === 'llamacpp' ||
    pid === 'llama.cpp' ||
    pid === 'lmstudio'
  ) {
    return true;
  }
  return isLocalOrLanHost(parsedUrl.hostname);
}
