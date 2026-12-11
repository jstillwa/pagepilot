import {
  type EventSourceMessage,
  EventSourceParserStream,
  ParseError,
} from 'eventsource-parser/stream';

export type LlmWireProtocol =
  | 'openai-chat'
  | 'openai-responses'
  | 'anthropic'
  | 'gemini'
  | 'mock';

export interface LlmProviderTarget {
  wire: LlmWireProtocol;
  baseUrl: string;
  model: string;
  apiKey?: string;
  /** Optional provider hint (e.g. 'ollama', 'llama.cpp', 'lmstudio', 'openrouter', 'azure') */
  providerId?: string;
  /** Optional extra HTTP headers (never logged or serialized into error messages) */
  headers?: Record<string, string>;
}

export type ImageMediaType =
  | 'image/png'
  | 'image/jpeg'
  | 'image/webp'
  | 'image/gif';

export interface LlmTextPart {
  type: 'text';
  text: string;
}

export interface LlmImagePart {
  type: 'image';
  mediaType: ImageMediaType;
  /** Base64-encoded image payload (data: prefix is stripped defensively if present) */
  data: string;
  detail?: 'low' | 'high' | 'auto';
}

export type LlmUserContentPart = LlmTextPart | LlmImagePart;

export interface LlmToolCall {
  id: string;
  name: string;
  argumentsJson: string;
}

export type LlmMessage =
  | {
      role: 'system';
      content: string;
    }
  | {
      role: 'user';
      content: string | LlmUserContentPart[];
    }
  | {
      role: 'assistant';
      content: string;
      reasoning?: string;
      toolCalls?: LlmToolCall[];
    }
  | {
      role: 'tool';
      toolCallId: string;
      toolName: string;
      content: string;
      isError?: boolean;
    };

export interface LlmToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
}

export interface MockToolCallScript {
  id?: string;
  name: string;
  arguments?: Record<string, unknown> | string;
  argumentsChunks?: string[];
}

export interface MockTurnScript {
  text?: string;
  textChunks?: string[];
  reasoning?: string;
  reasoningChunks?: string[];
  toolCalls?: MockToolCallScript[];
  finishReason?: LlmFinishReason;
  usage?: LlmUsage;
  chunkDelayMs?: number;
  error?: {
    code: LlmErrorCode;
    message: string;
    retryable?: boolean;
    status?: number;
    remediationHint?: string;
    retryAfterMs?: number;
  };
}

export interface MockScript {
  turns: MockTurnScript[];
}

export interface LlmRequest {
  target: LlmProviderTarget;
  messages: LlmMessage[];
  tools?: LlmToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  signal?: AbortSignal;
  mockScript?: MockScript;
}

export interface LlmUsage {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens?: number;
  cachedInputTokens?: number;
}

export type LlmFinishReason =
  | 'stop'
  | 'tool_calls'
  | 'length'
  | 'content_filter'
  | 'error'
  | 'unknown';

export interface LlmResponse {
  text: string;
  reasoning: string;
  toolCalls: LlmToolCall[];
  finishReason: LlmFinishReason;
  usage?: LlmUsage;
}

export type LlmStreamEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'reasoning_delta'; text: string }
  | { type: 'tool_call_start'; index: number; id: string; name: string }
  | {
      type: 'tool_call_delta';
      index: number;
      id: string;
      argumentsDelta: string;
    }
  | { type: 'tool_call_done'; index: number; toolCall: LlmToolCall }
  | { type: 'usage'; usage: LlmUsage }
  | {
      type: 'done';
      finishReason: LlmFinishReason;
      usage?: LlmUsage;
      response: LlmResponse;
    };

export type LlmErrorCode =
  | 'AUTH_ERROR'
  | 'FORBIDDEN'
  | 'NOT_FOUND'
  | 'BAD_REQUEST'
  | 'RATE_LIMITED'
  | 'SERVER_ERROR'
  | 'NETWORK_ERROR'
  | 'STREAM_PARSE_ERROR'
  | 'ABORTED'
  | 'INVALID_CONFIG'
  | 'PROVIDER_ERROR';

export interface LlmErrorOptions {
  retryable: boolean;
  status?: number;
  provider?: string;
  retryAfterMs?: number;
  remediationHint?: string;
}

export class LlmError extends Error {
  readonly code: LlmErrorCode;
  readonly retryable: boolean;
  readonly status?: number;
  readonly provider?: string;
  readonly retryAfterMs?: number;
  readonly remediationHint?: string;

  constructor(code: LlmErrorCode, message: string, options: LlmErrorOptions) {
    super(message);
    this.name = 'LlmError';
    this.code = code;
    this.retryable = options.retryable;
    this.status = options.status;
    this.provider = options.provider;
    this.retryAfterMs = options.retryAfterMs;
    this.remediationHint = options.remediationHint;
  }
}

export function getErrorMessage(err: unknown): string {
  if (err instanceof Error && typeof err.message === 'string') {
    return err.message.slice(0, 500);
  }
  if (typeof err === 'string') {
    return err.slice(0, 500);
  }
  return 'Unexpected error';
}

const SECRET_QUERY_PARAMS = new Set([
  'key',
  'api_key',
  'apikey',
  'token',
  'access_token',
  'secret',
]);

const DEFAULT_MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 400;

export const OLLAMA_403_REMEDIATION_HINT =
  'Local model server rejected the extension Origin (HTTP 403). For Ollama, restart with OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" or enable the extension localhost Origin-strip rule. For llama.cpp server, ensure localhost origin access is permitted.';

export function redactSecrets(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = text;
  for (const secret of extraSecrets) {
    if (secret && secret.length >= 4) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    }
  }
  sanitized = sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]{6,}/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{12,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{16,}/g, '[REDACTED]')
    .replace(
      /([?&](?:key|api_key|apikey|token|access_token|secret)=)[^&\s]+/gi,
      '$1[REDACTED]',
    );
  return sanitized;
}

export function stripDataUrlPrefix(data: string): string {
  const trimmed = data.trim();
  const match = /^data:[^;]+;base64,(.+)$/i.exec(trimmed);
  return match?.[1] ?? trimmed;
}

export function toDataUrl(part: LlmImagePart): string {
  return `data:${part.mediaType};base64,${stripDataUrlPrefix(part.data)}`;
}

export function safeParseJsonObject(raw: string): Record<string, unknown> {
  const trimmed = raw.trim();
  if (!trimmed) return {};
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
    return {};
  } catch {
    return {};
  }
}

export function isLoopbackHost(hostname: string): boolean {
  const normalized = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  return (
    normalized === 'localhost' ||
    normalized === '127.0.0.1' ||
    normalized === '::1'
  );
}

function isBlockedIpv4(a: number, b: number): boolean {
  if (a === 0 || a === 10 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function parseIpv4Quad(host: string): [number, number, number, number] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (!match) return null;
  const octets = [
    Number(match[1]),
    Number(match[2]),
    Number(match[3]),
    Number(match[4]),
  ];
  if (octets.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
    return null;
  }
  return octets as [number, number, number, number];
}

function isBlockedPrivateOrMetadataHost(hostname: string): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host) return true;

  if (host === '::' || host === '::0' || host === '0:0:0:0:0:0:0:0') {
    return true;
  }

  const ipv4 = parseIpv4Quad(host);
  if (ipv4) {
    // Loopback 127.0.0.1 is handled explicitly via isLoopbackHost; other 127.x.x.x are blocked
    if (ipv4[0] === 127 && host !== '127.0.0.1') return true;
    return isBlockedIpv4(ipv4[0], ipv4[1]);
  }

  // IPv4-mapped IPv6 normalized by WHATWG URL as ::ffff:xxxx:xxxx or ::ffff:a.b.c.d
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(
    host,
  );
  if (mappedDotted?.[1]) {
    const mappedV4 = parseIpv4Quad(mappedDotted[1]);
    if (mappedV4) {
      if (mappedV4[0] === 127) return true;
      return isBlockedIpv4(mappedV4[0], mappedV4[1]);
    }
  }

  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    const a = (hi >> 8) & 0xff;
    const b = hi & 0xff;
    if (a === 127 && !(a === 127 && b === 0 && lo === 1)) return true;
    if (a === 127) return true;
    return isBlockedIpv4(a, b);
  }

  // IPv6 unique-local fc00::/7 and link-local fe80::/10
  if (/^f[cd][0-9a-f]{2}:/.test(host) || /^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }

  return false;
}

export function validateProviderUrl(rawUrl: string): URL {
  if (typeof rawUrl !== 'string' || rawUrl.trim().length === 0) {
    throw new LlmError('INVALID_CONFIG', 'Provider baseUrl is required', {
      retryable: false,
    });
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider baseUrl is not a valid URL',
      {
        retryable: false,
      },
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

  if (parsed.protocol === 'http:' && !isLoopbackHost(parsed.hostname)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Plaintext http:// is permitted only for loopback local model servers (localhost, 127.0.0.1, ::1)',
      { retryable: false },
    );
  }

  if (isBlockedPrivateOrMetadataHost(parsed.hostname)) {
    throw new LlmError(
      'INVALID_CONFIG',
      'Provider host is a blocked private, link-local, or unspecified address',
      { retryable: false },
    );
  }

  for (const param of parsed.searchParams.keys()) {
    if (SECRET_QUERY_PARAMS.has(param.toLowerCase())) {
      throw new LlmError(
        'INVALID_CONFIG',
        `Provider URL must not include sensitive query parameter "${param}"`,
        { retryable: false },
      );
    }
  }

  return parsed;
}

export function validateHeaders(
  headers: Record<string, string> | undefined,
): Record<string, string> {
  if (!headers) return {};
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (/[\r\n]/.test(key) || /[\r\n]/.test(value)) {
      throw new LlmError(
        'INVALID_CONFIG',
        'Invalid newline character in request header',
        { retryable: false },
      );
    }
    out[key] = value;
  }
  return out;
}

function isLocalModelTarget(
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
  return isLoopbackHost(parsedUrl.hostname);
}

export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const seconds = Number(trimmed);
  if (Number.isFinite(seconds) && seconds >= 0) {
    return Math.round(seconds * 1000);
  }
  const timestamp = Date.parse(trimmed);
  if (!Number.isNaN(timestamp)) {
    return Math.max(0, timestamp - Date.now());
  }
  return undefined;
}

export function createHttpLlmError(
  status: number,
  bodyText: string,
  headers: Headers,
  target: LlmProviderTarget,
  parsedUrl: URL,
): LlmError {
  const provider = target.providerId ?? target.wire;
  const redactedBody = redactSecrets(bodyText.trim(), [target.apiKey]).slice(
    0,
    MAX_ERROR_BODY_CHARS,
  );
  const detail = redactedBody ? `: ${redactedBody}` : '';

  if (status === 401) {
    return new LlmError(
      'AUTH_ERROR',
      `Authentication failed (HTTP 401)${detail}`,
      { retryable: false, status, provider },
    );
  }

  if (status === 403) {
    const localHint = isLocalModelTarget(target, parsedUrl)
      ? OLLAMA_403_REMEDIATION_HINT
      : undefined;
    return new LlmError('FORBIDDEN', `Access denied (HTTP 403)${detail}`, {
      retryable: false,
      status,
      provider,
      remediationHint: localHint,
    });
  }

  if (status === 404) {
    return new LlmError(
      'NOT_FOUND',
      `Endpoint or model not found (HTTP 404)${detail}`,
      { retryable: false, status, provider },
    );
  }

  if (status === 429) {
    const retryAfterMs = parseRetryAfterMs(headers.get('retry-after'));
    return new LlmError('RATE_LIMITED', `Rate limited (HTTP 429)${detail}`, {
      retryable: true,
      status,
      provider,
      retryAfterMs,
    });
  }

  if (status === 408 || status === 409 || (status >= 500 && status <= 599)) {
    return new LlmError(
      'SERVER_ERROR',
      `Upstream server error (HTTP ${status})${detail}`,
      { retryable: true, status, provider },
    );
  }

  return new LlmError(
    'BAD_REQUEST',
    `Request rejected (HTTP ${status})${detail}`,
    { retryable: false, status, provider },
  );
}

export function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof LlmError && err.code === 'ABORTED') return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  if (err instanceof Error && err.name === 'AbortError') return true;
  return false;
}

export interface SseRequestOptions {
  url: string;
  headers: Record<string, string>;
  body: unknown;
  target: LlmProviderTarget;
  signal?: AbortSignal;
  maxBufferSize?: number;
}

export async function* openSseEventStream(
  options: SseRequestOptions,
): AsyncGenerator<EventSourceMessage, void, void> {
  const { target, signal } = options;
  const provider = target.providerId ?? target.wire;

  if (!target.model || target.model.trim().length === 0) {
    throw new LlmError('INVALID_CONFIG', 'Provider model is required', {
      retryable: false,
      provider,
    });
  }

  if (signal?.aborted) {
    throw new LlmError('ABORTED', 'Request aborted', {
      retryable: false,
      provider,
    });
  }

  const validatedUrl = validateProviderUrl(options.url);
  const safeHeaders = validateHeaders(options.headers);

  let response: Response;
  try {
    response = await fetch(validatedUrl.href, {
      method: 'POST',
      headers: safeHeaders,
      body: JSON.stringify(options.body),
      signal,
      redirect: 'error',
    });
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw new LlmError('ABORTED', 'Request aborted', {
        retryable: false,
        provider,
      });
    }
    const message = redactSecrets(getErrorMessage(err), [target.apiKey]);
    throw new LlmError('NETWORK_ERROR', `Network request failed: ${message}`, {
      retryable: true,
      provider,
    });
  }

  if (!response.ok) {
    let errorBody = '';
    try {
      errorBody = await response.text();
    } catch {
      errorBody = '';
    }
    throw createHttpLlmError(
      response.status,
      errorBody,
      response.headers,
      target,
      validatedUrl,
    );
  }

  if (!response.body) {
    throw new LlmError(
      'STREAM_PARSE_ERROR',
      'Provider response did not contain a readable stream body',
      { retryable: false, provider },
    );
  }

  const eventStream = response.body
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(
      new EventSourceParserStream({
        onError: 'terminate',
        maxBufferSize: options.maxBufferSize ?? DEFAULT_MAX_SSE_BUFFER_BYTES,
      }),
    );

  const reader = eventStream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      if (signal?.aborted) {
        throw new LlmError('ABORTED', 'Request aborted', {
          retryable: false,
          provider,
        });
      }
      const { value, done } = await reader.read();
      if (done) break;
      if (value) {
        yield value;
      }
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw new LlmError('ABORTED', 'Request aborted', {
        retryable: false,
        provider,
      });
    }
    if (err instanceof LlmError) {
      throw err;
    }
    if (err instanceof ParseError) {
      const message = redactSecrets(getErrorMessage(err), [target.apiKey]);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Malformed SSE stream: ${message}`,
        { retryable: false, provider },
      );
    }
    const message = redactSecrets(getErrorMessage(err), [target.apiKey]);
    throw new LlmError('NETWORK_ERROR', `Stream read failed: ${message}`, {
      retryable: true,
      provider,
    });
  } finally {
    signal?.removeEventListener('abort', onAbort);
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on already-closed streams
    }
    reader.releaseLock();
  }
}
