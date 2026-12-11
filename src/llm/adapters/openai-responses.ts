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
  error?: {
    message?: string;
    code?: string;
    type?: string;
  };
  message?: string;
}

interface TrackedToolCall {
  index: number;
  itemId?: string;
  id: string;
  name: string;
  args: string;
  started: boolean;
  done: boolean;
}

function resolveResponsesEndpointUrl(baseUrl: string, apiKey?: string): string {
  const validated = validateProviderUrl(baseUrl, apiKey);
  const normalizedPath = validated.pathname.replace(/\/+$/, '');
  if (!normalizedPath.endsWith('/responses')) {
    validated.pathname = `${normalizedPath}/responses`;
  }
  return validated.href;
}

function mapResponsesInput(messages: LlmMessage[]): {
  instructions?: string;
  input: Array<Record<string, unknown>>;
} {
  const systemParts: string[] = [];
  const input: Array<Record<string, unknown>> = [];

  for (const msg of messages) {
    switch (msg.role) {
      case 'system':
        if (msg.content.trim().length > 0) {
          systemParts.push(msg.content);
        }
        break;
      case 'user':
        if (typeof msg.content === 'string') {
          input.push({ role: 'user', content: msg.content });
        } else {
          input.push({
            role: 'user',
            content: msg.content.map((part) => {
              if (part.type === 'text') {
                return { type: 'input_text', text: part.text };
              }
              return {
                type: 'input_image',
                image_url: toDataUrl(part),
                ...(part.detail ? { detail: part.detail } : {}),
              };
            }),
          });
        }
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

  return {
    ...(systemParts.length > 0
      ? { instructions: systemParts.join('\n\n') }
      : {}),
    input,
  };
}

export async function* streamOpenAiResponses(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens, signal } = request;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);
  const budget = createOutputBudget(request.maxOutputBytes, provider);
  const endpointUrl = resolveResponsesEndpointUrl(
    target.baseUrl,
    target.apiKey,
  );

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...target.headers,
  };
  if (
    target.apiKey &&
    !headers.Authorization &&
    !headers.authorization &&
    !headers['api-key']
  ) {
    headers.Authorization = `Bearer ${target.apiKey}`;
  }

  const { instructions, input } = mapResponsesInput(messages);
  const body: Record<string, unknown> = {
    model: target.model,
    input,
    stream: true,
  };
  if (instructions) {
    body.instructions = instructions;
  }
  if (tools && tools.length > 0) {
    body.tools = tools.map((t) => ({
      type: 'function',
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
  if (temperature !== undefined) {
    body.temperature = temperature;
  }
  if (maxTokens !== undefined) {
    body.max_output_tokens = maxTokens;
  }

  let text = '';
  let reasoning = '';
  let finishReason: LlmFinishReason = 'unknown';
  let usage: LlmUsage | undefined;

  const entries: TrackedToolCall[] = [];
  const byItemId = new Map<string, TrackedToolCall>();
  const byOutputIndex = new Map<number, TrackedToolCall>();

  const findEntry = (
    itemId?: string,
    outputIndex?: number,
  ): TrackedToolCall | undefined => {
    if (itemId && byItemId.has(itemId)) {
      return byItemId.get(itemId);
    }
    if (outputIndex !== undefined && byOutputIndex.has(outputIndex)) {
      return byOutputIndex.get(outputIndex);
    }
    return undefined;
  };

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

    let payload: ResponsesEventPayload;
    try {
      payload = JSON.parse(rawData) as ResponsesEventPayload;
    } catch (err) {
      const msg = redactSecrets(getErrorMessage(err), secrets);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Invalid OpenAI Responses SSE JSON event: ${msg}`,
        { retryable: false, provider },
      );
    }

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
      throw new LlmError('PROVIDER_ERROR', redactSecrets(rawErrMsg, secrets), {
        retryable,
        provider,
      });
    }

    if (eventType === 'response.output_text.delta') {
      if (typeof payload.delta === 'string' && payload.delta.length > 0) {
        budget.consume(payload.delta);
        text += payload.delta;
        yield { type: 'text_delta', text: payload.delta };
      }
      continue;
    }

    if (
      eventType === 'response.reasoning_summary_text.delta' ||
      eventType === 'response.reasoning_text.delta'
    ) {
      if (typeof payload.delta === 'string' && payload.delta.length > 0) {
        budget.consume(payload.delta);
        reasoning += payload.delta;
        yield { type: 'reasoning_delta', text: payload.delta };
      }
      continue;
    }

    if (eventType === 'response.output_item.added' && payload.item) {
      if (payload.item.type === 'function_call') {
        const outputIndex = payload.output_index ?? entries.length;
        const callIndex = entries.length;
        const id =
          payload.item.call_id ?? payload.item.id ?? `call_${outputIndex}`;
        const name = payload.item.name ?? '';
        const entry: TrackedToolCall = {
          index: callIndex,
          itemId: payload.item.id,
          id,
          name,
          args: '',
          started: true,
          done: false,
        };
        entries.push(entry);
        if (payload.item.id) byItemId.set(payload.item.id, entry);
        byOutputIndex.set(outputIndex, entry);

        yield { type: 'tool_call_start', index: callIndex, id, name };

        if (
          typeof payload.item.arguments === 'string' &&
          payload.item.arguments.length > 0
        ) {
          budget.consume(payload.item.arguments);
          entry.args += payload.item.arguments;
          yield {
            type: 'tool_call_delta',
            index: callIndex,
            id,
            argumentsDelta: payload.item.arguments,
          };
        }
      }
      continue;
    }

    if (eventType === 'response.function_call_arguments.delta') {
      let entry = findEntry(payload.item_id, payload.output_index);
      if (!entry) {
        const outputIndex = payload.output_index ?? entries.length;
        const callIndex = entries.length;
        entry = {
          index: callIndex,
          itemId: payload.item_id,
          id: payload.item_id ?? `call_${outputIndex}`,
          name: '',
          args: '',
          started: true,
          done: false,
        };
        entries.push(entry);
        if (payload.item_id) byItemId.set(payload.item_id, entry);
        byOutputIndex.set(outputIndex, entry);
        yield {
          type: 'tool_call_start',
          index: entry.index,
          id: entry.id,
          name: entry.name,
        };
      }
      if (typeof payload.delta === 'string' && payload.delta.length > 0) {
        budget.consume(payload.delta);
        entry.args += payload.delta;
        yield {
          type: 'tool_call_delta',
          index: entry.index,
          id: entry.id,
          argumentsDelta: payload.delta,
        };
      }
      continue;
    }

    if (eventType === 'response.function_call_arguments.done') {
      const entry = findEntry(payload.item_id, payload.output_index);
      if (
        entry &&
        typeof payload.arguments === 'string' &&
        entry.args.length === 0 &&
        payload.arguments.length > 0
      ) {
        budget.consume(payload.arguments);
        entry.args = payload.arguments;
        yield {
          type: 'tool_call_delta',
          index: entry.index,
          id: entry.id,
          argumentsDelta: payload.arguments,
        };
      }
      continue;
    }

    if (eventType === 'response.output_item.done' && payload.item) {
      if (payload.item.type === 'function_call') {
        let entry = findEntry(payload.item.id, payload.output_index);
        if (!entry) {
          const outputIndex = payload.output_index ?? entries.length;
          const callIndex = entries.length;
          const id =
            payload.item.call_id ?? payload.item.id ?? `call_${outputIndex}`;
          const name = payload.item.name ?? '';
          entry = {
            index: callIndex,
            itemId: payload.item.id,
            id,
            name,
            args: '',
            started: true,
            done: false,
          };
          entries.push(entry);
          if (payload.item.id) byItemId.set(payload.item.id, entry);
          byOutputIndex.set(outputIndex, entry);
          yield { type: 'tool_call_start', index: callIndex, id, name };
        }
        if (!entry.done) {
          if (payload.item.call_id) entry.id = payload.item.call_id;
          if (payload.item.name) entry.name = payload.item.name;
          if (
            typeof payload.item.arguments === 'string' &&
            entry.args.length === 0 &&
            payload.item.arguments.length > 0
          ) {
            budget.consume(payload.item.arguments);
            entry.args = payload.item.arguments;
            yield {
              type: 'tool_call_delta',
              index: entry.index,
              id: entry.id,
              argumentsDelta: payload.item.arguments,
            };
          }
          entry.done = true;
          const toolCall: LlmToolCall = {
            id: entry.id,
            name: entry.name,
            argumentsJson: entry.args.trim() === '' ? '{}' : entry.args,
          };
          yield { type: 'tool_call_done', index: entry.index, toolCall };
        }
      } else if (
        payload.item.type === 'reasoning' &&
        reasoning.length === 0 &&
        Array.isArray(payload.item.summary)
      ) {
        const summaryText = payload.item.summary
          .map((s) => s.text ?? '')
          .filter((s) => s.length > 0)
          .join('\n');
        if (summaryText.length > 0) {
          budget.consume(summaryText);
          reasoning += summaryText;
          yield { type: 'reasoning_delta', text: summaryText };
        }
      }
      continue;
    }

    if (
      eventType === 'response.completed' ||
      eventType === 'response.incomplete'
    ) {
      const u = payload.response?.usage;
      if (u) {
        const inputTokens = u.input_tokens ?? 0;
        const outputTokens = u.output_tokens ?? 0;
        usage = {
          inputTokens,
          outputTokens,
          totalTokens: u.total_tokens ?? inputTokens + outputTokens,
          ...(u.output_tokens_details?.reasoning_tokens !== undefined
            ? { reasoningTokens: u.output_tokens_details.reasoning_tokens }
            : {}),
          ...(u.input_tokens_details?.cached_tokens !== undefined
            ? { cachedInputTokens: u.input_tokens_details.cached_tokens }
            : {}),
        };
        yield { type: 'usage', usage };
      }

      if (
        eventType === 'response.incomplete' ||
        payload.response?.status === 'incomplete'
      ) {
        finishReason =
          payload.response?.incomplete_details?.reason === 'max_output_tokens'
            ? 'length'
            : 'stop';
      } else {
        finishReason = entries.length > 0 ? 'tool_calls' : 'stop';
      }
    }
  }

  const toolCalls: LlmToolCall[] = [];
  for (const entry of entries) {
    const toolCall: LlmToolCall = {
      id: entry.id,
      name: entry.name,
      argumentsJson: entry.args.trim() === '' ? '{}' : entry.args,
    };
    toolCalls.push(toolCall);
    if (!entry.done) {
      entry.done = true;
      yield { type: 'tool_call_done', index: entry.index, toolCall };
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
