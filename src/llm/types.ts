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
  /** Cap on aggregate decoded output bytes (text + reasoning + tool args) per turn; defaults to 4 MiB */
  maxOutputBytes?: number;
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

const SECRET_QUERY_PARAM_RE =
  /^(?:key|api[_-]?key|apikey|token|access[_-]?token|secret|auth|password|sig|subscription[_-]?key|x[_-]?api[_-]?key|x[_-]?goog[_-]?api[_-]?key)$/i;
const SECRET_QUERY_SUFFIX_RE =
  /(?:^|[_-])(?:key|token|secret|password|auth)(?:$|[_-])/i;

const BLOCKED_METADATA_HOSTS = new Set([
  'metadata.google.internal',
  'metadata.goog',
  '169.254.169.254',
  '169.254.170.2',
]);

const DEFAULT_MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_ERROR_BODY_BYTES = 16 * 1024;
export const DEFAULT_MAX_STREAM_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_RAW_SSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 400;

export const OLLAMA_403_REMEDIATION_HINT =
  'Local model server rejected the extension Origin (HTTP 403). For Ollama, restart with OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" or enable the extension localhost Origin-strip rule. For llama.cpp server, ensure localhost origin access is permitted.';

export function collectTargetSecrets(target: LlmProviderTarget): string[] {
  const secrets: string[] = [];
  if (target.apiKey && target.apiKey.length > 0) {
    secrets.push(target.apiKey);
  }
  if (target.headers) {
    for (const value of Object.values(target.headers)) {
      if (typeof value === 'string' && value.length > 0) {
        secrets.push(value);
      }
    }
  }
  return secrets;
}

export function redactSecrets(
  text: string,
  extraSecrets: readonly (string | undefined)[] = [],
): string {
  let sanitized = text;
  const nonEmptySecrets = extraSecrets
    .filter((s): s is string => typeof s === 'string' && s.length > 0)
    .sort((a, b) => b.length - a.length);

  for (const secret of nonEmptySecrets) {
    if (secret.length >= 3) {
      sanitized = sanitized.split(secret).join('[REDACTED]');
    } else if (sanitized.includes(secret)) {
      // A 1-2 character secret cannot be safely substring-replaced across prose,
      // so suppress the raw detail completely rather than risk echoing it.
      return '[redacted upstream detail]';
    }
  }

  sanitized = sanitized
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bsk-(?:ant-|proj-|svcacct-)?[A-Za-z0-9_-]{6,}/g, '[REDACTED]')
    .replace(/\bAIza[A-Za-z0-9_-]{10,}/g, '[REDACTED]')
    .replace(
      /([?&][^=&\s]*(?:key|token|secret|password|auth|sig)[^=&\s]*=)[^&\s]+/gi,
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

function isLanIpv4(a: number, b: number): boolean {
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  return false;
}

function isAlwaysBlockedIpv4(a: number, b: number): boolean {
  // 0.0.0.0/8 (unspecified), 169.254.0.0/16 (link-local & cloud metadata), >=224 (multicast/reserved)
  if (a === 0 || a >= 224) return true;
  if (a === 169 && b === 254) return true;
  return false;
}

function extractMappedIpv4(
  host: string,
): [number, number, number, number] | null {
  const mappedDotted = /^::ffff:(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/.exec(
    host,
  );
  if (mappedDotted?.[1]) {
    return parseIpv4Quad(mappedDotted[1]);
  }
  const mappedHex = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (mappedHex?.[1] && mappedHex[2]) {
    const hi = Number.parseInt(mappedHex[1], 16);
    const lo = Number.parseInt(mappedHex[2], 16);
    return [(hi >> 8) & 0xff, hi & 0xff, (lo >> 8) & 0xff, lo & 0xff];
  }
  return null;
}

function isAwsIpv6MetadataHost(host: string): boolean {
  // Matches fd00:ec2::254 and expanded forms like fd00:ec2:0:0:0:0:0:254
  if (host === 'fd00:ec2::254') return true;
  return /^fd00:0*ec2(?::0+){0,5}:0*254$/.test(host);
}

function isAlwaysBlockedHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (!host) return true;

  if (
    BLOCKED_METADATA_HOSTS.has(host) ||
    isAwsIpv6MetadataHost(host) ||
    host === '::' ||
    host === '::0' ||
    host === '0:0:0:0:0:0:0:0'
  ) {
    return true;
  }

  const ipv4 = parseIpv4Quad(host);
  if (ipv4) {
    if (ipv4[0] === 127 && host !== '127.0.0.1') return true;
    return isAlwaysBlockedIpv4(ipv4[0], ipv4[1]);
  }

  const mappedV4 = extractMappedIpv4(host);
  if (mappedV4) {
    if (mappedV4[0] === 127) return true;
    return isAlwaysBlockedIpv4(mappedV4[0], mappedV4[1]);
  }

  // IPv6 link-local fe80::/10
  if (/^fe[89ab][0-9a-f]:/.test(host)) {
    return true;
  }

  return false;
}

function isLocalOrLanHost(hostname: string): boolean {
  const host = hostname
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.+$/, '');
  if (isLoopbackHost(host)) return true;

  const ipv4 = parseIpv4Quad(host);
  if (ipv4) {
    return isLanIpv4(ipv4[0], ipv4[1]);
  }

  const mappedV4 = extractMappedIpv4(host);
  if (mappedV4) {
    return isLanIpv4(mappedV4[0], mappedV4[1]);
  }

  // IPv6 literal: never fall through to single-label hostname check; only loopback (above) or ULA (fc00::/7) is local
  if (host.includes(':')) {
    return /^f[cd][0-9a-f]{2}:/.test(host);
  }

  // Single-label hostnames (e.g. "ollama", "lmstudio") and local LAN suffixes
  if (!host.includes('.')) return true;
  if (
    host.endsWith('.local') ||
    host.endsWith('.lan') ||
    host.endsWith('.home') ||
    host.endsWith('.internal')
  ) {
    return true;
  }

  return false;
}

function decodeURIComponentSafe(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function urlContainsApiKey(parsed: URL, apiKey: string | undefined): boolean {
  if (!apiKey || apiKey.length === 0) return false;

  for (const val of parsed.searchParams.values()) {
    if (val === apiKey) return true;
    if (apiKey.length >= 4 && val.includes(apiKey)) return true;
  }

  const hashValue = parsed.hash.startsWith('#')
    ? parsed.hash.slice(1)
    : parsed.hash;
  if (hashValue === apiKey) return true;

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

  if (isAlwaysBlockedHost(parsed.hostname)) {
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
    if (
      SECRET_QUERY_PARAM_RE.test(param) ||
      SECRET_QUERY_SUFFIX_RE.test(param)
    ) {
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
  return isLocalOrLanHost(parsedUrl.hostname);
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
  const secrets = collectTargetSecrets(target);
  const redactedBody = redactSecrets(bodyText.trim(), secrets).slice(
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

export async function readBoundedResponseText(
  response: Response,
  maxBytes = DEFAULT_MAX_ERROR_BODY_BYTES,
): Promise<string> {
  if (!response.body) {
    return '';
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let truncated = false;

  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      const remaining = maxBytes - totalBytes;
      if (value.byteLength >= remaining) {
        chunks.push(value.subarray(0, remaining));
        totalBytes += remaining;
        truncated = value.byteLength > remaining;
        break;
      }
      chunks.push(value);
      totalBytes += value.byteLength;
    }
  } catch {
    return '';
  } finally {
    try {
      await reader.cancel();
    } catch {
      // Ignore cancel errors on closed error stream
    }
    reader.releaseLock();
  }

  if (totalBytes === 0) return '';
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder().decode(merged);
  return truncated ? `${decoded}…` : decoded;
}

export interface OutputBudget {
  consume(textChunk: string): void;
  readonly usedBytes: number;
}

export function createOutputBudget(
  maxBytes = DEFAULT_MAX_STREAM_OUTPUT_BYTES,
  provider?: string,
): OutputBudget {
  const encoder = new TextEncoder();
  let usedBytes = 0;
  return {
    get usedBytes() {
      return usedBytes;
    },
    consume(textChunk: string) {
      if (!textChunk) return;
      usedBytes += encoder.encode(textChunk).byteLength;
      if (usedBytes > maxBytes) {
        throw new LlmError(
          'STREAM_PARSE_ERROR',
          `Stream output exceeded maximum allowed size (${maxBytes} bytes)`,
          { retryable: false, provider },
        );
      }
    },
  };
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
  maxStreamBytes?: number;
}

export async function* openSseEventStream(
  options: SseRequestOptions,
): AsyncGenerator<EventSourceMessage, void, void> {
  const { target, signal } = options;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);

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

  const validatedUrl = validateProviderUrl(options.url, target.apiKey);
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
    const message = redactSecrets(getErrorMessage(err), secrets);
    throw new LlmError('NETWORK_ERROR', `Network request failed: ${message}`, {
      retryable: true,
      provider,
    });
  }

  if (!response.ok) {
    const errorBody = await readBoundedResponseText(response);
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

  const maxRawSseBytes = options.maxStreamBytes ?? MAX_STREAM_RAW_SSE_BYTES;
  const encoder = new TextEncoder();
  let rawSseBytes = 0;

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
      if (signal?.aborted) {
        throw new LlmError('ABORTED', 'Request aborted', {
          retryable: false,
          provider,
        });
      }
      if (done) break;
      if (value) {
        rawSseBytes += encoder.encode(value.data).byteLength;
        if (rawSseBytes > maxRawSseBytes) {
          throw new LlmError(
            'STREAM_PARSE_ERROR',
            `SSE stream exceeded maximum allowed size (${maxRawSseBytes} bytes)`,
            { retryable: false, provider },
          );
        }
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
      const message = redactSecrets(getErrorMessage(err), secrets);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Malformed SSE stream: ${message}`,
        { retryable: false, provider },
      );
    }
    const message = redactSecrets(getErrorMessage(err), secrets);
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
