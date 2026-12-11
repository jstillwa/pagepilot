import { stripDataUrlPrefix } from '../../shared/base64';
import { isPlainObject, safeParseJsonObject } from '../../shared/guards';
import {
  extractSystemPrompt,
  hasHeader,
  runSseTurn,
  throwProviderError,
} from '../sse-adapter';
import type {
  LlmFinishReason,
  LlmMessage,
  LlmRequest,
  LlmResponse,
  LlmStreamEvent,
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
    content?: { parts?: GeminiPart[] };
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

interface GeminiContentItem {
  role: 'user' | 'model';
  parts: Array<Record<string, unknown>>;
}

interface GeminiState {
  rawFinishReason?: string;
  toolCallCount: number;
}

function buildFunctionResponseObject(
  content: string,
  isError?: boolean,
): Record<string, unknown> {
  const trimmed = content.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    try {
      const parsed: unknown = JSON.parse(trimmed);
      if (isPlainObject(parsed)) {
        return isError ? { ...parsed, isError: true } : parsed;
      }
    } catch {
      // Fall through to string wrapper
    }
  }
  return isError ? { error: content } : { result: content };
}

function mapGeminiMessages(messages: LlmMessage[]): GeminiContentItem[] {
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
        break;
      case 'user':
        pushParts(
          'user',
          typeof msg.content === 'string'
            ? [{ text: msg.content }]
            : msg.content.map((part) =>
                part.type === 'text'
                  ? { text: part.text }
                  : {
                      inlineData: {
                        mimeType: part.mediaType,
                        data: stripDataUrlPrefix(part.data),
                      },
                    },
              ),
        );
        break;
      case 'assistant': {
        const parts: Array<Record<string, unknown>> = [];
        if (msg.content.length > 0) parts.push({ text: msg.content });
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

  return contents;
}

function mapGeminiFinishReason(
  raw: string | undefined,
  hasToolCalls: boolean,
): LlmFinishReason {
  switch (raw) {
    case 'MAX_TOKENS':
      return 'length';
    case 'SAFETY':
    case 'RECITATION':
    case 'BLOCKLIST':
    case 'PROHIBITED_CONTENT':
    case 'SPII':
      return 'content_filter';
    default:
      return hasToolCalls ? 'tool_calls' : 'stop';
  }
}

export function streamGemini(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const { target, messages, tools, temperature, maxTokens } = request;
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream',
    ...target.headers,
  };
  if (target.apiKey && !hasHeader(headers, 'x-goog-api-key')) {
    headers['x-goog-api-key'] = target.apiKey;
  }

  const systemPrompt = extractSystemPrompt(messages);
  const body: Record<string, unknown> = {
    contents: mapGeminiMessages(messages),
  };
  if (systemPrompt) {
    body.systemInstruction = { parts: [{ text: systemPrompt }] };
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

  return runSseTurn<GeminiStreamChunk, GeminiState>({
    request,
    wireLabel: 'Gemini',
    configureUrl(url, tgt) {
      const cleanModel = tgt.model.trim().replace(/^models\//, '');
      const encodedModel = encodeURIComponent(cleanModel);
      const normalizedPath = url.pathname.replace(/\/+$/, '');
      if (!normalizedPath.endsWith(':streamGenerateContent')) {
        if (normalizedPath.endsWith('/models')) {
          url.pathname = `${normalizedPath}/${encodedModel}:streamGenerateContent`;
        } else if (normalizedPath.endsWith(`/models/${encodedModel}`)) {
          url.pathname = `${normalizedPath}:streamGenerateContent`;
        } else {
          url.pathname = `${normalizedPath}/models/${encodedModel}:streamGenerateContent`;
        }
      }
      url.searchParams.set('alt', 'sse');
    },
    headers,
    body,
    createState: () => ({ toolCallCount: 0 }),
    *onEvent(chunk, _sseEvent, state, acc, ctx) {
      if (chunk.error) {
        const errStatus = chunk.error.status ?? '';
        const retryable =
          errStatus === 'RESOURCE_EXHAUSTED' ||
          errStatus === 'UNAVAILABLE' ||
          errStatus === 'INTERNAL';
        throwProviderError(
          chunk.error.message ?? 'Gemini stream error',
          retryable,
          ctx.provider,
          ctx.secrets,
        );
      }

      if (chunk.usageMetadata) {
        const u = chunk.usageMetadata;
        const inputTokens = u.promptTokenCount ?? 0;
        const outputTokens = u.candidatesTokenCount ?? 0;
        yield acc.setUsage({
          inputTokens,
          outputTokens,
          totalTokens: u.totalTokenCount ?? inputTokens + outputTokens,
          ...(u.thoughtsTokenCount !== undefined
            ? { reasoningTokens: u.thoughtsTokenCount }
            : {}),
          ...(u.cachedContentTokenCount !== undefined
            ? { cachedInputTokens: u.cachedContentTokenCount }
            : {}),
        });
      }

      const candidate = chunk.candidates?.[0];
      if (!candidate) return undefined;
      if (candidate.finishReason) {
        state.rawFinishReason = candidate.finishReason;
      }

      for (const part of candidate.content?.parts ?? []) {
        if (typeof part.text === 'string' && part.text.length > 0) {
          const ev =
            part.thought === true
              ? acc.pushReasoning(part.text)
              : acc.pushText(part.text);
          if (ev) yield ev;
        } else if (part.functionCall) {
          const idx = state.toolCallCount++;
          const id = part.functionCall.id ?? `gemini_call_${idx}`;
          const name = part.functionCall.name ?? '';
          const argsJson = JSON.stringify(part.functionCall.args ?? {});
          yield* acc.emitCompleteToolCall(id, name, argsJson);
        }
      }
      return undefined;
    },
    onFinish(state, acc) {
      acc.setFinishReason(
        mapGeminiFinishReason(state.rawFinishReason, state.toolCallCount > 0),
      );
      return undefined;
    },
  });
}
