import {
  extractSystemPrompt,
  hasHeader,
  runSseTurn,
  type TurnAccumulator,
  throwProviderError,
  toDataUrl,
} from '../sse-adapter';
import type {
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmStreamEvent,
} from '../types';

interface ResponsesEventPayload {
  type?: string;
  output_index?: number;
  item_id?: string;
  delta?: string;
  arguments?: string;
  item?: {
    id?: string;
    type?: string;
    call_id?: string;
    name?: string;
    arguments?: string;
    summary?: Array<{ type?: string; text?: string }>;
  };
  response?: {
    status?: string;
    incomplete_details?: { reason?: string };
    error?: { message?: string; code?: string; type?: string };
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      total_tokens?: number;
      input_tokens_details?: { cached_tokens?: number };
      output_tokens_details?: { reasoning_tokens?: number };
    };
  };
  error?: { message?: string; code?: string; type?: string };
  message?: string;
}

interface TrackedToolCall {
  index: number;
  id: string;
  name: string;
  args: string;
  done: boolean;
}

interface ResponsesState {
  entries: TrackedToolCall[];
  byItemId: Map<string, TrackedToolCall>;
  byOutputIndex: Map<number, TrackedToolCall>;
}

function findEntry(
  state: ResponsesState,
  itemId?: string,
  outputIndex?: number,
): TrackedToolCall | undefined {
  return (
    (itemId ? state.byItemId.get(itemId) : undefined) ??
    (outputIndex !== undefined
      ? state.byOutputIndex.get(outputIndex)
      : undefined)
  );
}

function* startToolCall(
  state: ResponsesState,
  outputIndex: number,
  itemId: string | undefined,
  id: string,
  name: string,
): Generator<LlmStreamEvent, TrackedToolCall, void> {
  const entry: TrackedToolCall = {
    index: state.entries.length,
    id,
    name,
    args: '',
    done: false,
  };
  state.entries.push(entry);
  if (itemId) state.byItemId.set(itemId, entry);
  state.byOutputIndex.set(outputIndex, entry);
  yield { type: 'tool_call_start', index: entry.index, id, name };
  return entry;
}

function* pushToolArgs(
  entry: TrackedToolCall,
  chunk: unknown,
  acc: TurnAccumulator,
  onlyIfEmpty = false,
): Generator<LlmStreamEvent, void, void> {
  if (typeof chunk !== 'string' || chunk.length === 0) return;
  if (onlyIfEmpty && entry.args.length > 0) return;
  acc.consumeToolArgs(chunk);
  entry.args += chunk;
  yield {
    type: 'tool_call_delta',
    index: entry.index,
    id: entry.id,
    argumentsDelta: chunk,
  };
}

function mapResponsesInput(
  messages: LlmMessage[],
): Array<Record<string, unknown>> {
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        break;
      case 'user':
        input.push({
          role: 'user',
          content:
            typeof msg.content === 'string'
              ? msg.content
              : msg.content.map((part) =>
                  part.type === 'text'
                    ? { type: 'input_text', text: part.text }
                    : {
                        type: 'input_image',
                        image_url: toDataUrl(part),
                        ...(part.detail ? { detail: part.detail } : {}),
                      },
                ),
        });
        break;
      case 'assistant':
        if (msg.content.length > 0) {
          input.push({
            role: 'assistant',
            content: [{ type: 'output_text', text: msg.content }],
          });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            input.push({
              type: 'function_call',
              call_id: tc.id,
              name: tc.name,
              arguments: tc.argumentsJson,
            });
          }
        }
        break;
      case 'tool':
        input.push({
          type: 'function_call_output',
          call_id: msg.toolCallId,
          output: msg.content,
        });
        break;
    }
  }

  return input;
}

export function streamOpenAiResponses(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens } = request;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...target.headers,
  };
  if (target.apiKey && !hasHeader(headers, 'authorization', 'api-key')) {
    headers.Authorization = `Bearer ${target.apiKey}`;
  }

  const instructions = extractSystemPrompt(messages);
  const body: Record<string, unknown> = {
    model: target.model,
    input: mapResponsesInput(messages),
    stream: true,
  };
  if (instructions) body.instructions = instructions;
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (maxTokens !== undefined) body.max_output_tokens = maxTokens;

  return runSseTurn<ResponsesEventPayload, ResponsesState>({
    request,
    wireLabel: 'OpenAI Responses',
    configureUrl(url) {
      const normalizedPath = url.pathname.replace(/\/+$/, '');
      if (!normalizedPath.endsWith('/responses')) {
        url.pathname = `${normalizedPath}/responses`;
      }
    },
    headers,
    body,
    createState: () => ({
      entries: [],
      byItemId: new Map(),
      byOutputIndex: new Map(),
    }),
    *onEvent(payload, sseEvent, state, acc, ctx) {
      const eventType = payload.type ?? sseEvent.event ?? '';

      if (eventType === 'error' || eventType === 'response.failed') {
        const rawErrMsg =
          payload.error?.message ??
          payload.response?.error?.message ??
          payload.message ??
          'Responses API stream error';
        const errType = payload.error?.type ?? payload.response?.error?.type;
        const retryable =
          errType === 'server_error' || errType === 'rate_limit_error';
        throwProviderError(rawErrMsg, retryable, ctx.provider, ctx.secrets);
      }

      if (eventType === 'response.output_text.delta') {
        const ev = acc.pushText(payload.delta);
        if (ev) yield ev;
        return undefined;
      }

      if (
        eventType === 'response.reasoning_summary_text.delta' ||
        eventType === 'response.reasoning_text.delta'
      ) {
        const ev = acc.pushReasoning(payload.delta);
        if (ev) yield ev;
        return undefined;
      }

      if (
        eventType === 'response.output_item.added' &&
        payload.item?.type === 'function_call'
      ) {
        const outputIndex = payload.output_index ?? state.entries.length;
        const id =
          payload.item.call_id ?? payload.item.id ?? `call_${outputIndex}`;
        const entry = yield* startToolCall(
          state,
          outputIndex,
          payload.item.id,
          id,
          payload.item.name ?? '',
        );
        yield* pushToolArgs(entry, payload.item.arguments, acc);
        return undefined;
      }

      if (eventType === 'response.function_call_arguments.delta') {
        const outputIndex = payload.output_index ?? state.entries.length;
        const entry =
          findEntry(state, payload.item_id, payload.output_index) ??
          (yield* startToolCall(
            state,
            outputIndex,
            payload.item_id,
            payload.item_id ?? `call_${outputIndex}`,
            '',
          ));
        yield* pushToolArgs(entry, payload.delta, acc);
        return undefined;
      }

      if (eventType === 'response.function_call_arguments.done') {
        const entry = findEntry(state, payload.item_id, payload.output_index);
        if (entry) yield* pushToolArgs(entry, payload.arguments, acc, true);
        return undefined;
      }

      if (eventType === 'response.output_item.done' && payload.item) {
        if (payload.item.type === 'function_call') {
          const outputIndex = payload.output_index ?? state.entries.length;
          const entry =
            findEntry(state, payload.item.id, payload.output_index) ??
            (yield* startToolCall(
              state,
              outputIndex,
              payload.item.id,
              payload.item.call_id ?? payload.item.id ?? `call_${outputIndex}`,
              payload.item.name ?? '',
            ));
          if (!entry.done) {
            if (payload.item.call_id) entry.id = payload.item.call_id;
            if (payload.item.name) entry.name = payload.item.name;
            yield* pushToolArgs(entry, payload.item.arguments, acc, true);
            entry.done = true;
            yield acc.recordToolCallDone(
              entry.index,
              entry.id,
              entry.name,
              entry.args,
            );
          }
        } else if (
          payload.item.type === 'reasoning' &&
          acc.reasoning.length === 0 &&
          Array.isArray(payload.item.summary)
        ) {
          const summaryText = payload.item.summary
            .map((s) => s.text ?? '')
            .filter((s) => s.length > 0)
            .join('\n');
          const ev = acc.pushReasoning(summaryText);
          if (ev) yield ev;
        }
        return undefined;
      }

      if (
        eventType === 'response.completed' ||
        eventType === 'response.incomplete'
      ) {
        const u = payload.response?.usage;
        if (u) {
          const inputTokens = u.input_tokens ?? 0;
          const outputTokens = u.output_tokens ?? 0;
          yield acc.setUsage({
            inputTokens,
            outputTokens,
            totalTokens: u.total_tokens ?? inputTokens + outputTokens,
            ...(u.output_tokens_details?.reasoning_tokens !== undefined
              ? { reasoningTokens: u.output_tokens_details.reasoning_tokens }
              : {}),
            ...(u.input_tokens_details?.cached_tokens !== undefined
              ? { cachedInputTokens: u.input_tokens_details.cached_tokens }
              : {}),
          });
        }

        const isIncomplete =
          eventType === 'response.incomplete' ||
          payload.response?.status === 'incomplete';
        if (isIncomplete) {
          acc.setFinishReason(
            payload.response?.incomplete_details?.reason === 'max_output_tokens'
              ? 'length'
              : 'stop',
          );
        } else {
          acc.setFinishReason(state.entries.length > 0 ? 'tool_calls' : 'stop');
        }
      }
      return undefined;
    },
    *onFinish(state, acc) {
      for (const entry of state.entries) {
        if (!entry.done) {
          entry.done = true;
          yield acc.recordToolCallDone(
            entry.index,
            entry.id,
            entry.name,
            entry.args,
          );
        }
      }
    },
  });
}
