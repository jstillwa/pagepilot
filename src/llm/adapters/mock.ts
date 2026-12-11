import { createTurnAccumulator } from '../sse-adapter';
import { createAbortedError, throwIfAborted } from '../sse-transport';
import {
  LlmError,
  type LlmRequest,
  type LlmResponse,
  type LlmStreamEvent,
  type MockTurnScript,
} from '../types';

async function waitAbortable(
  ms: number,
  signal: AbortSignal | undefined,
  provider: string,
): Promise<void> {
  throwIfAborted(signal, provider);
  if (ms <= 0) return;
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortedError(provider));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function splitTextIntoChunks(text: string, chunkSize = 16): string[] {
  if (!text) return [];
  const chunks: string[] = [];
  for (let i = 0; i < text.length; i += chunkSize) {
    chunks.push(text.slice(i, i + chunkSize));
  }
  return chunks;
}

function buildDefaultDemoTurn(request: LlmRequest): MockTurnScript {
  const lastMsg = request.messages.at(-1);
  if (lastMsg?.role === 'tool') {
    return {
      reasoning: 'Summarizing observed tool output in mock demo mode.',
      text: `Mock demo completed after running "${lastMsg.toolName}".`,
      finishReason: 'stop',
      usage: { inputTokens: 42, outputTokens: 16, totalTokens: 58 },
    };
  }

  const hasAssistantTurn = request.messages.some((m) => m.role === 'assistant');
  const hasReadPage = request.tools?.some((t) => t.name === 'read_page');

  if (!hasAssistantTurn && hasReadPage) {
    return {
      reasoning: 'Inspecting the active page via read_page first.',
      toolCalls: [{ id: 'mock_call_0', name: 'read_page', arguments: {} }],
      finishReason: 'tool_calls',
      usage: { inputTokens: 32, outputTokens: 14, totalTokens: 46 },
    };
  }

  const userPreview =
    lastMsg?.role === 'user' && typeof lastMsg.content === 'string'
      ? lastMsg.content.slice(0, 80)
      : 'request';
  return {
    text: `Mock response for: ${userPreview}`,
    finishReason: 'stop',
    usage: { inputTokens: 20, outputTokens: 12, totalTokens: 32 },
  };
}

function selectTurnScript(request: LlmRequest): MockTurnScript {
  const script = request.mockScript;
  if (!script || script.turns.length === 0) {
    return buildDefaultDemoTurn(request);
  }
  const assistantTurnCount = request.messages.filter(
    (m) => m.role === 'assistant',
  ).length;
  const idx = Math.min(assistantTurnCount, script.turns.length - 1);
  return script.turns[idx] ?? buildDefaultDemoTurn(request);
}

export async function* streamMock(
  request: LlmRequest,
): AsyncGenerator<LlmStreamEvent, LlmResponse, void> {
  const provider = request.target.providerId ?? 'mock';
  throwIfAborted(request.signal, provider);

  const turn = selectTurnScript(request);
  const delayMs = turn.chunkDelayMs ?? 0;

  if (turn.error) {
    throw new LlmError(turn.error.code, turn.error.message, {
      retryable: turn.error.retryable ?? false,
      status: turn.error.status,
      provider,
      remediationHint: turn.error.remediationHint,
      retryAfterMs: turn.error.retryAfterMs,
    });
  }

  const acc = createTurnAccumulator(request.maxOutputBytes, provider);

  const reasoningChunks =
    turn.reasoningChunks ?? splitTextIntoChunks(turn.reasoning ?? '');
  for (const chunk of reasoningChunks) {
    await waitAbortable(delayMs, request.signal, provider);
    const ev = acc.pushReasoning(chunk);
    if (ev) yield ev;
  }

  const textChunks = turn.textChunks ?? splitTextIntoChunks(turn.text ?? '');
  for (const chunk of textChunks) {
    await waitAbortable(delayMs, request.signal, provider);
    const ev = acc.pushText(chunk);
    if (ev) yield ev;
  }

  const scriptedToolCalls = turn.toolCalls ?? [];
  for (let i = 0; i < scriptedToolCalls.length; i++) {
    const tc = scriptedToolCalls[i];
    if (!tc) continue;
    await waitAbortable(delayMs, request.signal, provider);

    const id = tc.id ?? `mock_call_${i}`;
    yield { type: 'tool_call_start', index: i, id, name: tc.name };

    const argChunks =
      tc.argumentsChunks ??
      splitTextIntoChunks(
        typeof tc.arguments === 'string'
          ? tc.arguments
          : JSON.stringify(tc.arguments ?? {}),
      );

    let accumulatedArgs = '';
    for (const argChunk of argChunks) {
      await waitAbortable(delayMs, request.signal, provider);
      if (argChunk.length > 0) {
        acc.consumeToolArgs(argChunk);
        accumulatedArgs += argChunk;
        yield {
          type: 'tool_call_delta',
          index: i,
          id,
          argumentsDelta: argChunk,
        };
      }
    }

    yield acc.recordToolCallDone(i, id, tc.name, accumulatedArgs);
  }

  if (turn.usage) {
    yield acc.setUsage(turn.usage);
  }
  if (turn.finishReason) {
    acc.setFinishReason(turn.finishReason);
  }

  const { event, response } = acc.finalize();
  yield event;
  return response;
}
