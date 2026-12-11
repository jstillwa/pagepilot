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

interface GeminiPart {
  text?: string;
  thought?: boolean;
  functionCall?: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
}

interface GeminiStreamChunk {
  error?: {
    code?: number;
    message?: string;
    status?: string;
  };
  candidates?: Array<{
    content?: {
      parts?: GeminiPart[];
    };
    finishReason?: string;
  }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    totalTokenCount?: number;
    thoughtsTokenCount?: number;
    cachedContentTokenCount?: number;
  };
}

function resolveGeminiEndpointUrl(
  baseUrl: string,
  model: string,
  apiKey?: string,
): string {
  const validated = validateProviderUrl(baseUrl, apiKey);
  const cleanModel = model.trim().replace(/^models\//, '');
  const encodedModel = encodeURIComponent(cleanModel);
  const normalizedPath = validated.pathname.replace(/\/+$/, '');

  if (!normalizedPath.endsWith(':streamGenerateContent')) {
    if (normalizedPath.endsWith('/models')) {
      validated.pathname = `${normalizedPath}/${encodedModel}:streamGenerateContent`;
    } else if (normalizedPath.endsWith(`/models/${encodedModel}`)) {
      validated.pathname = `${normalizedPath}:streamGenerateContent`;
    } else {
      validated.pathname = `${normalizedPath}/models/${encodedModel}:streamGenerateContent`;
    }
  }

  // Never put ?key= in the URL; API key is always sent via x-goog-api-key header.
  validated.searchParams.delete('key');
  validated.searchParams.set('alt', 'sse');
  return validated.href;
}

function buildFunctionResponseObject(
  content: string,
  isError?: boolean,
): Record<string, unknown> {
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        return isError
          ? { ...(parsed as Record<string, unknown>), isError: true }
          : (parsed as Record<string, unknown>);
      }
    } catch {
      // Fall through to string wrapper
    }
  }
  return isError ? { error: content } : { result: content };
}

interface GeminiContentItem {
  role: 'user' | 'model';
  parts: Array<Record<string, unknown>>;
}

function mapGeminiMessages(messages: LlmMessage[]): {
  systemInstruction?: { parts: Array<{ text: string }> };
  contents: GeminiContentItem[];
} {
  const systemParts: string[] = [];
  const contents: GeminiContentItem[] = [];

  const pushParts = (
    role: 'user' | 'model',
    parts: Array<Record<string, unknown>>,
  ) => {
    if (parts.length === 0) return;
    const prev = contents.at(-1);
    if (prev && prev.role === role) {
      prev.parts.push(...parts);
    } else {
      contents.push({ role, parts });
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
          pushParts('user', [{ text: msg.content }]);
        } else {
          pushParts(
            'user',
            msg.content.map((part) => {
              if (part.type === 'text') {
                return { text: part.text };
              }
              return {
                inlineData: {
                  mimeType: part.mediaType,
                  data: stripDataUrlPrefix(part.data),
                },
              };
            }),
          );
        }
        break;
      case 'assistant': {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content.length > 0) {
          parts.push({ text: msg.content });
        }
        if (msg.toolCalls) {
          for (const tc of msg.toolCalls) {
            parts.push({
              functionCall: {
                name: tc.name,
                args: safeParseJsonObject(tc.argumentsJson),
              },
            });
          }
        }
        pushParts('model', parts);
        break;
      }
      case 'tool':
        pushParts('user', [
          {
            functionResponse: {
              name: msg.toolName,
              response: buildFunctionResponseObject(msg.content, msg.isError),
            },
          },
        ]);
        break;
    }
  }

  return {
    ...(systemParts.length > 0
      ? { systemInstruction: { parts: [{ text: systemParts.join('\n\n') }] } }
      : {}),
    contents,
  };
}

function mapGeminiFinishReason(
  raw: string | undefined,
  hasToolCalls: boolean,
): LlmFinishReason {
  switch (raw) {
    case 'STOP':
      return hasToolCalls ? 'tool_calls' : 'stop';
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    default:
      return 'unknown';
  }
}

export async function* streamGemini(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens, signal } = request;
  const provider = target.providerId ?? target.wire;
  const secrets = collectTargetSecrets(target);
  const budget = createOutputBudget(request.maxOutputBytes, provider);
  const endpointUrl = resolveGeminiEndpointUrl(
    target.baseUrl,
    target.model,
    target.apiKey,
  );

  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...target.headers,
  };
  if (
    target.apiKey &&
    !headers['x-goog-api-key'] &&
    !headers['X-Goog-Api-Key']
  ) {
    headers['x-goog-api-key'] = target.apiKey;
  }

  const { systemInstruction, contents } = mapGeminiMessages(messages);
  const body: Record<string, unknown> = {
    contents,
  };
  if (systemInstruction) {
    body.systemInstruction = systemInstruction;
  }
  if (tools && tools.length > 0) {
    body.tools = [
      {
        functionDeclarations: tools.map((t) => ({
          name: t.name,
          description: t.description,
          parameters: t.parameters,
        })),
      },
    ];
  }
  if (temperature !== undefined || maxTokens !== undefined) {
    body.generationConfig = {
      ...(temperature !== undefined ? { temperature } : {}),
      ...(maxTokens !== undefined ? { maxOutputTokens: maxTokens } : {}),
    };
  }

  let text = '';
  let reasoning = '';
  let rawFinishReason: string | undefined;
  let usage: LlmUsage | undefined;
  const toolCalls: LlmToolCall[] = [];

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

    let chunk: GeminiStreamChunk;
    try {
      chunk = JSON.parse(rawData) as GeminiStreamChunk;
    } catch (err) {
      const msg = redactSecrets(getErrorMessage(err), secrets);
      throw new LlmError(
        'STREAM_PARSE_ERROR',
        `Invalid Gemini SSE JSON chunk: ${msg}`,
        { retryable: false, provider },
      );
    }

    if (chunk.error) {
      const errStatus = chunk.error.status ?? '';
      const rawErrMsg = chunk.error.message ?? 'Gemini stream error';
      const retryable =
        errStatus === 'RESOURCE_EXHAUSTED' ||
        errStatus === 'UNAVAILABLE' ||
        errStatus === 'INTERNAL';
      throw new LlmError('PROVIDER_ERROR', redactSecrets(rawErrMsg, secrets), {
        retryable,
        provider,
      });
    }

    if (chunk.usageMetadata) {
      const u = chunk.usageMetadata;
      const inputTokens = u.promptTokenCount ?? 0;
      const outputTokens = u.candidatesTokenCount ?? 0;
      usage = {
        inputTokens,
        outputTokens,
        totalTokens: u.totalTokenCount ?? inputTokens + outputTokens,
        ...(u.thoughtsTokenCount !== undefined
          ? { reasoningTokens: u.thoughtsTokenCount }
          : {}),
        ...(u.cachedContentTokenCount !== undefined
          ? { cachedInputTokens: u.cachedContentTokenCount }
          : {}),
      };
      yield { type: 'usage', usage };
    }

    const candidate = chunk.candidates?.[0];
    if (!candidate) continue;

    if (candidate.finishReason) {
      rawFinishReason = candidate.finishReason;
    }

    const parts = candidate.content?.parts ?? [];
    for (const part of parts) {
      if (
        part.thought === true &&
        typeof part.text === 'string' &&
        part.text.length > 0
      ) {
        budget.consume(part.text);
        reasoning += part.text;
        yield { type: 'reasoning_delta', text: part.text };
      } else if (typeof part.text === 'string' && part.text.length > 0) {
        budget.consume(part.text);
        text += part.text;
        yield { type: 'text_delta', text: part.text };
      } else if (part.functionCall) {
        const idx = toolCalls.length;
        const id = part.functionCall.id ?? `gemini_call_${idx}`;
        const name = part.functionCall.name ?? '';
        const argumentsJson = JSON.stringify(part.functionCall.args ?? {});
        budget.consume(argumentsJson);
        const toolCall: LlmToolCall = { id, name, argumentsJson };
        toolCalls.push(toolCall);

        yield { type: 'tool_call_start', index: idx, id, name };
        yield {
          type: 'tool_call_delta',
          index: idx,
          id,
          argumentsDelta: argumentsJson,
        };
        yield { type: 'tool_call_done', index: idx, toolCall };
      }
    }
  }

  let finishReason = mapGeminiFinishReason(
    rawFinishReason,
    toolCalls.length > 0,
  );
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
