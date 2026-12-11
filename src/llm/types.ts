import { CodedError } from '../shared/errors';
import { isPlainObject } from '../shared/guards';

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

export class LlmError extends CodedError<LlmErrorCode> {
  readonly retryable: boolean;
  readonly status?: number;
  readonly provider?: string;
  readonly retryAfterMs?: number;
  readonly remediationHint?: string;

  constructor(code: LlmErrorCode, message: string, options: LlmErrorOptions) {
    super(code, message);
    this.retryable = options.retryable;
    this.status = options.status;
    this.provider = options.provider;
    this.retryAfterMs = options.retryAfterMs;
    this.remediationHint = options.remediationHint;
  }
}

export const OLLAMA_403_REMEDIATION_HINT =
  'Local model server rejected the extension Origin (HTTP 403). For Ollama, restart with OLLAMA_ORIGINS="chrome-extension://*,moz-extension://*" or enable the extension localhost Origin-strip rule. For llama.cpp server, ensure localhost origin access is permitted.';

const VALID_FINISH_REASONS: ReadonlySet<string> = new Set<LlmFinishReason>([
  'stop',
  'tool_calls',
  'length',
  'content_filter',
  'error',
  'unknown',
]);

const VALID_ERROR_CODES: ReadonlySet<string> = new Set<LlmErrorCode>([
  'AUTH_ERROR',
  'FORBIDDEN',
  'NOT_FOUND',
  'BAD_REQUEST',
  'RATE_LIMITED',
  'SERVER_ERROR',
  'NETWORK_ERROR',
  'STREAM_PARSE_ERROR',
  'ABORTED',
  'INVALID_CONFIG',
  'PROVIDER_ERROR',
]);

function isStringArray(value: unknown): value is string[] {
  return (
    Array.isArray(value) && value.every((item) => typeof item === 'string')
  );
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isValidMockUsage(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  return (
    isNonNegativeFinite(value.inputTokens) &&
    isNonNegativeFinite(value.outputTokens) &&
    isNonNegativeFinite(value.totalTokens) &&
    (value.reasoningTokens === undefined ||
      isNonNegativeFinite(value.reasoningTokens)) &&
    (value.cachedInputTokens === undefined ||
      isNonNegativeFinite(value.cachedInputTokens))
  );
}

function isValidMockToolCall(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.name !== 'string' || value.name.trim().length === 0) {
    return false;
  }
  if (value.id !== undefined && typeof value.id !== 'string') return false;
  if (
    value.arguments !== undefined &&
    typeof value.arguments !== 'string' &&
    !isPlainObject(value.arguments)
  ) {
    return false;
  }
  return (
    value.argumentsChunks === undefined || isStringArray(value.argumentsChunks)
  );
}

function isValidMockError(value: unknown): boolean {
  if (!isPlainObject(value)) return false;
  if (typeof value.code !== 'string' || !VALID_ERROR_CODES.has(value.code)) {
    return false;
  }
  if (typeof value.message !== 'string') return false;
  if (value.retryable !== undefined && typeof value.retryable !== 'boolean') {
    return false;
  }
  if (
    value.status !== undefined &&
    (typeof value.status !== 'number' || !Number.isFinite(value.status))
  ) {
    return false;
  }
  if (
    value.remediationHint !== undefined &&
    typeof value.remediationHint !== 'string'
  ) {
    return false;
  }
  return (
    value.retryAfterMs === undefined || isNonNegativeFinite(value.retryAfterMs)
  );
}

function isValidMockTurn(turn: unknown): boolean {
  if (!isPlainObject(turn)) return false;
  if (turn.text !== undefined && typeof turn.text !== 'string') return false;
  if (turn.textChunks !== undefined && !isStringArray(turn.textChunks)) {
    return false;
  }
  if (turn.reasoning !== undefined && typeof turn.reasoning !== 'string') {
    return false;
  }
  if (
    turn.reasoningChunks !== undefined &&
    !isStringArray(turn.reasoningChunks)
  ) {
    return false;
  }
  if (
    turn.toolCalls !== undefined &&
    (!Array.isArray(turn.toolCalls) ||
      !turn.toolCalls.every(isValidMockToolCall))
  ) {
    return false;
  }
  if (
    turn.finishReason !== undefined &&
    (typeof turn.finishReason !== 'string' ||
      !VALID_FINISH_REASONS.has(turn.finishReason))
  ) {
    return false;
  }
  if (turn.usage !== undefined && !isValidMockUsage(turn.usage)) return false;
  if (
    turn.chunkDelayMs !== undefined &&
    !isNonNegativeFinite(turn.chunkDelayMs)
  ) {
    return false;
  }
  return turn.error === undefined || isValidMockError(turn.error);
}

export function isValidMockScript(value: unknown): value is MockScript {
  return (
    isPlainObject(value) &&
    Array.isArray(value.turns) &&
    value.turns.length > 0 &&
    value.turns.every(isValidMockTurn)
  );
}

// Temporary re-exports for callers outside W1-C's write set (migrated in W2-B / W3-A).
export { stripDataUrlPrefix } from '../shared/base64';
export { validateProviderUrl } from './url-policy';
