import { afterEach, describe, expect, it, vi } from 'vitest';
import { completeLlm, streamLlm } from '../../src/llm/client';
import {
  LlmError,
  type LlmMessage,
  type LlmToolDefinition,
} from '../../src/llm/types';
import {
  collectEvents,
  createChunkedSseResponse,
  createControlledSseResponse,
} from './fixtures';

const SAMPLE_TOOLS: LlmToolDefinition[] = [
  {
    name: 'click',
    description: 'Click an element by ref',
    parameters: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
      },
      required: ['ref'],
    },
  },
];

const VISION_MESSAGES: LlmMessage[] = [
  { role: 'system', content: 'You are a browser agent.' },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Inspect this screenshot.' },
      {
        type: 'image',
        mediaType: 'image/png',
        data: 'data:image/png;base64,iVBORw0KGgo=',
        detail: 'high',
      },
    ],
  },
];

describe('WS-3 4-wire SSE adapters', () => {
  const originalFetch = globalThis.fetch;

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.restoreAllMocks();
  });

  it('openai-chat: handles arbitrary byte/UTF-8 SSE splits, reasoning, incremental tool JSON, and usage', async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"reasoning_content":"Thinking… "}}]}\n\n',
      'data: {"choices":[{"delta":{"content":"Clicking 👋"}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","type":"function","function":{"name":"click","arguments":""}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"ref\\":"}}]}}]}\n\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"f0_e1\\"}"}}]}}]}\n\n',
      'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\n\n',
      'data: {"choices":[],"usage":{"prompt_tokens":120,"completion_tokens":45,"total_tokens":165,"completion_tokens_details":{"reasoning_tokens":12}}}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;

    globalThis.fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      // Split into tiny 7-byte chunks to split UTF-8 bytes, SSE frames, and JSON mid-token
      return createChunkedSseResponse(
        ssePayload,
        Array.from({ length: 120 }, () => 7),
      );
    }) as typeof fetch;

    const events = await collectEvents(
      streamLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1/',
          model: 'gpt-5-mini',
          apiKey: 'sk-test-secret-12345',
        },
        messages: VISION_MESSAGES,
        tools: SAMPLE_TOOLS,
        temperature: 0.2,
      }),
    );

    expect(capturedUrl).toBe('https://api.openai.com/v1/chat/completions');
    expect(capturedInit?.redirect).toBe('error');

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers.Authorization).toBe('Bearer sk-test-secret-12345');

    const sentBody = JSON.parse(String(capturedInit?.body)) as {
      messages: Array<{ role: string; content: unknown }>;
    };
    expect(sentBody.messages[1]?.content).toEqual([
      { type: 'text', text: 'Inspect this screenshot.' },
      {
        type: 'image_url',
        image_url: {
          url: 'data:image/png;base64,iVBORw0KGgo=',
          detail: 'high',
        },
      },
    ]);

    const done = events.find((e) => e.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response).toEqual({
        text: 'Clicking 👋',
        reasoning: 'Thinking… ',
        toolCalls: [
          {
            id: 'call_1',
            name: 'click',
            argumentsJson: '{"ref":"f0_e1"}',
          },
        ],
        finishReason: 'tool_calls',
        usage: {
          inputTokens: 120,
          outputTokens: 45,
          totalTokens: 165,
          reasoningTokens: 12,
        },
      });
    }
  });

  it('openai-responses: parses reasoning items, output text, incremental function_call items, and vision input_image', async () => {
    const ssePayload = [
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":0,"item":{"id":"rs_1","type":"reasoning"}}\n\n',
      'event: response.reasoning_summary_text.delta\ndata: {"type":"response.reasoning_summary_text.delta","item_id":"rs_1","output_index":0,"delta":"Need to click."}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"rs_1","type":"reasoning","summary":[{"type":"summary_text","text":"Need to click."}]}}\n\n',
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"Working on it."}\n\n',
      'event: response.output_item.added\ndata: {"type":"response.output_item.added","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_resp_1","name":"click","arguments":""}}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"{\\"ref\\":\\""}\n\n',
      'event: response.function_call_arguments.delta\ndata: {"type":"response.function_call_arguments.delta","item_id":"fc_1","output_index":1,"delta":"f0_e2\\"}"}\n\n',
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":1,"item":{"id":"fc_1","type":"function_call","call_id":"call_resp_1","name":"click","arguments":"{\\"ref\\":\\"f0_e2\\"}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed","usage":{"input_tokens":80,"output_tokens":30,"total_tokens":110,"output_tokens_details":{"reasoning_tokens":10}}}}\n\n',
    ].join('');

    let capturedUrl = '';
    let capturedBody = '';
    globalThis.fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedBody = String(init?.body);
      return createChunkedSseResponse(ssePayload, [19, 23, 13, 31, 17, 29]);
    }) as typeof fetch;

    const response = await completeLlm({
      target: {
        wire: 'openai-responses',
        baseUrl: 'https://api.openai.com/v1',
        model: 'o4-mini',
        apiKey: 'sk-resp-secret-999',
      },
      messages: [
        ...VISION_MESSAGES,
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            { id: 'prev_1', name: 'click', argumentsJson: '{"ref":"f0_e0"}' },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'prev_1',
          toolName: 'click',
          content: '{"effect":"changed"}',
        },
      ],
      tools: SAMPLE_TOOLS,
    });

    expect(capturedUrl).toBe('https://api.openai.com/v1/responses');
    const parsedBody = JSON.parse(capturedBody) as {
      instructions: string;
      input: Array<Record<string, unknown>>;
    };
    expect(parsedBody.instructions).toBe('You are a browser agent.');
    expect(parsedBody.input[0]).toEqual({
      role: 'user',
      content: [
        { type: 'input_text', text: 'Inspect this screenshot.' },
        {
          type: 'input_image',
          image_url: 'data:image/png;base64,iVBORw0KGgo=',
          detail: 'high',
        },
      ],
    });
    expect(parsedBody.input[1]).toEqual({
      type: 'function_call',
      call_id: 'prev_1',
      name: 'click',
      arguments: '{"ref":"f0_e0"}',
    });
    expect(parsedBody.input[2]).toEqual({
      type: 'function_call_output',
      call_id: 'prev_1',
      output: '{"effect":"changed"}',
    });

    expect(response).toEqual({
      text: 'Working on it.',
      reasoning: 'Need to click.',
      toolCalls: [
        {
          id: 'call_resp_1',
          name: 'click',
          argumentsJson: '{"ref":"f0_e2"}',
        },
      ],
      finishReason: 'tool_calls',
      usage: {
        inputTokens: 80,
        outputTokens: 30,
        totalTokens: 110,
        reasoningTokens: 10,
      },
    });
  });

  it('anthropic: sends browser-access header, parses thinking/text/tool_use blocks, and merges user+tool turns', async () => {
    const ssePayload = [
      'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":50,"cache_read_input_tokens":12}}}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"Checking DOM."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Clicking now."}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
      'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"click","input":{}}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"ref\\":\\""}}\n\n',
      'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"f0_e3\\"}"}}\n\n',
      'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"},"usage":{"output_tokens":25}}\n\n',
      'event: message_stop\ndata: {"type":"message_stop"}\n\n',
    ].join('');

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return createChunkedSseResponse(ssePayload, [11, 29, 17, 37, 13]);
    }) as typeof fetch;

    const response = await completeLlm({
      target: {
        wire: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
        apiKey: 'sk-ant-secret-abcdef',
      },
      messages: [
        ...VISION_MESSAGES,
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'toolu_prev',
              name: 'click',
              argumentsJson: '{"ref":"f0_e0"}',
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'toolu_prev',
          toolName: 'click',
          content: 'ok',
        },
        {
          role: 'user',
          content: 'Continue.',
        },
      ],
      tools: SAMPLE_TOOLS,
    });

    expect(capturedUrl).toBe('https://api.anthropic.com/v1/messages');
    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['anthropic-dangerous-direct-browser-access']).toBe('true');
    expect(headers['anthropic-version']).toBe('2023-06-01');
    expect(headers['x-api-key']).toBe('sk-ant-secret-abcdef');

    const sentBody = JSON.parse(String(capturedInit?.body)) as {
      system: string;
      messages: Array<{
        role: string;
        content: Array<Record<string, unknown>>;
      }>;
    };
    expect(sentBody.system).toBe('You are a browser agent.');
    expect(sentBody.messages[0]?.content[1]).toEqual({
      type: 'image',
      source: {
        type: 'base64',
        media_type: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    });
    // Consecutive tool_result + user text merged into single alternating user message
    expect(sentBody.messages[2]?.role).toBe('user');
    expect(sentBody.messages[2]?.content).toEqual([
      { type: 'tool_result', tool_use_id: 'toolu_prev', content: 'ok' },
      { type: 'text', text: 'Continue.' },
    ]);

    expect(response).toEqual({
      text: 'Clicking now.',
      reasoning: 'Checking DOM.',
      toolCalls: [
        {
          id: 'toolu_1',
          name: 'click',
          argumentsJson: '{"ref":"f0_e3"}',
        },
      ],
      finishReason: 'tool_calls',
      usage: {
        inputTokens: 50,
        outputTokens: 25,
        totalTokens: 75,
        cachedInputTokens: 12,
      },
    });
  });

  it('gemini: sends x-goog-api-key header, NEVER ?key= URL param, and parses thought + functionCall + vision', async () => {
    const ssePayload = [
      'data: {"candidates":[{"content":{"parts":[{"thought":true,"text":"Planning click"},{"text":"Proceeding."}]}}]}\n\n',
      'data: {"candidates":[{"content":{"parts":[{"functionCall":{"name":"click","args":{"ref":"f0_e4"}}}]},"finishReason":"STOP"}],"usageMetadata":{"promptTokenCount":40,"candidatesTokenCount":18,"totalTokenCount":58,"thoughtsTokenCount":6}}\n\n',
    ].join('');

    let capturedUrl = '';
    let capturedInit: RequestInit | undefined;
    globalThis.fetch = vi.fn(async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return createChunkedSseResponse(ssePayload, [25, 19, 41]);
    }) as typeof fetch;

    const response = await completeLlm({
      target: {
        wire: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
        model: 'models/gemini-2.5-flash',
        apiKey: 'AIzaSyFakeKeyValue1234567890',
      },
      messages: [
        ...VISION_MESSAGES,
        {
          role: 'assistant',
          content: '',
          toolCalls: [
            {
              id: 'gemini_call_0',
              name: 'click',
              argumentsJson: '{"ref":"f0_e0"}',
            },
          ],
        },
        {
          role: 'tool',
          toolCallId: 'gemini_call_0',
          toolName: 'click',
          content: '{"ok":true}',
        },
      ],
      tools: SAMPLE_TOOLS,
    });

    expect(capturedUrl).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse',
    );
    expect(capturedUrl).not.toContain('key=');
    expect(capturedUrl).not.toContain('AIzaSyFakeKeyValue1234567890');

    const headers = capturedInit?.headers as Record<string, string>;
    expect(headers['x-goog-api-key']).toBe('AIzaSyFakeKeyValue1234567890');

    const sentBody = JSON.parse(String(capturedInit?.body)) as {
      systemInstruction: { parts: Array<{ text: string }> };
      contents: Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    };
    expect(sentBody.systemInstruction.parts[0]?.text).toBe(
      'You are a browser agent.',
    );
    expect(sentBody.contents[0]?.parts[1]).toEqual({
      inlineData: {
        mimeType: 'image/png',
        data: 'iVBORw0KGgo=',
      },
    });
    expect(sentBody.contents[2]).toEqual({
      role: 'user',
      parts: [
        {
          functionResponse: {
            name: 'click',
            response: { ok: true },
          },
        },
      ],
    });

    expect(response).toEqual({
      text: 'Proceeding.',
      reasoning: 'Planning click',
      toolCalls: [
        {
          id: 'gemini_call_0',
          name: 'click',
          argumentsJson: '{"ref":"f0_e4"}',
        },
      ],
      finishReason: 'tool_calls',
      usage: {
        inputTokens: 40,
        outputTokens: 18,
        totalTokens: 58,
        reasoningTokens: 6,
      },
    });
  });

  it('supports mid-stream AbortSignal cancellation across SSE streams', async () => {
    const controller = new AbortController();
    const { response, push } = createControlledSseResponse(() => {
      push('data: {"choices":[{"delta":{"content":"Hello "}}]}\n\n');
    });

    globalThis.fetch = vi.fn(async () => response) as typeof fetch;

    const received: string[] = [];
    await expect(
      (async () => {
        for await (const event of streamLlm({
          target: {
            wire: 'openai-chat',
            baseUrl: 'https://api.openai.com/v1',
            model: 'gpt-5-mini',
            apiKey: 'sk-test-abort',
          },
          messages: [{ role: 'user', content: 'Stream something' }],
          signal: controller.signal,
        })) {
          if (event.type === 'text_delta') {
            received.push(event.text);
            controller.abort();
          }
        }
      })(),
    ).rejects.toMatchObject({
      name: 'LlmError',
      code: 'ABORTED',
      retryable: false,
    });

    expect(received).toEqual(['Hello ']);
  });

  it('aborts with LlmError(ABORTED) and zero done events when AbortSignal fires asynchronously while reader.read() is pending', async () => {
    const controller = new AbortController();
    const { response, push } = createControlledSseResponse(() => {
      push('data: {"choices":[{"delta":{"content":"Partial "}}]}\n\n');
    });

    globalThis.fetch = vi.fn(async () => response) as typeof fetch;

    const eventTypes: string[] = [];
    const receivedText: string[] = [];

    const streamPromise = (async () => {
      for await (const event of streamLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-test-async-abort',
        },
        messages: [{ role: 'user', content: 'Slow stream' }],
        signal: controller.signal,
      })) {
        eventTypes.push(event.type);
        if (event.type === 'text_delta') {
          receivedText.push(event.text);
          // Fire abort asynchronously after consumer loops back into blocked reader.read()
          setTimeout(() => controller.abort(), 15);
        }
      }
    })();

    await expect(streamPromise).rejects.toMatchObject({
      name: 'LlmError',
      code: 'ABORTED',
      retryable: false,
    });
    expect(receivedText).toEqual(['Partial ']);
    expect(eventTypes).not.toContain('done');
  });

  it('maps HTTP 401/403/429/5xx errors with retryability, Retry-After, secret redaction, and Ollama 403 hint', async () => {
    // 401 fatal + secret redaction
    globalThis.fetch = vi.fn(
      async () =>
        new Response('Invalid API key sk-secret-leak-999999 provided', {
          status: 401,
        }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-secret-leak-999999',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      expect(err).toBeInstanceOf(LlmError);
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('AUTH_ERROR');
      expect(llmErr.retryable).toBe(false);
      expect(llmErr.status).toBe(401);
      expect(llmErr.message).not.toContain('sk-secret-leak-999999');
      return true;
    });

    // 403 Ollama/llama.cpp local remediation hint
    globalThis.fetch = vi.fn(
      async () => new Response('Forbidden', { status: 403 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'http://localhost:11434/v1',
          model: 'qwen2.5:7b',
          providerId: 'ollama',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('FORBIDDEN');
      expect(llmErr.retryable).toBe(false);
      expect(llmErr.remediationHint).toContain('OLLAMA_ORIGINS');
      return true;
    });

    // 429 retryable + Retry-After header
    globalThis.fetch = vi.fn(
      async () =>
        new Response('Rate limit exceeded', {
          status: 429,
          headers: { 'retry-after': '12' },
        }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-test-12345',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'RATE_LIMITED',
      retryable: true,
      status: 429,
      retryAfterMs: 12000,
    });

    // 503 retryable
    globalThis.fetch = vi.fn(
      async () => new Response('Service Unavailable', { status: 503 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'gemini',
          baseUrl: 'https://generativelanguage.googleapis.com/v1beta',
          model: 'gemini-2.5-flash',
          apiKey: 'AIzaSyTestKey1234567890',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toMatchObject({
      code: 'SERVER_ERROR',
      retryable: true,
      status: 503,
    });

    // 403 llama.cpp local remediation hint vs cloud 403 without local hint
    globalThis.fetch = vi.fn(
      async () => new Response('Origin denied', { status: 403 }),
    ) as typeof fetch;

    await expect(
      completeLlm({
        target: {
          wire: 'openai-chat',
          baseUrl: 'http://127.0.0.1:8080/v1',
          model: 'qwen-local',
          providerId: 'llama.cpp',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('FORBIDDEN');
      expect(llmErr.remediationHint).toContain('llama.cpp');
      return true;
    });

    await expect(
      completeLlm({
        target: {
          wire: 'anthropic',
          baseUrl: 'https://api.anthropic.com',
          model: 'claude-sonnet-4-5',
          apiKey: 'sk-ant-cloud-12345',
        },
        messages: [{ role: 'user', content: 'hi' }],
      }),
    ).rejects.toSatisfy((err: unknown) => {
      const llmErr = err as LlmError;
      expect(llmErr.code).toBe('FORBIDDEN');
      expect(llmErr.remediationHint).toBeUndefined();
      return true;
    });
  });

  it('openai-chat: handles interleaved parallel tool calls, CRLF SSE delimiters, and zero-arg normalization', async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"read_page","arguments":""}},{"index":1,"id":"call_b","type":"function","function":{"name":"click","arguments":"{\\"ref\\":"}}]}}]}\r\n\r\n',
      'data: {"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"\\"f0_e5\\"}"}}]}}]}\r\n\r\n',
      'data: {"choices":[{"finish_reason":"tool_calls","delta":{}}]}\r\n\r\n',
      'data: [DONE]\r\n\r\n',
    ].join('');

    globalThis.fetch = vi.fn(async () =>
      createChunkedSseResponse(ssePayload, [15, 16, 17, 18, 19]),
    ) as typeof fetch;

    const response = await completeLlm({
      target: {
        wire: 'openai-chat',
        baseUrl: 'https://openrouter.ai/api/v1',
        model: 'openai/gpt-5-mini',
        apiKey: 'sk-or-test-key',
      },
      messages: [{ role: 'user', content: 'Read and click' }],
    });

    expect(response.toolCalls).toEqual([
      { id: 'call_a', name: 'read_page', argumentsJson: '{}' },
      { id: 'call_b', name: 'click', argumentsJson: '{"ref":"f0_e5"}' },
    ]);
    expect(response.finishReason).toBe('tool_calls');
  });

  it('openai-responses: handles output_item.done for function_call with no prior added/delta event', async () => {
    const ssePayload = [
      'event: response.output_item.done\ndata: {"type":"response.output_item.done","output_index":0,"item":{"id":"fc_direct","type":"function_call","call_id":"call_direct_1","name":"click","arguments":"{\\"ref\\":\\"f0_e8\\"}"}}\n\n',
      'event: response.completed\ndata: {"type":"response.completed","response":{"status":"completed"}}\n\n',
    ].join('');

    globalThis.fetch = vi.fn(async () =>
      createChunkedSseResponse(ssePayload, [32, 64]),
    ) as typeof fetch;

    const events = await collectEvents(
      streamLlm({
        target: {
          wire: 'openai-responses',
          baseUrl: 'https://api.openai.com/v1',
          model: 'gpt-5-mini',
          apiKey: 'sk-resp-direct',
        },
        messages: [{ role: 'user', content: 'Click' }],
      }),
    );

    const done = events.find((e) => e.type === 'done');
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.toolCalls).toEqual([
        {
          id: 'call_direct_1',
          name: 'click',
          argumentsJson: '{"ref":"f0_e8"}',
        },
      ]);
    }
  });

  it('anthropic: preserves fallbackInput on post-loop flush if stream closes before content_block_stop', async () => {
    const ssePayload = [
      'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"toolu_fb","name":"click","input":{"ref":"f0_e7"}}}\n\n',
      'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}\n\n',
    ].join('');

    globalThis.fetch = vi.fn(async () =>
      createChunkedSseResponse(ssePayload, [24, 24]),
    ) as typeof fetch;

    const response = await completeLlm({
      target: {
        wire: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        model: 'claude-sonnet-4-5',
        apiKey: 'sk-ant-fallback',
      },
      messages: [{ role: 'user', content: 'Click' }],
    });

    expect(response.toolCalls).toEqual([
      { id: 'toolu_fb', name: 'click', argumentsJson: '{"ref":"f0_e7"}' },
    ]);
  });

  it('uses case-insensitive header checks to avoid Azure dual-auth leakage', async () => {
    const ssePayload = [
      'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
      'data: [DONE]\n\n',
    ].join('');

    let capturedHeaders: Record<string, string> | undefined;
    globalThis.fetch = vi.fn(async (_input, init) => {
      capturedHeaders = init?.headers as Record<string, string>;
      return createChunkedSseResponse(ssePayload, [128]);
    }) as typeof fetch;

    await completeLlm({
      target: {
        wire: 'openai-chat',
        baseUrl: 'https://my-resource.openai.azure.com/openai/v1',
        model: 'gpt-4.1',
        apiKey: 'az-secret-12345',
        headers: { 'Api-Key': 'az-secret-12345' },
      },
      messages: [{ role: 'user', content: 'hi' }],
    });

    expect(capturedHeaders?.['Api-Key']).toBe('az-secret-12345');
    expect(capturedHeaders?.Authorization).toBeUndefined();
    expect(capturedHeaders?.authorization).toBeUndefined();
  });

  it('rejects non-object SSE JSON payloads like data: null with STREAM_PARSE_ERROR instead of TypeError', async () => {
    for (const payload of [
      'data: null\n\n',
      'data: []\n\n',
      'data: "hello"\n\n',
    ]) {
      globalThis.fetch = vi.fn(
        async () =>
          new Response(payload, {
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
            apiKey: 'sk-test-non-obj',
          },
          messages: [{ role: 'user', content: 'hi' }],
        }),
      ).rejects.toMatchObject({
        name: 'LlmError',
        code: 'STREAM_PARSE_ERROR',
        retryable: false,
      });
    }
  });
});
