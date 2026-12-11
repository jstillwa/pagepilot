import type { EventSourceMessage } from 'eventsource-parser/stream';
import { stripDataUrlPrefix } from '../shared/base64';
import { getErrorMessage } from '../shared/errors';
import { isPlainObject } from '../shared/guards';
import { collectTargetSecrets, redactSecrets } from './redaction';
import {
  createOutputBudget,
  type OutputBudget,
  openSseEventStream,
} from './sse-transport';
import {
  LlmError,
  type LlmFinishReason,
  type LlmImagePart,
  type LlmMessage,
  type LlmProviderTarget,
  type LlmRequest,
  type LlmResponse,
  type LlmStreamEvent,
  type LlmToolCall,
  type LlmUsage,
} from './types';
import { validateProviderUrl } from './url-policy';

export function toDataUrl(part: LlmImagePart): string {
  return `data:${part.mediaType};base64,${stripDataUrlPrefix(part.data)}`;
}

export function hasHeader(
  headers: Record<string, string>,
  ...names: string[]
): boolean {
  const wanted = new Set(names.map((name) => name.toLowerCase()));
  return Object.keys(headers).some((key) => wanted.has(key.toLowerCase()));
}

export function extractSystemPrompt(
  messages: readonly LlmMessage[],
): string | undefined {
  const systemParts: string[] = [];
  for (const msg of messages) {
    if (msg.role === 'system' && msg.content.trim().length > 0) {
      systemParts.push(msg.content);
    }
  }
  return systemParts.length > 0 ? systemParts.join('\n\n') : undefined;
}

export function throwProviderError(
  rawMessage: string,
  retryable: boolean,
  provider: string,
  secrets: readonly string[],
): never {
  throw new LlmError('PROVIDER_ERROR', redactSecrets(rawMessage, secrets), {
    retryable,
    provider,
  });
}

function parseSseJsonObject<T extends object>(
  rawData: string,
  wireLabel: string,
  provider: string,
  secrets: readonly string[],
): T {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawData);
  } catch (err) {
    const msg = redactSecrets(getErrorMessage(err), secrets);
    throw new LlmError(
      'STREAM_PARSE_ERROR',
      `Invalid ${wireLabel} SSE JSON event: ${msg}`,
      { retryable: false, provider },
    );
  }
  if (!isPlainObject(parsed)) {
    throw new LlmError(
      'STREAM_PARSE_ERROR',
      `Invalid ${wireLabel} SSE JSON event: expected JSON object`,
      { retryable: false, provider },
    );
  }
  return parsed as T;
}

export interface TurnAccumulator {
  readonly reasoning: string;
  consumeToolArgs(chunk: string): void;
  pushText(chunk: string | null | undefined): LlmStreamEvent | undefined;
  pushReasoning(chunk: string | null | undefined): LlmStreamEvent | undefined;
  recordToolCallDone(
    index: number,
    id: string,
    name: string,
    rawArgs: string,
  ): LlmStreamEvent;
  emitCompleteToolCall(
    id: string,
    name: string,
    rawArgs: string,
  ): LlmStreamEvent[];
  setUsage(usage: LlmUsage): LlmStreamEvent;
  setFinishReason(reason: LlmFinishReason): void;
  finalize(): {
    event: LlmStreamEvent & { type: 'done' };
    response: LlmResponse;
  };
}

export function createTurnAccumulator(
  maxOutputBytes: number | undefined,
  provider: string,
): TurnAccumulator {
  const budget: OutputBudget = createOutputBudget(maxOutputBytes, provider);
  const toolCallSlots = new Map<number, LlmToolCall>();
  let nextToolIndex = 0;
  let text = '';
  let reasoning = '';
  let usage: LlmUsage | undefined;
  let finishReason: LlmFinishReason = 'unknown';

  return {
    get reasoning() {
      return reasoning;
    },
    consumeToolArgs(chunk: string) {
      budget.consume(chunk);
    },
    pushText(chunk: string | null | undefined) {
      if (typeof chunk !== 'string' || chunk.length === 0) return undefined;
      budget.consume(chunk);
      text += chunk;
      return { type: 'text_delta', text: chunk };
    },
    pushReasoning(chunk: string | null | undefined) {
      if (typeof chunk !== 'string' || chunk.length === 0) return undefined;
      budget.consume(chunk);
      reasoning += chunk;
      return { type: 'reasoning_delta', text: chunk };
    },
    recordToolCallDone(
      index: number,
      id: string,
      name: string,
      rawArgs: string,
    ) {
      if (index >= nextToolIndex) {
        nextToolIndex = index + 1;
      }
      const toolCall: LlmToolCall = {
        id,
        name,
        argumentsJson: rawArgs.trim() === '' ? '{}' : rawArgs,
      };
      toolCallSlots.set(index, toolCall);
      return { type: 'tool_call_done', index, toolCall };
    },
    emitCompleteToolCall(id: string, name: string, rawArgs: string) {
      const idx = nextToolIndex++;
      if (rawArgs.length > 0) {
        budget.consume(rawArgs);
      }
      const normalizedArgs = rawArgs.trim() === '' ? '{}' : rawArgs;
      const toolCall: LlmToolCall = { id, name, argumentsJson: normalizedArgs };
      toolCallSlots.set(idx, toolCall);
      return [
        { type: 'tool_call_start', index: idx, id, name },
        { type: 'tool_call_delta', index: idx, id, argumentsDelta: rawArgs },
        { type: 'tool_call_done', index: idx, toolCall },
      ];
    },
    setUsage(nextUsage: LlmUsage) {
      usage = nextUsage;
      return { type: 'usage', usage: nextUsage };
    },
    setFinishReason(reason: LlmFinishReason) {
      finishReason = reason;
    },
    finalize() {
      const toolCalls = [...toolCallSlots.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, tc]) => tc);
      const resolvedFinishReason: LlmFinishReason =
        finishReason === 'unknown'
          ? toolCalls.length > 0
            ? 'tool_calls'
            : 'stop'
          : finishReason;
      const response: LlmResponse = {
        text,
        reasoning,
        toolCalls,
        finishReason: resolvedFinishReason,
        ...(usage ? { usage } : {}),
      };
      return {
        event: {
          type: 'done',
          finishReason: resolvedFinishReason,
          ...(usage ? { usage } : {}),
          response,
        },
        response,
      };
    },
  };
}

export interface SseTurnContext {
  readonly provider: string;
  readonly secrets: readonly string[];
}

export interface SseAdapterConfig<TPayload extends object, TState> {
  request: LlmRequest;
  wireLabel: string;
  configureUrl: (url: URL, target: LlmProviderTarget) => void;
  headers: Record<string, string>;
  body: unknown;
  stopOnDoneToken?: boolean;
  createState: () => TState;
  onEvent: (
    payload: TPayload,
    sseEvent: EventSourceMessage,
    state: TState,
    acc: TurnAccumulator,
    ctx: SseTurnContext,
  ) => Generator<LlmStreamEvent, boolean | undefined, void>;
  onFinish?: (
    state: TState,
    acc: TurnAccumulator,
  ) => Generator<LlmStreamEvent, void, void> | undefined;
}

export async function* runSseTurn<TPayload extends object, TState>(
  config: SseAdapterConfig<TPayload, TState>,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { request, wireLabel, configureUrl, headers, body, createState } =
    config;
  const { target, signal } = request;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);
  const acc = createTurnAccumulator(request.maxOutputBytes, provider);
  const validatedUrl = validateProviderUrl(target.baseUrl, target.apiKey);
  configureUrl(validatedUrl, target);

  const state = createState();
  const stopOnDoneToken = config.stopOnDoneToken ?? true;

  for await (const sseEvent of openSseEventStream({
    url: validatedUrl,
    headers,
    body,
    target,
    signal,
  })) {
    const rawData = sseEvent.data.trim();
    if (!rawData) continue;
    if (stopOnDoneToken && rawData === '[DONE]') break;

    const payload = parseSseJsonObject<TPayload>(
      rawData,
      wireLabel,
      provider,
      secrets,
    );
    const shouldStop = yield* config.onEvent(payload, sseEvent, state, acc, {
      provider,
      secrets,
    });
    if (shouldStop) break;
  }

  const finishIter = config.onFinish?.(state, acc);
  if (finishIter) {
    yield* finishIter;
  }

  const { event, response } = acc.finalize();
  yield event;
  return response;
}
