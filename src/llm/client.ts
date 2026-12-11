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
} from './types';

export { streamAnthropic } from './adapters/anthropic';
export { streamGemini } from './adapters/gemini';
export { streamMock } from './adapters/mock';
export { streamOpenAiChat } from './adapters/openai-chat';
export { streamOpenAiResponses } from './adapters/openai-responses';
export * from './types';

export function streamLlm(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  switch (request.target.wire) {
    case 'openai-chat':
      return streamOpenAiChat(request);
    case 'openai-responses':
      return streamOpenAiResponses(request);
    case 'anthropic':
      return streamAnthropic(request);
    case 'gemini':
      return streamGemini(request);
    case 'mock':
      return streamMock(request);
    default: {
      const unknownWire: string = String(request.target.wire);
      throw new LlmError(
        'INVALID_CONFIG',
        `Unsupported LLM wire protocol: ${unknownWire}`,
        {
          retryable: false,
          provider: request.target.providerId ?? unknownWire,
        },
      );
    }
  }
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
