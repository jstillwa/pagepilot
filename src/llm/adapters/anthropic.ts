import { stripDataUrlPrefix } from '../../shared/base64';
import { safeParseJsonObject } from '../../shared/guards';
import {
  extractSystemPrompt,
  hasHeader,
  runSseTurn,
  type TurnAccumulator,
  throwProviderError,
} from '../sse-adapter';
import type {
  LlmFinishReason,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmStreamEvent,
} from '../types';

interface AnthropicStreamPayload {
  type?: string;
  index?: number;
  message?: {
    usage?: {
      input_tokens?: number;
      output_tokens?: number;
      cache_read_input_tokens?: number;
    };
  };
  content_block?: {
    type?: string;
    text?: string;
    thinking?: string;
    id?: string;
    name?: string;
    input?: Record<string, unknown>;
  };
  delta?: {
    type?: string;
    text?: string;
    thinking?: string;
    partial_json?: string;
    stop_reason?: string | null;
  };
  usage?: {
    output_tokens?: number;
    input_tokens?: number;
  };
  error?: {
    type?: string;
    message?: string;
  };
}

interface TrackedAnthropicToolCall {
  callIndex: number;
  id: string;
  name: string;
  args: string;
  fallbackInput?: Record<string, unknown>;
  done: boolean;
}

interface AnthropicState {
  inputTokens: number;
  outputTokens: number;
  cachedInputTokens?: number;
  byBlockIndex: Map<number, TrackedAnthropicToolCall>;
  ordered: TrackedAnthropicToolCall[];
}

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

type AnthropicContentBlock = Record<string, unknown>;

interface AnthropicMessageParam {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

function mapAnthropicMessages(messages: LlmMessage[]): AnthropicMessageParam[] {
  const mapped: AnthropicMessageParam[] = [];
  const pushUserBlocks = (blocks: AnthropicContentBlock[]) => {
    const prev = mapped.at(-1);
    if (prev && prev.role === 'user') {
      prev.content.push(...blocks);
    } else {
      mapped.push({ role: 'user', content: blocks });
    }
  };

  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        break;
      case 'user':
        pushUserBlocks(
          typeof msg.content === 'string'
            ? [{ type: 'text', text: msg.content }]
            : msg.content.map((part) =>
                part.type === 'text'
                  ? { type: 'text', text: part.text }
                  : {
                      type: 'image',
                      source: {
                        type: 'base64',
                        media_type: part.mediaType,
                        data: stripDataUrlPrefix(part.data),
                      },
                    },
              ),
        );
        break;
      case 'assistant': {
        const blocks: AnthropicContentBlock[] = [];
        if (msg.content.length > 0) {
          blocks.push({ type: 'text', text: msg.content });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            blocks.push({
              type: 'tool_use',
              id: tc.id,
              name: tc.name,
              input: safeParseJsonObject(tc.argumentsJson),
            });
          }
        }
        if (blocks.length === 0) {
          blocks.push({ type: 'text', text: '' });
        }
        mapped.push({ role: 'assistant', content: blocks });
        break;
      }
      case 'tool':
        pushUserBlocks([
          {
            type: 'tool_result',
            tool_use_id: msg.toolCallId,
            content: msg.content,
            ...(msg.isError ? { is_error: true } : {}),
          },
        ]);
        break;
    }
  }

  return mapped;
}

function mapStopReason(raw: string | null | undefined): LlmFinishReason {
  switch (raw) {
    case 'end_turn':
    case 'stop_sequence':
      return 'stop';
    case 'tool_use':
      return 'tool_calls';
    case 'max_tokens':
      return 'length';
    case 'refusal':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

function* materializeToolCall(
  entry: TrackedAnthropicToolCall,
  acc: TurnAccumulator,
): Generator<LlmStreamEvent, void, void> {
  if (entry.done) return;
  if (
    entry.args.trim() === '' &&
    entry.fallbackInput &&
    Object.keys(entry.fallbackInput).length > 0
  ) {
    const fallbackJson = JSON.stringify(entry.fallbackInput);
    acc.consumeToolArgs(fallbackJson);
    entry.args = fallbackJson;
  }
  entry.done = true;
  yield acc.recordToolCallDone(
    entry.callIndex,
    entry.id,
    entry.name,
    entry.args,
  );
}

export function streamAnthropic(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens } = request;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
    ...target.headers,
  };
  if (target.apiKey && !hasHeader(headers, 'x-api-key')) {
    headers['x-api-key'] = target.apiKey;
  }

  const system = extractSystemPrompt(messages);
  const body: Record<string, unknown> = {
    model: target.model,
    max_tokens: maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages: mapAnthropicMessages(messages),
    stream: true,
  };
  if (system) body.system = system;
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  if (temperature !== undefined) body.temperature = temperature;

  return runSseTurn<AnthropicStreamPayload, AnthropicState>({
    request,
    wireLabel: 'Anthropic',
    configureUrl(url) {
      const normalizedPath = url.pathname.replace(/\/+$/, '');
      if (!normalizedPath.endsWith('/messages')) {
        url.pathname =
          normalizedPath === '' ? '/v1/messages' : `${normalizedPath}/messages`;
      }
    },
    headers,
    body,
    stopOnDoneToken: false,
    createState: () => ({
      inputTokens: 0,
      outputTokens: 0,
      byBlockIndex: new Map(),
      ordered: [],
    }),
    *onEvent(payload, sseEvent, state, acc, ctx) {
      const eventType = payload.type ?? sseEvent.event ?? '';
      if (eventType === 'ping') return undefined;

      if (eventType === 'error' || payload.error) {
        const errType = payload.error?.type ?? '';
        const retryable =
          errType === 'overloaded_error' ||
          errType === 'rate_limit_error' ||
          errType === 'api_error';
        throwProviderError(
          payload.error?.message ?? 'Anthropic stream error',
          retryable,
          ctx.provider,
          ctx.secrets,
        );
      }

      if (eventType === 'message_start') {
        const startUsage = payload.message?.usage;
        if (startUsage) {
          state.inputTokens = startUsage.input_tokens ?? 0;
          state.outputTokens = startUsage.output_tokens ?? 0;
          if (startUsage.cache_read_input_tokens !== undefined) {
            state.cachedInputTokens = startUsage.cache_read_input_tokens;
          }
        }
        return undefined;
      }

      if (eventType === 'content_block_start' && payload.content_block) {
        const blockIndex = payload.index ?? 0;
        const block = payload.content_block;
        if (block.type === 'text') {
          const ev = acc.pushText(block.text);
          if (ev) yield ev;
        } else if (block.type === 'thinking') {
          const ev = acc.pushReasoning(block.thinking);
          if (ev) yield ev;
        } else if (block.type === 'tool_use') {
          const callIndex = state.ordered.length;
          const id = block.id ?? `toolu_${blockIndex}`;
          const name = block.name ?? '';
          const entry: TrackedAnthropicToolCall = {
            callIndex,
            id,
            name,
            args: '',
            fallbackInput: block.input,
            done: false,
          };
          state.byBlockIndex.set(blockIndex, entry);
          state.ordered.push(entry);
          yield { type: 'tool_call_start', index: callIndex, id, name };
        }
        return undefined;
      }

      if (eventType === 'content_block_delta' && payload.delta) {
        const blockIndex = payload.index ?? 0;
        const delta = payload.delta;
        if (delta.type === 'text_delta') {
          const ev = acc.pushText(delta.text);
          if (ev) yield ev;
        } else if (delta.type === 'thinking_delta') {
          const ev = acc.pushReasoning(delta.thinking);
          if (ev) yield ev;
        } else if (
          delta.type === 'input_json_delta' &&
          typeof delta.partial_json === 'string' &&
          delta.partial_json.length > 0
        ) {
          const entry = state.byBlockIndex.get(blockIndex);
          if (entry) {
            acc.consumeToolArgs(delta.partial_json);
            entry.args += delta.partial_json;
            yield {
              type: 'tool_call_delta',
              index: entry.callIndex,
              id: entry.id,
              argumentsDelta: delta.partial_json,
            };
          }
        }
        return undefined;
      }

      if (eventType === 'content_block_stop') {
        const entry = state.byBlockIndex.get(payload.index ?? 0);
        if (entry) yield* materializeToolCall(entry, acc);
        return undefined;
      }

      if (eventType === 'message_delta') {
        if (payload.delta?.stop_reason) {
          acc.setFinishReason(mapStopReason(payload.delta.stop_reason));
        }
        if (payload.usage) {
          if (payload.usage.input_tokens !== undefined) {
            state.inputTokens = payload.usage.input_tokens;
          }
          if (payload.usage.output_tokens !== undefined) {
            state.outputTokens = payload.usage.output_tokens;
          }
          yield acc.setUsage({
            inputTokens: state.inputTokens,
            outputTokens: state.outputTokens,
            totalTokens: state.inputTokens + state.outputTokens,
            ...(state.cachedInputTokens !== undefined
              ? { cachedInputTokens: state.cachedInputTokens }
              : {}),
          });
        }
        return undefined;
      }

      return eventType === 'message_stop' ? true : undefined;
    },
    *onFinish(state, acc) {
      for (const entry of state.ordered) {
        yield* materializeToolCall(entry, acc);
      }
    },
  });
}
