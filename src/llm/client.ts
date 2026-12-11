import { streamAnthropic } from './adapters/anthropic';
import { streamGemini } from './adapters/gemini';
import { streamMock } from './adapters/mock';
import { streamOpenAiChat } from './adapters/openai-chat';
import { streamOpenAiResponses } from './adapters/openai-responses';
import {
  LlmError,
  type LlmRequest,
  type LlmResponse,
  type LlmStreamEvent,
  type LlmWireProtocol,
} from './types';

type WireAdapter = (
  request: LlmRequest,
) => AsyncGenerator<LlmStreamEvent, LlmResponse, void>;

const ADAPTERS: Readonly<Record<LlmWireProtocol, WireAdapter>> = {
  'openai-chat': streamOpenAiChat,
  'openai-responses': streamOpenAiResponses,
  anthropic: streamAnthropic,
  gemini: streamGemini,
  mock: streamMock,
};

export function streamLlm(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const adapter = Object.hasOwn(ADAPTERS, request.target.wire)
    ? ADAPTERS[request.target.wire]
    : undefined;
  if (!adapter) {
    const unknownWire = String(request.target.wire);
    throw new LlmError(
      'INVALID_CONFIG',
      `Unsupported LLM wire protocol: ${unknownWire}`,
      {
        retryable: false,
        provider: request.target.providerId ?? unknownWire,
      },
    );
  }
  return adapter(request);
}

export async function completeLlm(request: LlmRequest): Promise<LlmResponse> {
  let finalResponse: LlmResponse | undefined;
  for await (const event of streamLlm(request)) {
    if (event.type === 'done') {
      finalResponse = event.response;
    }
  }
  if (!finalResponse) {
    throw new LlmError(
      'STREAM_PARSE_ERROR',
      'Stream completed without emitting a final response event',
      {
        retryable: false,
        provider: request.target.providerId ?? request.target.wire,
      },
    );
  }
  return finalResponse;
}

export interface LlmClient {
  stream: typeof streamLlm;
  complete: typeof completeLlm;
}

export function createLlmClient(): LlmClient {
  return {
    stream: streamLlm,
    complete: completeLlm,
  };
}
