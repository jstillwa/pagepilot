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
  safeParseJsonObject,
  stripDataUrlPrefix,
  validateProviderUrl,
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
  blockIndex: number;
  callIndex: number;
  id: string;
  name: string;
  args: string;
  fallbackInput?: Record<string, unknown>;
  done: boolean;
}

const DEFAULT_ANTHROPIC_VERSION = '2023-06-01';
const DEFAULT_ANTHROPIC_MAX_TOKENS = 4096;

function resolveAnthropicEndpointUrl(baseUrl: string, apiKey?: string): string {
  const validated = validateProviderUrl(baseUrl, apiKey);
  const normalizedPath = validated.pathname.replace(/\/+$/, '');
  if (normalizedPath.endsWith('/messages')) {
    return validated.href;
  }
  if (normalizedPath === '' || normalizedPath === '/') {
    validated.pathname = '/v1/messages';
  } else {
    validated.pathname = `${normalizedPath}/messages`;
  }
  return validated.href;
}

type AnthropicContentBlock = Record<string, unknown>;

interface AnthropicMessageParam {
  role: 'user' | 'assistant';
  content: AnthropicContentBlock[];
}

function mapAnthropicMessages(messages: LlmMessage[]): {
  system?: string;
  messages: AnthropicMessageParam[];
} {
  const systemParts: string[] = [];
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
        if (msg.content.trim().length > 0) {
          systemParts.push(msg.content);
        }
        break;
      case 'user':
        if (typeof msg.content === 'string') {
          pushUserBlocks([{ type: 'text', text: msg.content }]);
        } else {
          pushUserBlocks(
            msg.content.map((part) => {
              if (part.type === 'text') {
                return { type: 'text', text: part.text };
              }
              return {
                type: 'image',
                source: {
                  type: 'base64',
                  media_type: part.mediaType,
                  data: stripDataUrlPrefix(part.data),
                },
              };
            }),
          );
        }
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

  return {
    ...(systemParts.length > 0 ? { system: systemParts.join('\n\n') } : {}),
    messages: mapped,
  };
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

export async function* streamAnthropic(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens, signal } = request;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);
  const budget = createOutputBudget(request.maxOutputBytes, provider);
  const endpointUrl = resolveAnthropicEndpointUrl(
    target.baseUrl,
    target.apiKey,
  );

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    'anthropic-version': DEFAULT_ANTHROPIC_VERSION,
    'anthropic-dangerous-direct-browser-access': 'true',
    ...target.headers,
  };
  if (target.apiKey && !headers['x-api-key'] && !headers['X-Api-Key']) {
    headers['x-api-key'] = target.apiKey;
  }

  const { system, messages: anthropicMessages } =
    mapAnthropicMessages(messages);
  const body: Record<string, unknown> = {
    model: target.model,
    max_tokens: maxTokens ?? DEFAULT_ANTHROPIC_MAX_TOKENS,
    messages: anthropicMessages,
    stream: true,
  };
  if (system) {
    body.system = system;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      name: t.name,
      description: t.description,
      input_schema: t.parameters,
    }));
  }
  if (temperature !== undefined) {
    body.temperature = temperature;
  }

  let text = '';
  let reasoning = '';
  let finishReason: LlmFinishReason = 'unknown';
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens: number | undefined;
  let usage: LlmUsage | undefined;

  const toolCallsByBlockIndex = new Map<number, TrackedAnthropicToolCall>();
  const orderedToolCalls: TrackedAnthropicToolCall[] = [];

  for await (const sseEvent of openSseEventStream({
    url: endpointUrl,
    headers,
    body,
    target,
    signal,
  })) {
    const rawData = sseEvent.data.trim();
    if (!rawData) continue;

    let payload: AnthropicStreamPayload;
    try {
      payload = JSON.parse(rawData) as AnthropicStreamPayload;
    } catch (err) {
      const msg = redactSecrets(getErrorMessage(err), secrets);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Invalid Anthropic SSE JSON event: ${msg}`,
        { retryable: false, provider },
      );
    }

    const eventType = payload.type ?? sseEvent.event ?? '';

    if (eventType === 'ping') continue;

    if (eventType === 'error' || payload.error) {
      const errType = payload.error?.type ?? '';
      const rawErrMsg = payload.error?.message ?? 'Anthropic stream error';
      const retryable =
        errType === 'overloaded_error' ||
        errType === 'rate_limit_error' ||
        errType === 'api_error';
      throw new LlmError('PROVIDER_ERROR', redactSecrets(rawErrMsg, secrets), {
        retryable,
        provider,
      });
    }

    if (eventType === 'message_start') {
      const startUsage = payload.message?.usage;
      if (startUsage) {
        inputTokens = startUsage.input_tokens ?? 0;
        outputTokens = startUsage.output_tokens ?? 0;
        if (startUsage.cache_read_input_tokens !== undefined) {
          cachedInputTokens = startUsage.cache_read_input_tokens;
        }
      }
      continue;
    }

    if (eventType === 'content_block_start' && payload.content_block) {
      const blockIndex = payload.index ?? 0;
      const block = payload.content_block;
      if (
        block.type === 'text' &&
        typeof block.text === 'string' &&
        block.text.length > 0
      ) {
        budget.consume(block.text);
        text += block.text;
        yield { type: 'text_delta', text: block.text };
      } else if (
        block.type === 'thinking' &&
        typeof block.thinking === 'string' &&
        block.thinking.length > 0
      ) {
        budget.consume(block.thinking);
        reasoning += block.thinking;
        yield { type: 'reasoning_delta', text: block.thinking };
      } else if (block.type === 'tool_use') {
        const callIndex = orderedToolCalls.length;
        const id = block.id ?? `toolu_${blockIndex}`;
        const name = block.name ?? '';
        const entry: TrackedAnthropicToolCall = {
          blockIndex,
          callIndex,
          id,
          name,
          args: '',
          fallbackInput: block.input,
          done: false,
        };
        toolCallsByBlockIndex.set(blockIndex, entry);
        orderedToolCalls.push(entry);
        yield { type: 'tool_call_start', index: callIndex, id, name };
      }
      continue;
    }

    if (eventType === 'content_block_delta' && payload.delta) {
      const blockIndex = payload.index ?? 0;
      const delta = payload.delta;
      if (
        delta.type === 'text_delta' &&
        typeof delta.text === 'string' &&
        delta.text.length > 0
      ) {
        budget.consume(delta.text);
        text += delta.text;
        yield { type: 'text_delta', text: delta.text };
      } else if (
        delta.type === 'thinking_delta' &&
        typeof delta.thinking === 'string' &&
        delta.thinking.length > 0
      ) {
        budget.consume(delta.thinking);
        reasoning += delta.thinking;
        yield { type: 'reasoning_delta', text: delta.thinking };
      } else if (
        delta.type === 'input_json_delta' &&
        typeof delta.partial_json === 'string' &&
        delta.partial_json.length > 0
      ) {
        const entry = toolCallsByBlockIndex.get(blockIndex);
        if (entry) {
          budget.consume(delta.partial_json);
          entry.args += delta.partial_json;
          yield {
            type: 'tool_call_delta',
            index: entry.callIndex,
            id: entry.id,
            argumentsDelta: delta.partial_json,
          };
        }
      }
      continue;
    }

    if (eventType === 'content_block_stop') {
      const blockIndex = payload.index ?? 0;
      const entry = toolCallsByBlockIndex.get(blockIndex);
      if (entry && !entry.done) {
        if (
          entry.args.trim() === '' &&
          entry.fallbackInput &&
          Object.keys(entry.fallbackInput).length > 0
        ) {
          const fallbackJson = JSON.stringify(entry.fallbackInput);
          budget.consume(fallbackJson);
          entry.args = fallbackJson;
        }
        entry.done = true;
        const toolCall: LlmToolCall = {
          id: entry.id,
          name: entry.name,
          argumentsJson: entry.args.trim() === '' ? '{}' : entry.args,
        };
        yield { type: 'tool_call_done', index: entry.callIndex, toolCall };
      }
      continue;
    }

    if (eventType === 'message_delta') {
      if (payload.delta?.stop_reason) {
        finishReason = mapStopReason(payload.delta.stop_reason);
      }
      if (payload.usage) {
        if (payload.usage.input_tokens !== undefined) {
          inputTokens = payload.usage.input_tokens;
        }
        if (payload.usage.output_tokens !== undefined) {
          outputTokens = payload.usage.output_tokens;
        }
        usage = {
          inputTokens,
          outputTokens,
          totalTokens: inputTokens + outputTokens,
          ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
        };
        yield { type: 'usage', usage };
      }
      continue;
    }

    if (eventType === 'message_stop') {
      break;
    }
  }

  const toolCalls: LlmToolCall[] = [];
  for (const entry of orderedToolCalls) {
    if (
      entry.args.trim() === '' &&
      entry.fallbackInput &&
      Object.keys(entry.fallbackInput).length > 0
    ) {
      const fallbackJson = JSON.stringify(entry.fallbackInput);
      budget.consume(fallbackJson);
      entry.args = fallbackJson;
    }
    const toolCall: LlmToolCall = {
      id: entry.id,
      name: entry.name,
      argumentsJson: entry.args.trim() === '' ? '{}' : entry.args,
    };
    toolCalls.push(toolCall);
    if (!entry.done) {
      entry.done = true;
      yield { type: 'tool_call_done', index: entry.callIndex, toolCall };
    }
  }

  if (finishReason === 'unknown') {
    finishReason = toolCalls.length > 0 ? 'tool_calls' : 'stop';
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
