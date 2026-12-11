import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  completeLlm,
  createLlmClient,
  LlmError,
  streamLlm,
  validateProviderUrl,
} from '../../src/llm/client';
import { collectEvents } from './fixtures';

describe('WS-3 unified client, mock adapter, and URL/secret guards', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('mock adapter: replays deterministic multi-turn tool calls and reasoning chunks without network calls', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const client = createLlmClient();
    const script = {
      turns: [
        {
          reasoningChunks: ['Step 1: ', 'locate button.'],
          toolCalls: [
            {
              id: 'mock_tc_1',
              name: 'click',
              argumentsChunks: ['{"ref":', '"f0_e9"}'],
            },
          ],
          usage: { inputTokens: 10, outputTokens: 8, totalTokens: 18 },
        },
        {
          textChunks: ['Done ', 'clicking.'],
          usage: { inputTokens: 20, outputTokens: 5, totalTokens: 25 },
        },
      ],
    };

    const turn1Events = await collectEvents(
      client.stream({
        target: { wire: 'mock', baseUrl: 'mock://local', model: 'mock-v1' },
        messages: [{ role: 'user', content: 'Click submit' }],
        mockScript: script,
      }),
    );

    const turn1Done = turn1Events.find((e) => e.type === 'done');
    expect(turn1Done?.type).toBe('done');
    if (turn1Done?.type === 'done') {
      expect(turn1Done.response.reasoning).toBe('Step 1: locate button.');
      expect(turn1Done.response.toolCalls).toEqual([
        { id: 'mock_tc_1', name: 'click', argumentsJson: '{"ref":"f0_e9"}' },
      ]);
      expect(turn1Done.response.finishReason).toBe('tool_calls');
    }

    const turn2 = await client.complete({
      target: { wire: 'mock', baseUrl: 'mock://local', model: 'mock-v1' },
      messages: [
        { role: 'user', content: 'Click submit' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'mock_tc_1',
              name: 'click',
              argumentsJson: '{"ref":"f0_e9"}',
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'mock_tc_1',
          toolName: 'click',
          content: 'clicked',
        },
      ],
      mockScript: script,
    });

    expect(turn2.text).toBe('Done clicking.');
    expect(turn2.finishReason).toBe('stop');
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('mock adapter: cancels mid-stream via AbortSignal', async () => {
    const controller = new AbortController();
    const chunks: string[] = [];

    await expect(
      (async () => {
        for await (const event of streamLlm({
          target: { wire: 'mock', baseUrl: 'mock://local', model: 'mock-v1' },
          messages: [{ role: 'user', content: 'Abort test' }],
          signal: controller.signal,
          mockScript: {
            turns: [
              {
                textChunks: ['first ', 'second ', 'third'],
                chunkDelayMs: 5,
              },
            ],
          },
        })) {
          if (event.type === 'text_delta') {
            chunks.push(event.text);
            controller.abort();
          }
        }
      })(),
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
    });

    expect(chunks).toEqual(['first ']);
  });

  it('rejects SSRF targets, non-loopback http://, and URL-param API keys before fetch()', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://[::ffff:169.254.169.254]/v1',
      'https://10.0.0.5/v1',
      'https://192.168.1.10/v1',
      'https://172.16.0.1/v1',
      'http://api.openai.com/v1',
      'file:///etc/passwd',
      'https://user:pass@api.openai.com/v1',
      'https://generativelanguage.googleapis.com/v1beta?key=AIzaLeakyParam123',
      'https://api.openai.com/v1?api_key=sk-leaky-param-123',
    ];

    for (const badUrl of blockedUrls) {
      expect(() => validateProviderUrl(badUrl)).toThrowError(LlmError);
      await expect(
        completeLlm({
          target: {
            wire: badUrl.includes('google') ? 'gemini' : 'openai-chat',
            baseUrl: badUrl,
            model: 'test-model',
            apiKey: 'sk-test-key',
          },
          messages: [{ role: 'user', content: 'hello' }],
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }

    expect(fetchSpy).not.toHaveBeenCalled();

    // Valid cloud HTTPS and loopback local model HTTP URLs pass validation
    expect(validateProviderUrl('https://api.openai.com/v1').hostname).toBe(
      'api.openai.com',
    );
    expect(validateProviderUrl('http://localhost:11434/v1').hostname).toBe(
      'localhost',
    );
    expect(validateProviderUrl('http://127.0.0.1:1234/v1').hostname).toBe(
      '127.0.0.1',
    );
    expect(validateProviderUrl('http://[::1]:8080/v1').hostname).toBe('[::1]');
  });

  it('rejects oversized SSE events and malformed SSE payloads as STREAM_PARSE_ERROR', async () => {
    globalThis.fetch = vi.fn(
      async () =>
        new Response('data: {not-valid-json}\n\n', {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-test',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'STREAM_PARSE_ERROR',
      retryable: false,
    });

    // Oversized SSE line (> 1 MiB maxBufferSize) triggers EventSourceParserStream ParseError
    const oversizedLine = `data: ${'x'.repeat(1024 * 1024 + 64)}`;
    globalThis.fetch = vi.fn(
      async () =>
        new Response(oversizedLine, {
          status: 200,
          headers: { 'content-type': 'text/event-stream' },
        }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-test',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'STREAM_PARSE_ERROR',
      retryable: false,
    });
  });

  it('rejects pre-aborted AbortSignal before calling fetch()', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const controller = new AbortController();
    controller.abort();

    await expect(
      completeLlm({
        target: {
          wire: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
          apiKey: 'AIzaTestKey123456',
        },
        messages: [{ role: 'user', content: 'hi' }],
        signal: controller.signal,
      }),
    ).rejects.toMatchObject({
      code: 'ABORTED',
      retryable: false,
    });

    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
