import {
  collectTargetSecrets,
  createOutputBudget,
  getErrorMessage,
  LlmError,
  type LlmFinishReason,
  type LlmMessage,
  type LlmRequest,
  type LlmResponse,
  type LlmStreamEvent,
  type LlmToolCall,
  type LlmUsage,
  openSseEventStream,
  redactSecrets,
  toDataUrl,
  validateProviderUrl,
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
    prompt_tokens_details?: {
      cached_tokens?: number;
    };
    completion_tokens_details?: {
      reasoning_tokens?: number;
    };
  } | null;
}

function resolveChatEndpointUrl(baseUrl: string, apiKey?: string): string {
  const validated = validateProviderUrl(baseUrl, apiKey);
  const normalizedPath = validated.pathname.replace(/\/+$/, '');
  if (!normalizedPath.endsWith('/chat/completions')) {
    validated.pathname = `${normalizedPath}/chat/completions`;
  }
  return validated.href;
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
      case 'user': {
        if (typeof msg.content === 'string') {
          mapped.push({ role: 'user', content: msg.content });
        } else {
          mapped.push({
            role: 'user',
            content: msg.content.map((part) => {
              if (part.type === 'text') {
                return { type: 'text', text: part.text };
              }
              return {
                type: 'image_url',
                image_url: {
                  url: toDataUrl(part),
                  ...(part.detail ? { detail: part.detail } : {}),
                },
              };
            }),
          });
        }
        break;
      }
      case 'assistant': {
        const out: Record<string, unknown> = {
          role: 'assistant',
          content: msg.content.length > 0 ? msg.content : null,
        };
        if (msg.toolCalls && msg.toolCalls.length > 0) {
          out.tool_calls = msg.toolCalls.map((tc) => ({
            id: tc.id,
            type: 'function',
            function: {
              name: tc.name,
              arguments: tc.argumentsJson,
            },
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

export async function* streamOpenAiChat(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens, signal } = request;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);
  const budget = createOutputBudget(request.maxOutputBytes, provider);
  const endpointUrl = resolveChatEndpointUrl(target.baseUrl, target.apiKey);

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...target.headers,
  };
  if (target.apiKey && !headers.Authorization && !headers.authorization) {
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
  if (temperature !== undefined) {
    body.temperature = temperature;
  }
  if (maxTokens !== undefined) {
    body.max_tokens = maxTokens;
  }

  let text = '';
  let reasoning = '';
  let finishReason: LlmFinishReason = 'unknown';
  let usage: LlmUsage | undefined;

  const toolCallsByIndex = new Map<
    number,
    { id: string; name: string; args: string; started: boolean }
  >();

  for await (const sseEvent of openSseEventStream({
    url: endpointUrl,
    headers,
    body,
    target,
    signal,
  })) {
    const rawData = sseEvent.data.trim();
    if (!rawData) continue;
    if (rawData === '[DONE]') break;

    let chunk: OpenAiChatChunk;
    try {
      chunk = JSON.parse(rawData) as OpenAiChatChunk;
    } catch (err) {
      const msg = redactSecrets(getErrorMessage(err), secrets);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Invalid OpenAI Chat SSE JSON chunk: ${msg}`,
        { retryable: false, provider },
      );
    }

    if (chunk.error) {
      const errMsg = redactSecrets(
        chunk.error.message ?? 'Provider stream error',
        secrets,
      );
      const retryable =
        chunk.error.type === 'server_error' ||
        chunk.error.type === 'rate_limit_error';
      throw new LlmError('PROVIDER_ERROR', errMsg, { retryable, provider });
    }

    if (chunk.usage) {
      const inputTokens = chunk.usage.prompt_tokens ?? 0;
      const outputTokens = chunk.usage.completion_tokens ?? 0;
      usage = {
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
      };
      yield { type: 'usage', usage };
    }

    const choice = chunk.choices?.[0];
    if (!choice) continue;

    if (choice.finish_reason) {
      finishReason = mapFinishReason(choice.finish_reason);
    }

    const delta = choice.delta;
    if (!delta) continue;

    const reasoningChunk = delta.reasoning_content ?? delta.reasoning;
    if (typeof reasoningChunk === 'string' && reasoningChunk.length > 0) {
      budget.consume(reasoningChunk);
      reasoning += reasoningChunk;
      yield { type: 'reasoning_delta', text: reasoningChunk };
    }

    if (typeof delta.content === 'string' && delta.content.length > 0) {
      budget.consume(delta.content);
      text += delta.content;
      yield { type: 'text_delta', text: delta.content };
    }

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
          budget.consume(argsDelta);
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
  }

  const orderedIndices = Array.from(toolCallsByIndex.keys()).sort(
    (a, b) => a - b,
  );
  const toolCalls: LlmToolCall[] = [];
  for (const idx of orderedIndices) {
    const entry = toolCallsByIndex.get(idx);
    if (!entry) continue;
    if (!entry.started) {
      yield {
        type: 'tool_call_start',
        index: idx,
        id: entry.id,
        name: entry.name,
      };
    }
    const normalizedArgs = entry.args.trim() === '' ? '{}' : entry.args;
    const toolCall: LlmToolCall = {
      id: entry.id,
      name: entry.name,
      argumentsJson: normalizedArgs,
    };
    toolCalls.push(toolCall);
    yield { type: 'tool_call_done', index: idx, toolCall };
  }

  if (toolCalls.length > 0 && finishReason === 'unknown') {
    finishReason = 'tool_calls';
  } else if (finishReason === 'unknown') {
    finishReason = 'stop';
  }

  const response: LlmResponse = {
    text,
    reasoning,
    toolCalls,
    finishReason,
    ...(usage ? { usage } : {}),
  };

  yield {
    type: 'done',
    finishReason,
    ...(usage ? { usage } : {}),
    response,
  };

  return response;
}
