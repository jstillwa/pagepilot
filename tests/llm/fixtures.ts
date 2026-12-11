import type { LlmStreamEvent } from '../../src/llm/types';

export function createChunkedSseResponse(
  rawSse: string,
  chunkSizes: number[],
  init: ResponseInit = {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  },
): Response {
  const bytes = new TextEncoder().encode(rawSse);
  let offset = 0;
  let sizeIdx = 0;

  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      const nextSize = chunkSizes[sizeIdx] ?? bytes.length - offset;
      sizeIdx += 1;
      const end = Math.min(bytes.length, offset + Math.max(1, nextSize));
      controller.enqueue(bytes.slice(offset, end));
      offset = end;
    },
  });

  return new Response(stream, init);
}

export function createControlledSseResponse(onFirstPull?: () => void): {
  response: Response;
  push: (text: string) => void;
  close: () => void;
} {
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const encoder = new TextEncoder();
  let pulledOnce = false;

  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
    },
    pull() {
      if (!pulledOnce) {
        pulledOnce = true;
        onFirstPull?.();
      }
    },
  });

  return {
    response: new Response(stream, {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
    }),
    push(text: string) {
      controllerRef?.enqueue(encoder.encode(text));
    },
    close() {
      controllerRef?.close();
    },
  };
}

export async function collectEvents(
  iterable: AsyncIterable<LlmStreamEvent>,
): Promise<LlmStreamEvent[]> {
  const events: LlmStreamEvent[] = [];
  for await (const event of iterable) {
    events.push(event);
  }
  return events;
}
