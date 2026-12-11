import {
  hasHeader,
  runSseTurn,
  throwProviderError,
  toDataUrl,
} from '../sse-adapter';
import type {
  LlmFinishReason,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmStreamEvent,
} from '../types';

interface OpenAiChatChunk {
  error?: {
    message?: string;
    type?: string;
    code?: string | number;
  };
  choices?: Array<{
    index?: number;
    finish_reason?: string | null;
    delta?: {
      content?: string | null;
      reasoning_content?: string | null;
      reasoning?: string | null;
      tool_calls?: Array<{
        index?: number;
        id?: string;
        type?: string;
        function?: {
          name?: string;
          arguments?: string;
        };
      }>;
    };
  }>;
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
    prompt_tokens_details?: { cached_tokens?: number };
    completion_tokens_details?: { reasoning_tokens?: number };
  } | null;
}

interface TrackedChatToolCall {
  id: string;
  name: string;
  args: string;
  started: boolean;
}

function mapChatMessages(
  messages: LlmMessage[],
): Array<Record<string, unknown>> {
  const mapped: Array<Record<string, unknown>> = [];
  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        mapped.push({ role: 'system', content: msg.content });
        break;
      case 'user':
        mapped.push({
          role: 'user',
          content:
            typeof msg.content === 'string'
              ? msg.content
              : msg.content.map((part) =>
                  part.type === 'text'
                    ? { type: 'text', text: part.text }
                    : {
                        type: 'image_url',
                        image_url: {
                          url: toDataUrl(part),
                          ...(part.detail ? { detail: part.detail } : {}),
                        },
                      },
                ),
        });
        break;
      case 'assistant': {
        const out: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content.length > 0 ? msg.content : null,
        };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          out.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: { name: tc.name, arguments: tc.argumentsJson },
          }));
        }
        mapped.push(out);
        break;
      }
      case 'tool':
        mapped.push({
          role: 'tool',
          tool_call_id: msg.toolCallId,
          content: msg.content,
        });
        break;
    }
  }
  return mapped;
}

function mapFinishReason(raw: string | null | undefined): LlmFinishReason {
  switch (raw) {
    case 'stop':
      return 'stop';
    case 'tool_calls':
    case 'function_call':
      return 'tool_calls';
    case 'length':
      return 'length';
    case 'content_filter':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

export function streamOpenAiChat(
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

  const body: Record<string, unknown> = {
    model: target.model,
    messages: mapChatMessages(messages),
    stream: true,
    stream_options: { include_usage: true },
  };
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      function: {
        name: t.name,
        description: t.description,
        parameters: t.parameters,
      },
    }));
  }
  if (temperature !== undefined) body.temperature = temperature;
  if (maxTokens !== undefined) body.max_tokens = maxTokens;

  return runSseTurn<OpenAiChatChunk, Map<number, TrackedChatToolCall>>({
    request,
    wireLabel: 'OpenAI Chat',
    configureUrl(url) {
      const normalizedPath = url.pathname.replace(/\/+$/, '');
      if (!normalizedPath.endsWith('/chat/completions')) {
        url.pathname = `${normalizedPath}/chat/completions`;
      }
    },
    headers,
    body,
    createState: () => new Map(),
    *onEvent(chunk, _sseEvent, toolCallsByIndex, acc, ctx) {
      if (chunk.error) {
        const retryable =
          chunk.error.type === 'server_error' ||
          chunk.error.type === 'rate_limit_error';
        throwProviderError(
          chunk.error.message ?? 'Provider stream error',
          retryable,
          ctx.provider,
          ctx.secrets,
        );
      }

      if (chunk.usage) {
        const inputTokens = chunk.usage.prompt_tokens ?? 0;
        const outputTokens = chunk.usage.completion_tokens ?? 0;
        yield acc.setUsage({
          inputTokens,
          outputTokens,
          totalTokens: chunk.usage.total_tokens ?? inputTokens + outputTokens,
          ...(chunk.usage.completion_tokens_details?.reasoning_tokens !==
          undefined
            ? {
                reasoningTokens:
                  chunk.usage.completion_tokens_details.reasoning_tokens,
              }
            : {}),
          ...(chunk.usage.prompt_tokens_details?.cached_tokens !== undefined
            ? {
                cachedInputTokens:
                  chunk.usage.prompt_tokens_details.cached_tokens,
              }
            : {}),
        });
      }

      const choice = chunk.choices?.[0];
      if (!choice) return undefined;
      if (choice.finish_reason) {
        acc.setFinishReason(mapFinishReason(choice.finish_reason));
      }

      const delta = choice.delta;
      if (!delta) return undefined;

      const reasoningEv = acc.pushReasoning(
        delta.reasoning_content ?? delta.reasoning,
      );
      if (reasoningEv) yield reasoningEv;

      const textEv = acc.pushText(delta.content);
      if (textEv) yield textEv;

      if (Array.isArray(delta.tool_calls)) {
        for (const tcDelta of delta.tool_calls) {
          const idx = tcDelta.index ?? 0;
          let entry = toolCallsByIndex.get(idx);
          if (!entry) {
            entry = {
              id: tcDelta.id || `call_${idx}`,
              name: tcDelta.function?.name ?? '',
              args: '',
              started: false,
            };
            toolCallsByIndex.set(idx, entry);
          } else {
            if (tcDelta.id && entry.id === `call_${idx}`) {
              entry.id = tcDelta.id;
            }
            if (tcDelta.function?.name && !entry.name) {
              entry.name = tcDelta.function.name;
            }
          }

          if (!entry.started && entry.name) {
            entry.started = true;
            yield {
              type: 'tool_call_start',
              index: idx,
              id: entry.id,
              name: entry.name,
            };
          }

          const argsDelta = tcDelta.function?.arguments;
          if (typeof argsDelta === 'string' && argsDelta.length > 0) {
            acc.consumeToolArgs(argsDelta);
            entry.args += argsDelta;
            yield {
              type: 'tool_call_delta',
              index: idx,
              id: entry.id,
              argumentsDelta: argsDelta,
            };
          }
        }
      }
      return undefined;
    },
    *onFinish(toolCallsByIndex, acc) {
      const sorted = [...toolCallsByIndex.entries()].sort(([a], [b]) => a - b);
      for (const [idx, entry] of sorted) {
        if (!entry.started) {
          yield {
            type: 'tool_call_start',
            index: idx,
            id: entry.id,
            name: entry.name,
          };
        }
        yield acc.recordToolCallDone(idx, entry.id, entry.name, entry.args);
      }
    },
  });
}
