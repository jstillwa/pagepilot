import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeLlm, createLlmClient, streamLlm } from '../../src/llm/client';
import { isValidMockScript, LlmError } from '../../src/llm/types';
import { validateProviderUrl } from '../../src/llm/url-policy';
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

  it('rejects SSRF targets, public http://, and URL-param API keys while allowing user-configured LAN HTTP/HTTPS servers', async () => {
    const fetchSpy = vi.fn();
    globalThis.fetch = fetchSpy as typeof fetch;

    const blockedUrls = [
      'http://169.254.169.254/latest/meta-data/',
      'http://169.254.170.2/v2/credentials',
      'http://[::ffff:127.0.0.1]/v1',
      'https://[::ffff:127.0.0.1]/v1',
      'http://[::127.0.0.1]/v1',
      'http://[::ffff:7f00:1]/v1',
      'http://[::ffff:169.254.169.254]/v1',
      'http://[fd00:ec2::254]/latest/meta-data/',
      'https://[fd00:ec2::254]/latest/meta-data/',
      'http://metadata.google.internal/computeMetadata/v1/',
      'http://metadata.google.internal./computeMetadata/v1/',
      'https://metadata.google.internal/computeMetadata/v1/',
      'http://[fe80::1]/v1',
      'https://[ff02::1]/v1',
      'http://[2606:4700:4700::1111]/v1',
      'http://0.0.0.0:11434/v1',
      'http://0x7f000001:11434/v1',
      'http://2130706433:11434/v1',
      'http://api.openai.com/v1',
      'file:///etc/passwd',
      'chrome://settings',
      'javascript:alert(1)',
      'data:text/plain,hello',
      'https://user:pass@api.openai.com/v1',
      'https://generativelanguage.googleapis.com/v1beta?key=AIzaLeakyParam123',
      'https://api.openai.com/v1?api_key=sk-leaky-param-123',
      'https://api.example.com/v1?subscription-key=secretKey123456',
      'https://api.example.com/v1?my_custom_token=abc',
      'https://api.example.com/v1?custom=secretKey123456',
      'https://api.example.com/v1/secretKey123456',
      'https://secretKey123456.example.com/v1',
      'https://sub-secretkey123456.example.com/v1',
    ];

    for (const badUrl of blockedUrls) {
      expect(() => validateProviderUrl(badUrl, 'secretKey123456')).toThrowError(
        LlmError,
      );
      await expect(
        completeLlm({
          target: {
            wire: badUrl.includes('google') ? 'gemini' : 'openai-chat',
            baseUrl: badUrl,
            model: 'test-model',
            apiKey: 'secretKey123456',
          },
          messages: [{ role: 'user', content: 'hello' }],
        }),
      ).rejects.toMatchObject({
        code: 'INVALID_CONFIG',
        retryable: false,
      });
    }

    expect(fetchSpy).not.toHaveBeenCalled();

    // Valid cloud HTTPS, loopback, and user-configured LAN HTTP/HTTPS model servers succeed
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
    expect(validateProviderUrl('http://192.168.1.20:1234/v1').hostname).toBe(
      '192.168.1.20',
    );
    expect(validateProviderUrl('http://inference.lan:8080/v1').hostname).toBe(
      'inference.lan',
    );
    expect(validateProviderUrl('http://10.0.0.5:8080/v1').hostname).toBe(
      '10.0.0.5',
    );
    expect(validateProviderUrl('https://172.16.0.10:8443/v1').hostname).toBe(
      '172.16.0.10',
    );
    expect(
      validateProviderUrl('https://[2606:4700:4700::1111]/v1').hostname,
    ).toBe('[2606:4700:4700::1111]');
    expect(validateProviderUrl('http://[fd12:3456::1]:11434/v1').hostname).toBe(
      '[fd12:3456::1]',
    );
  });

  it('scrubs short apiKeys (e.g. "abc", "ab") and custom credential header values from all LlmError messages', async () => {
    // Short 3-char apiKey echoed in HTTP 401
    globalThis.fetch = vi.fn(
      async () => new Response('Invalid API key Bearer abc', { status: 401 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'abc',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('AUTH_ERROR');
      expect(llmErr.message).not.toContain('abc');
      return true;
    });

    // Very short 2-char apiKey echoed in HTTP 401
    globalThis.fetch = vi.fn(
      async () => new Response('Rejected key xy', { status: 401 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'xy',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('AUTH_ERROR');
      expect(llmErr.message).not.toContain('xy');
      return true;
    });

    // Custom credential header (e.g. api-key) echoed in HTTP 401
    const customCred = 'azkey98765432100000000000000000000';
    globalThis.fetch = vi.fn(
      async () =>
        new Response(`Header api-key ${customCred} invalid`, { status: 401 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-responses',
          baseUrl: 'https://my-resource.openai.azure.com/openai/v1',
          model: 'gpt-5-mini',
          headers: { 'api-key': customCred },
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('AUTH_ERROR');
      expect(llmErr.message).not.toContain(customCred);
      return true;
    });
  });

  it('bounds non-2xx error body reading to 16 KiB and cancels the remaining stream', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const chunk = new Uint8Array(4096).fill(65); // 4 KiB 'A'

    const largeBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 1024) {
          controller.close();
          return;
        }
        controller.enqueue(chunk);
      },
      cancel() {
        cancelled = true;
      },
    });

    globalThis.fetch = vi.fn(
      async () => new Response(largeBody, { status: 503 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-test-bounded-err',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      retryable: true,
      status: 503,
    });

    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(5);
  });

  it('enforces per-turn maxOutputBytes aggregate decoded stream cap across multiple small SSE deltas', async () => {
    const chunkLine =
      'data: {"choices":[{"delta":{"content":"0123456789"}}]}\n\n';
    const ssePayload = chunkLine.repeat(20); // 200 decoded bytes across 20 small events

    globalThis.fetch = vi.fn(
      async () =>
        new Response(ssePayload, {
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
          apiKey: 'sk-test-cap',
        },
        messages: [{ role: 'user', content: 'hi' }],
        maxOutputBytes: 64,
      }),
    ).rejects.toMatchObject({
      code: 'STREAM_PARSE_ERROR',
      retryable: false,
    });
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

  it('rejects SSE comment-flood DoS via pre-decoder raw byte cap and cancels the response stream', async () => {
    let chunksPulled = 0;
    let cancelled = false;
    const commentBlock = new TextEncoder().encode(
      ': keepalive\n\n'.repeat(5000),
    ); // ~65 KiB per chunk

    const floodBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        chunksPulled += 1;
        if (chunksPulled > 512) {
          controller.close();
          return;
        }
        controller.enqueue(commentBlock);
      },
      cancel() {
        cancelled = true;
      },
    });

    globalThis.fetch = vi.fn(
      async () =>
        new Response(floodBody, {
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
          apiKey: 'sk-test-flood',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'STREAM_PARSE_ERROR',
      retryable: false,
    });

    expect(cancelled).toBe(true);
    expect(chunksPulled).toBeLessThanOrEqual(270);
  });

  it('enforces maxOutputBytes parity on mock adapter and validates MockScript structurally', async () => {
    expect(isValidMockScript(null)).toBe(false);
    expect(isValidMockScript({ turns: [] })).toBe(false);
    expect(isValidMockScript({ turns: [null] })).toBe(false);
    expect(isValidMockScript({ turns: [{ text: 123 }] })).toBe(false);
    expect(isValidMockScript({ turns: [{ toolCalls: [{ name: '' }] }] })).toBe(
      false,
    );
    expect(
      isValidMockScript({
        turns: [
          {
            reasoning: 'Step',
            toolCalls: [{ id: 't1', name: 'read_page', arguments: {} }],
            finishReason: 'tool_calls',
          },
        ],
      }),
    ).toBe(true);

    await expect(
      completeLlm({
        target: { wire: 'mock', baseUrl: 'mock://local', model: 'mock-v1' },
        messages: [{ role: 'user', content: 'cap test' }],
        maxOutputBytes: 12,
        mockScript: {
          turns: [{ textChunks: ['01234567', '89abcdef'] }],
        },
      }),
    ).rejects.toMatchObject({
      code: 'STREAM_PARSE_ERROR',
      retryable: false,
    });
  });
});
