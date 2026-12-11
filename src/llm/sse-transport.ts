import {
  type EventSourceMessage,
  EventSourceParserStream,
  ParseError,
} from 'eventsource-parser/stream';
import { getErrorMessage } from '../shared/errors';
import { collectTargetSecrets, redactSecrets } from './redaction';
import {
  LlmError,
  type LlmProviderTarget,
  OLLAMA_403_REMEDIATION_HINT,
} from './types';
import { isLocalModelTarget, validateProviderUrl } from './url-policy';

const DEFAULT_MAX_SSE_BUFFER_BYTES = 1024 * 1024;
const DEFAULT_MAX_ERROR_BODY_BYTES = 16 * 1024;
const DEFAULT_MAX_STREAM_OUTPUT_BYTES = 4 * 1024 * 1024;
const MAX_STREAM_RAW_SSE_BYTES = 16 * 1024 * 1024;
const MAX_ERROR_BODY_CHARS = 400;

export function createAbortedError(provider?: string): LlmError {
  return new LlmError('ABORTED', 'Request aborted', {
    retryable: false,
    provider,
  });
}

export function throwIfAborted(
  signal: AbortSignal | undefined,
  provider?: string,
): void {
  if (signal?.aborted) {
    throw createAbortedError(provider);
  }
}

export interface OutputBudget {
  consume(textChunk: string): void;
}

export function createOutputBudget(
  maxBytes = DEFAULT_MAX_STREAM_OUTPUT_BYTES,
  provider?: string,
): OutputBudget {
  const encoder = new TextEncoder();
  let usedBytes = 0;
  return {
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

function validateHeaders(
  headers: Record<string, string>,
): Record<string, string> {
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

function parseRetryAfterMs(value: string | null): number | undefined {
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

function createHttpLlmError(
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
    return new LlmError('FORBIDDEN', `Access denied (HTTP 403)${detail}`, {
      retryable: false,
      status,
      provider,
      remediationHint: isLocalModelTarget(target, parsedUrl)
        ? OLLAMA_403_REMEDIATION_HINT
        : undefined,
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
    return new LlmError('RATE_LIMITED', `Rate limited (HTTP 429)${detail}`, {
      retryable: true,
      status,
      provider,
      retryAfterMs: parseRetryAfterMs(headers.get('retry-after')),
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

async function readBoundedResponseText(
  response: Response,
  maxBytes = DEFAULT_MAX_ERROR_BODY_BYTES,
): Promise<string> {
  if (!response.body) return '';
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
  const merged = new Uint8Array(new ArrayBuffer(totalBytes));
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  const decoded = new TextDecoder().decode(merged);
  return truncated ? `${decoded}…` : decoded;
}

function isAbortError(err: unknown, signal?: AbortSignal): boolean {
  if (signal?.aborted) return true;
  if (err instanceof LlmError && err.code === 'ABORTED') return true;
  if (err instanceof DOMException && err.name === 'AbortError') return true;
  return err instanceof Error && err.name === 'AbortError';
}

function createByteCapTransform(
  maxBytes: number,
  provider: string,
): TransformStream<Uint8Array<ArrayBuffer>, BufferSource> {
  let totalBytes = 0;
  return new TransformStream<Uint8Array<ArrayBuffer>, BufferSource>({
    transform(chunk, controller) {
      totalBytes += chunk.byteLength;
      if (totalBytes > maxBytes) {
        controller.error(
          new LlmError(
            'STREAM_PARSE_ERROR',
            `SSE stream exceeded maximum allowed size (${maxBytes} bytes)`,
            { retryable: false, provider },
          ),
        );
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

export interface SseRequestOptions {
  url: URL | string;
  headers: Record<string, string>;
  body: unknown;
  target: LlmProviderTarget;
  signal?: AbortSignal;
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

  throwIfAborted(signal, provider);

  const validatedUrl =
    options.url instanceof URL
      ? options.url
      : validateProviderUrl(options.url, target.apiKey);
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
      throw createAbortedError(provider);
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

  // Cap raw wire bytes before decoding/parsing so SSE comment floods fail fast.
  const eventStream = response.body
    .pipeThrough(createByteCapTransform(MAX_STREAM_RAW_SSE_BYTES, provider))
    .pipeThrough(new TextDecoderStream())
    .pipeThrough(
      new EventSourceParserStream({
        onError: 'terminate',
        maxBufferSize: DEFAULT_MAX_SSE_BUFFER_BYTES,
      }),
    );

  const reader = eventStream.getReader();
  const onAbort = () => {
    void reader.cancel().catch(() => {});
  };
  signal?.addEventListener('abort', onAbort, { once: true });

  try {
    while (true) {
      throwIfAborted(signal, provider);
      const { value, done } = await reader.read();
      throwIfAborted(signal, provider);
      if (done) break;
      if (value) yield value;
    }
  } catch (err) {
    if (isAbortError(err, signal)) {
      throw createAbortedError(provider);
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
