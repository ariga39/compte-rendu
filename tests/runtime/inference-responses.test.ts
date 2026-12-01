/// <reference types="@cloudflare/vitest-pool-workers/types" />

import { describe, expect, it } from 'vitest';
import { MAX_RESPONSES_TERMINAL_BYTES } from '../../apps/inference-worker/src/responses';
import { responsesSecondTurnFixture } from '../fixtures/responses-second-turn';
import { responsesMultipartToolOutputFixture } from '../fixtures/responses-multipart';

import {
  control,
  d1Now,
  issueGrant,
  post,
  runtime,
  upstreamState,
} from './inference-protocol-helpers';

const questions = {
  responses: {
    routeId: 'sol-review',
    upstreamModel: 'gpt-sol-native',
    providerSlug: 'responses-provider',
    credentialAlias: 'openai-byok',
    profile: 'responses',
  },
  chat: {
    routeId: 'deepseek-review',
    upstreamModel: 'deepseek-native',
    providerSlug: 'review-provider',
    credentialAlias: 'review-alias',
  },
} as const;

const responsesPath = (routeId: string) => `/v1/routes/${routeId}/responses`;
const chatPath = (routeId: string) => `/v1/routes/${routeId}/chat/completions`;

const postResponses = (
  token: string,
  body: Record<string, unknown>,
  routeId: string = questions.responses.routeId,
) => post(token, responsesPath(routeId), body);

const drainUntilFailure = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
  const chunks: Uint8Array[] = [];
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      chunks.push(next.value);
    }
  } catch {
    // Expected: the relay sanitizes the stream failure.
  }
  const length = chunks.reduce((total, chunk) => total + chunk.byteLength, 0);
  const bytes = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(bytes);
};

const readUntilFailure = async (response: Response) =>
  drainUntilFailure(response.body!.getReader());

const responsesBody = () => ({
  model: questions.responses.upstreamModel,
  instructions: 'Review this change',
  input: [
    {
      role: 'user',
      content: [{ type: 'input_text', text: 'Review this change' }],
    },
    {
      type: 'reasoning',
      id: 'rs_1',
      encrypted_content: 'encrypted-reasoning',
      summary: [],
    },
    {
      type: 'function_call',
      id: 'fc_1',
      call_id: 'call_1',
      name: 'read_file',
      arguments: '{"path":"src/app.ts"}',
    },
    { type: 'function_call_output', call_id: 'call_1', output: 'file contents' },
  ],
  tools: [
    {
      type: 'function',
      name: 'read_file',
      description: 'Read a repository file',
      parameters: { type: 'object', properties: { path: { type: 'string' } } },
    },
  ],
  include: ['reasoning.encrypted_content'],
  text: { format: { type: 'text' } },
  prompt_cache_key: 'review-cache',
  reasoning: { effort: 'high' },
  max_output_tokens: 1024,
  stream: true,
  store: false,
});

describe('Responses route authentication and native streaming', () => {
  it('streams a frozen Responses route and records terminal usage', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-success', [questions.responses]);

    const response = await postResponses(token, responsesBody());

    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe('text/event-stream');
    const text = await response.text();
    expect(text).toContain('event: response.output_text.delta');
    expect(text).toContain('event: response.completed');
    expect(text).not.toContain('[DONE]');

    const state = await upstreamState();
    expect(state.requests).toHaveLength(1);
    const upstream = state.requests[0]!;
    expect(upstream.url).toBe(
      'https://gateway.ai.cloudflare.com/v1/test-account/test-gateway/custom-responses-provider/responses',
    );
    expect(upstream.headers['cf-aig-authorization']).toBe('Bearer test-run-token');
    expect(upstream.headers['cf-aig-byok-alias']).toBe('openai-byok');
    expect(upstream.headers.authorization).toBeUndefined();
    const body = JSON.parse(upstream.body) as Record<string, unknown>;
    expect(body.model).toBe('gpt-sol-native');
    expect(body.stream).toBe(true);
    expect(body.store).toBe(false);
    expect(body.tools).toEqual(responsesBody().tools);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.input).toEqual(responsesBody().input);

    await expect(runtime.INFERENCE.usage({ jobId: 'responses-success' })).resolves.toEqual({
      version: 1,
      models: [
        {
          route: 'sol-review',
          model: 'gpt-sol-native',
          requests: 1,
          incompleteRequests: 0,
          inputTokens: { total: 20, reportedRequests: 1 },
          uncachedInputTokens: { total: 12, reportedRequests: 1 },
          cacheReadTokens: { total: 8, reportedRequests: 1 },
          cacheWriteTokens: null,
          outputTokens: { total: 10, reportedRequests: 1 },
          reasoningTokens: { total: 4, reportedRequests: 1 },
        },
      ],
    });
  });

  it.each([
    { verbosity: 'low' },
    { format: { type: 'text' }, verbosity: 'medium' },
    { verbosity: 'high' },
  ])('forwards Responses text options %j unchanged', async (text) => {
    await control('responses-success');
    const token = await issueGrant('sol-verbosity-' + text.verbosity, [questions.responses]);
    const response = await postResponses(token, { ...responsesBody(), text });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');
    const [upstream] = (await upstreamState()).requests;
    expect(JSON.parse(upstream!.body).text).toEqual(text);
  });

  it('forwards the frozen Responses body while preserving reasoning and tool fields', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-effort-merge', [
      {
        ...questions.responses,
        effort: { name: 'max', controls: { reasoning: { effort: 'max' } } },
      },
    ]);
    const requestBody = {
      ...responsesBody(),
      tool_choice: 'auto',
      reasoning: { effort: 'low', summary: 'auto' },
    };

    const response = await postResponses(token, requestBody);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const [upstream] = (await upstreamState()).requests;
    const body = JSON.parse(upstream!.body) as Record<string, unknown>;
    expect(body.reasoning).toEqual({ effort: 'low', summary: 'auto' });
    expect(body.model).toBe('gpt-sol-native');
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(body.tools).toEqual(requestBody.tools);
    expect(body.tool_choice).toEqual(requestBody.tool_choice);
    expect(body.input).toEqual(requestBody.input);
    expect(body.include).toEqual(requestBody.include);
  });

  it('forwards omitted or null reasoning without synthesising controls', async () => {
    const cases = [
      ['omitted', undefined],
      ['null', null],
    ] as const;
    for (const [name, reasoning] of cases) {
      await control('responses-success');
      const token = await issueGrant(`responses-effort-${name}`, [
        {
          ...questions.responses,
          effort: { name: 'low', controls: { reasoning: { effort: 'low' } } },
        },
      ]);
      const requestBody: Record<string, unknown> = { ...responsesBody() };
      if (reasoning === undefined) delete requestBody.reasoning;
      else requestBody.reasoning = reasoning;

      const response = await postResponses(token, requestBody);
      expect(response.status, name).toBe(200);
      expect(await response.text()).toContain('event: response.completed');
      const [upstream] = (await upstreamState()).requests;
      const body = JSON.parse(upstream!.body) as Record<string, unknown>;
      if (reasoning === undefined) expect(body, name).not.toHaveProperty('reasoning');
      else expect(body.reasoning, name).toBeNull();
    }
  });

  it('keeps caller reasoning untouched when the route uses the default effort', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-effort-default', [questions.responses]);
    const callerReasoning = { effort: 'high', summary: 'auto' };
    const first = await postResponses(token, {
      ...responsesBody(),
      reasoning: callerReasoning,
    });
    expect(first.status).toBe(200);
    expect(await first.text()).toContain('event: response.completed');
    let upstream = (await upstreamState()).requests[0]!;
    expect((JSON.parse(upstream.body) as { reasoning: unknown }).reasoning).toEqual(
      callerReasoning,
    );

    const withoutReasoning: Record<string, unknown> = { ...responsesBody() };
    delete withoutReasoning.reasoning;
    const second = await postResponses(token, withoutReasoning);
    expect(second.status).toBe(200);
    expect(await second.text()).toContain('event: response.completed');
    upstream = (await upstreamState()).requests[1]!;
    expect(JSON.parse(upstream.body) as Record<string, unknown>).not.toHaveProperty('reasoning');
  });

  it('passes benign optional fields through unchanged', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-benign-fields', [questions.responses]);
    const tools = [
      {
        type: 'function',
        name: 'read_file',
        description: 'Read a repository file',
        parameters: {
          type: 'object',
          properties: {
            path: { type: 'string', description: 'https://docs.example/path' },
            image_url: { type: 'string' },
          },
        },
        strict: false,
        provider_extension: { hosted: true, remote: 'https://docs.example/tool' },
      },
    ];
    const input = [
      {
        role: 'user',
        phase: 'opening',
        content: [{ type: 'input_text', text: 'Review this change' }],
      },
      {
        type: 'message',
        role: 'assistant',
        phase: 'thinking',
        status: 'completed',
        content: [
          {
            type: 'output_text',
            text: 'I will read it',
            annotations: [{ type: 'url_citation', url: 'https://docs.example/citation' }],
          },
        ],
      },
      {
        type: 'message',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'refusal', refusal: 'I cannot share that.' }],
      },
      { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{}' },
      { type: 'function_call_output', call_id: 'call_1', output: 'file contents' },
    ];
    const harmless = {
      temperature: 0.2,
      top_p: 0.9,
      truncation: 'auto',
      text: {
        format: { type: 'json_schema', name: 'review', schema: { type: 'object' } },
        verbosity: 'verbose',
      },
      reasoning: { effort: 'extreme', summary: 'auto' },
      prompt_cache_retention: '24h',
      metadata: { trace: 'fixture' },
      service_tier: 'auto',
      parallel_tool_calls: true,
      tool_choice: { type: 'function', name: 'read_file' },
      input,
      tools,
    };

    const response = await postResponses(token, {
      ...responsesBody(),
      ...harmless,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const [upstream] = (await upstreamState()).requests;
    const body = JSON.parse(upstream!.body) as Record<string, unknown>;
    for (const [key, value] of Object.entries(harmless)) expect(body[key], key).toEqual(value);
    expect(body.model).toBe('gpt-sol-native');
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
  });

  it('forwards state, hosted and transport fields unchanged instead of validating them', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-passthrough-fields', [questions.responses]);
    const body = {
      ...responsesBody(),
      previous_response_id: 'resp_1',
      conversation: 'conv_1',
      background: true,
      mcp_servers: [{ url: 'https://remote.example' }],
      container: 'cntr_1',
      include: ['message.output_text.logprobs'],
      max_output_tokens: 256_001,
      tools: [{ type: 'web_search_preview' }],
      tool_choice: { type: 'web_search_preview' },
      reasoning: 'low',
    };

    const response = await postResponses(token, body);
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');
    const [upstream] = (await upstreamState()).requests;
    expect(JSON.parse(upstream!.body)).toEqual(body);
  });

  it('forwards multipart shell output and assistant phases unchanged', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-multipart', [questions.responses]);

    const response = await postResponses(token, {
      ...responsesBody(),
      input: responsesMultipartToolOutputFixture,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');
    const upstream = (await upstreamState()).requests[0]!;
    expect((JSON.parse(upstream.body) as { input: unknown }).input).toEqual(
      responsesMultipartToolOutputFixture,
    );
  });

  it('forwards an oversized inline local tool image on a Responses route', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-inline-image', [questions.responses]);
    const image = `data:image/png;base64,${'B'.repeat(16 * 1024 * 1024)}`;
    const input = [
      { role: 'user', content: [{ type: 'input_text', text: 'Review this image' }] },
      {
        type: 'function_call_output',
        call_id: 'call_1',
        output: [
          { type: 'input_text', text: 'read result' },
          { type: 'input_image', image_url: image, detail: 'high' },
        ],
      },
    ];

    const response = await postResponses(token, { ...responsesBody(), input });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const upstream = (await upstreamState()).requests[0]!;
    expect(upstream.body.length).toBeGreaterThan(16 * 1024 * 1024);
    expect((JSON.parse(upstream.body) as { input: unknown }).input).toEqual(input);
  }, 30_000);

  it('accepts inline output-message and reasoning replay shapes from a second tool turn', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-replay-shapes', [questions.responses]);
    const body = {
      ...responsesBody(),
      input: [
        { role: 'user', content: 'Review this change' },
        {
          id: 'msg_out_1',
          type: 'message',
          role: 'assistant',
          status: 'completed',
          content: [{ type: 'output_text', text: 'I will read it', annotations: [] }],
        },
        {
          type: 'function_call',
          id: 'fc_1',
          call_id: 'call_1',
          name: 'read_file',
          arguments: '{"path":"src/app.ts"}',
          status: 'completed',
        },
        { type: 'function_call_output', call_id: 'call_1', output: 'file contents' },
        { type: 'reasoning', id: 'rs_1', encrypted_content: 'encrypted-reasoning' },
      ],
    };

    const response = await postResponses(token, body);
    expect(response.status).toBe(200);
    const upstream = (await upstreamState()).requests[0]!;
    expect((JSON.parse(upstream.body) as { input: unknown }).input).toEqual(body.input);
  });

  it('records partial usage and withholds successful completion for incomplete or failed turns', async () => {
    const cases = [
      {
        scenario: 'responses-incomplete',
        jobId: 'responses-incomplete',
        model: 'gpt-sol-native',
        input: 100,
        cached: 20,
        output: 7,
        reasoning: 2,
      },
      {
        scenario: 'responses-failed',
        jobId: 'responses-failed',
        model: 'gpt-sol-native',
        input: 50,
        cached: 0,
        output: 1,
        reasoning: 0,
      },
    ] as const;
    for (const item of cases) {
      await control(item.scenario);
      const token = await issueGrant(item.jobId, [questions.responses]);
      const response = await postResponses(token, responsesBody());
      expect(response.status).toBe(200);
      await expect(response.text()).rejects.toThrow();
      await expect(runtime.INFERENCE.usage({ jobId: item.jobId })).resolves.toMatchObject({
        models: [
          {
            route: 'sol-review',
            model: item.model,
            requests: 1,
            incompleteRequests: 1,
            inputTokens: { total: item.input, reportedRequests: 1 },
            cacheReadTokens: { total: item.cached, reportedRequests: 1 },
            outputTokens: { total: item.output, reportedRequests: 1 },
            reasoningTokens: { total: item.reasoning, reportedRequests: 1 },
          },
        ],
      });
    }
  });

  it('sanitizes error events and upstream HTTP failures while retaining partial rows', async () => {
    await control('responses-error-event');
    const errorToken = await issueGrant('responses-error-event', [questions.responses]);
    const errorResponse = await postResponses(errorToken, responsesBody());
    expect(errorResponse.status).toBe(200);
    await expect(errorResponse.text()).rejects.toThrow();
    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-error-event' }),
    ).resolves.toMatchObject({
      models: [{ requests: 1, incompleteRequests: 1, model: null, inputTokens: null }],
    });

    await control('error');
    const httpToken = await issueGrant('responses-http-error', [questions.responses]);
    const httpResponse = await postResponses(httpToken, responsesBody());
    expect(httpResponse.status).toBe(429);
    expect(httpResponse.headers.get('x-private')).toBeNull();
    const text = await httpResponse.text();
    expect(text).not.toContain('private upstream diagnostic');
    expect(JSON.parse(text)).toEqual({ error: { message: 'model request failed' } });
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-http-error' })).resolves.toMatchObject(
      { models: [{ requests: 1, incompleteRequests: 1, model: null }] },
    );
  });

  it('records a complete turn with unknown usage and preserves observed model identity', async () => {
    await control('responses-missing-usage');
    const token = await issueGrant('responses-missing-usage', [questions.responses]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-missing-usage' })).resolves.toEqual({
      version: 1,
      models: [
        {
          route: 'sol-review',
          model: 'gpt-sol-native',
          requests: 1,
          incompleteRequests: 0,
          inputTokens: null,
          uncachedInputTokens: null,
          cacheReadTokens: null,
          cacheWriteTokens: null,
          outputTokens: null,
          reasoningTokens: null,
        },
      ],
    });
  });

  it('bounds the one held terminal event above 64 KiB and at its byte ceiling', async () => {
    await control('responses-terminal-size', { terminalBytes: 70 * 1024 });
    const largeToken = await issueGrant('responses-large-terminal', [questions.responses]);
    const large = await postResponses(largeToken, responsesBody());
    expect(large.status).toBe(200);
    const largeText = await large.text();
    expect(largeText).toContain('event: response.completed');
    expect(new TextEncoder().encode(largeText).byteLength).toBeGreaterThan(64 * 1024);
    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-large-terminal' }),
    ).resolves.toMatchObject({ models: [{ incompleteRequests: 0, inputTokens: { total: 20 } }] });

    await control('responses-terminal-size', { terminalBytes: MAX_RESPONSES_TERMINAL_BYTES });
    const limitToken = await issueGrant('responses-limit-terminal', [questions.responses]);
    const limit = await postResponses(limitToken, responsesBody());
    expect(limit.status).toBe(200);
    expect(await limit.text()).toContain('event: response.completed');

    await control('responses-terminal-size', {
      terminalBytes: MAX_RESPONSES_TERMINAL_BYTES + 1,
    });
    const overToken = await issueGrant('responses-over-terminal', [questions.responses]);
    const over = await postResponses(overToken, responsesBody());
    expect(over.status).toBe(200);
    await expect(over.text()).rejects.toThrow();
    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-over-terminal' }),
    ).resolves.toMatchObject({
      models: [
        {
          requests: 1,
          incompleteRequests: 1,
          inputTokens: { total: 20, reportedRequests: 1 },
          outputTokens: { total: 10, reportedRequests: 1 },
        },
      ],
    });
  });

  it('round-trips UTF-8 split inside a code point and a premature EOF as incomplete', async () => {
    await control('responses-utf8-split');
    const token = await issueGrant('responses-utf8', [questions.responses]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('审查通过');
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-utf8' })).resolves.toMatchObject({
      models: [{ incompleteRequests: 0, inputTokens: { total: 20 } }],
    });

    await control('responses-eof');
    const eofToken = await issueGrant('responses-eof', [questions.responses]);
    const eof = await postResponses(eofToken, responsesBody());
    expect(eof.status).toBe(200);
    await expect(eof.text()).rejects.toThrow();
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-eof' })).resolves.toMatchObject({
      models: [{ requests: 1, incompleteRequests: 1, inputTokens: null }],
    });
  });

  it('cancels an abandoned Responses stream and seals its partial row', async () => {
    await control('responses-hold');
    const token = await issueGrant('responses-disconnect', [questions.responses]);
    const aborter = new AbortController();
    const response = await runtime.INFERENCE.fetch(
      new Request(`https://inference.internal${responsesPath(questions.responses.routeId)}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify(responsesBody()),
        signal: aborter.signal,
      }),
    );
    const reader = response.body!.getReader();
    await reader.read();
    aborter.abort();
    await expect(reader.read()).rejects.toThrow();
    await expect(new Promise<void>((resolve) => setTimeout(resolve, 50))).resolves.toBeUndefined();

    await expect(runtime.INFERENCE.usage({ jobId: 'responses-disconnect' })).resolves.toMatchObject(
      { models: [{ requests: 1, incompleteRequests: 1 }] },
    );
  });

  it('cancels a Responses stream at local grant expiry', async () => {
    await control('responses-hold');
    const token = await issueGrant('responses-expiry', [questions.responses]);
    await runtime.RELAY_DB.prepare('UPDATE grants SET expires_at = ? WHERE job_id = ?')
      .bind(Date.now() + 250, 'responses-expiry')
      .run();

    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    await reader.read();
    await expect(reader.read()).rejects.toThrow();
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-expiry' })).resolves.toMatchObject({
      models: [{ requests: 1, incompleteRequests: 1 }],
    });
  });

  it('keeps a sibling Responses job complete when another job is revoked midstream', async () => {
    await control('responses-hold');
    const tokenA = await issueGrant('responses-sibling-a', [questions.responses]);
    const tokenB = await issueGrant('responses-sibling-b', [questions.responses]);
    const responseA = await postResponses(tokenA, responsesBody());
    const responseB = await postResponses(tokenB, responsesBody());
    const readerA = responseA.body!.getReader();
    const readerB = responseB.body!.getReader();
    await Promise.all([readerA.read(), readerB.read()]);

    await runtime.INFERENCE.revoke({ jobId: 'responses-sibling-a' });
    await runtime.UPSTREAM.fetch(
      new Request('https://upstream.internal/__release', { method: 'POST' }),
    );
    const drain = async (reader: ReadableStreamDefaultReader<Uint8Array>) => {
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) return;
        }
      } catch {
        return;
      }
    };
    await Promise.all([drain(readerA), drain(readerB)]);

    await expect(runtime.INFERENCE.usage({ jobId: 'responses-sibling-a' })).resolves.toMatchObject({
      models: [{ requests: 1, incompleteRequests: 1 }],
    });
    await expect(runtime.INFERENCE.usage({ jobId: 'responses-sibling-b' })).resolves.toMatchObject({
      models: [{ requests: 1, incompleteRequests: 0, inputTokens: { total: 20 } }],
    });
  });

  it('accepts a sanitized second-round capture from pinned OpenCode v2.0.32', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-pinned-replay', [questions.responses]);

    const response = await postResponses(token, {
      ...(responsesSecondTurnFixture as unknown as Record<string, unknown>),
      model: questions.responses.upstreamModel,
    });
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const upstream = (await upstreamState()).requests[0]!;
    const body = JSON.parse(upstream.body) as Record<string, unknown>;
    expect(body.model).toBe('gpt-sol-native');
    expect(body.input).toEqual(responsesSecondTurnFixture.input);
    expect(body.tools).toEqual(responsesSecondTurnFixture.tools);
    expect(body.include).toEqual(['reasoning.encrypted_content']);
    expect(body.store).toBe(false);
    expect(body.stream).toBe(true);
    expect(
      (responsesSecondTurnFixture.input as readonly { readonly type?: string }[]).map(
        (item) => item.type ?? 'message',
      ),
    ).toEqual(['message', 'reasoning', 'function_call', 'function_call_output']);
  });

  it('never completes on mismatched or status-only terminal frames, including EOF', async () => {
    const scenarios = [
      ['responses-mismatched-terminal', 'responses-mismatched-terminal'],
      ['responses-status-only-completed', 'responses-status-only-completed'],
      ['responses-embedded-error', 'responses-embedded-error'],
      ['responses-eof', 'responses-nonterminal-eof'],
    ] as const;
    for (const [scenario, jobId] of scenarios) {
      await control(scenario);
      const token = await issueGrant(jobId, [questions.responses]);
      const response = await postResponses(token, responsesBody());
      expect(response.status).toBe(200);
      const text = await readUntilFailure(response);
      expect(text).not.toContain('event: response.completed');
      await expect(runtime.INFERENCE.usage({ jobId })).resolves.toMatchObject({
        models: [{ requests: 1, incompleteRequests: 1 }],
      });
      const complete = await runtime.RELAY_DB.prepare(
        'SELECT COUNT(*) AS count FROM inference_requests WHERE job_id = ? AND status = ?',
      )
        .bind(jobId, 'complete')
        .first<{ readonly count: number }>();
      expect(complete?.count).toBe(0);
    }
  });

  it('withholds response.completed after a revoke seals the pending row midstream', async () => {
    await control('responses-hold');
    const token = await issueGrant('responses-revoke-midstream', [questions.responses]);
    const response = await postResponses(token, responsesBody());
    const reader = response.body!.getReader();
    await reader.read();

    await runtime.INFERENCE.revoke({ jobId: 'responses-revoke-midstream' });
    await runtime.UPSTREAM.fetch(
      new Request('https://upstream.internal/__release', { method: 'POST' }),
    );
    const text = await drainUntilFailure(reader);
    expect(text).not.toContain('event: response.completed');

    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-revoke-midstream' }),
    ).resolves.toMatchObject({ models: [{ requests: 1, incompleteRequests: 1 }] });
    const complete = await runtime.RELAY_DB.prepare(
      'SELECT COUNT(*) AS count FROM inference_requests WHERE job_id = ? AND status = ?',
    )
      .bind('responses-revoke-midstream', 'complete')
      .first<{ readonly count: number }>();
    expect(complete?.count).toBe(0);
  });

  it('bounds an unterminated no-newline frame before the parser buffers it whole', async () => {
    await control('responses-unterminated-frame', {
      unterminatedBytes: MAX_RESPONSES_TERMINAL_BYTES + 70 * 1024,
    });
    const token = await issueGrant('responses-unterminated-frame', [questions.responses]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    await expect(readUntilFailure(response)).resolves.not.toContain('event: response.completed');
    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-unterminated-frame' }),
    ).resolves.toMatchObject({ models: [{ requests: 1, incompleteRequests: 1 }] });
  });

  it('records sent as unobserved while retaining the upstream-reported Responses effort', async () => {
    await control('responses-effort-echo');
    const token = await issueGrant('responses-effort-detail', [
      {
        ...questions.responses,
        effort: { name: 'low', controls: { reasoning: { effort: 'low' } } },
      },
    ]);

    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const [upstream] = (await upstreamState()).requests;
    const body = JSON.parse(upstream!.body) as Record<string, unknown>;
    expect(body.reasoning).toEqual({ effort: 'high' });
    expect(body.input).toEqual(responsesBody().input);
    expect(body.tools).toEqual(responsesBody().tools);

    await expect(
      runtime.INFERENCE.effortDetails({ jobId: 'responses-effort-detail' }),
    ).resolves.toEqual({
      jobId: 'responses-effort-detail',
      routes: ['sol-review'],
      nextCursor: null,
      requests: [
        {
          requestId: expect.any(String),
          route: 'sol-review',
          status: 'complete',
          selected: 'low',
          generation: null,
          fallback: null,
          reason: null,
          attempts: [
            {
              attempt: 1,
              sent: null,
              reported: { reasoning: { effort: 'high' } },
              result: 'complete',
            },
          ],
        },
      ],
    });
    await runtime.INFERENCE.revoke({ jobId: 'responses-effort-detail' });
  });

  it('keeps a completed request with an omitted upstream effort distinct from missing evidence', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-effort-detail-omitted', [
      {
        ...questions.responses,
        effort: { name: 'low', controls: { reasoning: { effort: 'low' } } },
      },
    ]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const details = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-detail-omitted',
    });
    expect(details?.requests[0]).toMatchObject({
      status: 'complete',
      selected: 'low',
      attempts: [
        {
          attempt: 1,
          sent: null,
          reported: null,
          result: 'complete',
        },
      ],
    });

    // A completed historical row without attempt evidence projects as complete
    // with an empty attempt list, never as pending or incomplete.
    await runtime.RELAY_DB.prepare(
      `INSERT INTO inference_requests
        (request_id, job_id, route, model, status, created_at, effort_name, effort_generation)
       VALUES (?, ?, ?, ?, 'complete', ?, 'low', 0)`,
    )
      .bind(
        'responses-historical-complete',
        'responses-effort-detail-omitted',
        'sol-review',
        'gpt-sol-native',
        await d1Now(),
      )
      .run();
    const withHistory = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-detail-omitted',
    });
    expect(
      withHistory?.requests.find(
        (request) => request.requestId === 'responses-historical-complete',
      ),
    ).toMatchObject({ status: 'complete', attempts: [] });
    await runtime.INFERENCE.revoke({ jobId: 'responses-effort-detail-omitted' });
  });

  it('does not retain an upstream effort outside the wire allowlist', async () => {
    await control('responses-effort-unrecognized');
    const token = await issueGrant('responses-effort-unrecognized', [
      {
        ...questions.responses,
        effort: { name: 'low', controls: { reasoning: { effort: 'low' } } },
      },
    ]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('event: response.completed');

    const details = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-unrecognized',
    });
    expect(details?.requests[0]).toMatchObject({
      status: 'complete',
      selected: 'low',
      attempts: [
        {
          attempt: 1,
          sent: null,
          reported: null,
          result: 'complete',
        },
      ],
    });
    await runtime.INFERENCE.revoke({ jobId: 'responses-effort-unrecognized' });
  });

  it('records every sent control as unobserved while retaining reported controls', async () => {
    await control('responses-effort-echo');
    const token = await issueGrant('responses-effort-passthrough', [questions.responses]);
    const forwarded = await postResponses(token, {
      ...responsesBody(),
      reasoning: { effort: 'high', summary: 'auto' },
    });
    expect(forwarded.status).toBe(200);
    await forwarded.text();
    const unknown = await postResponses(token, {
      ...responsesBody(),
      reasoning: { effort: 'extreme', summary: 'auto' },
    });
    expect(unknown.status).toBe(200);
    await unknown.text();
    const omitted: Record<string, unknown> = { ...responsesBody() };
    delete omitted.reasoning;
    const absent = await postResponses(token, omitted);
    expect(absent.status).toBe(200);
    await absent.text();

    const details = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-passthrough',
    });
    expect(details?.requests.map((request) => request.attempts[0]?.sent)).toEqual([
      null,
      null,
      null,
    ]);
    await expect(
      runtime.INFERENCE.usage({ jobId: 'responses-effort-passthrough' }),
    ).resolves.toMatchObject({ models: [{ requests: 3 }] });
    const usage = await runtime.INFERENCE.usage({ jobId: 'responses-effort-passthrough' });
    expect(usage?.efforts).toBeUndefined();
    await runtime.INFERENCE.revoke({ jobId: 'responses-effort-passthrough' });
  });

  it('persists an incomplete Responses attempt and never projects it as running', async () => {
    await control('responses-effort-failed');
    const token = await issueGrant('responses-effort-incomplete', [
      {
        ...questions.responses,
        effort: { name: 'low', controls: { reasoning: { effort: 'low' } } },
      },
    ]);
    const response = await postResponses(token, responsesBody());
    expect(response.status).toBe(200);
    await expect(response.text()).rejects.toThrow();

    const pending = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-incomplete',
    });
    expect(pending?.requests[0]).toMatchObject({
      status: 'pending',
      attempts: [
        {
          attempt: 1,
          sent: null,
          reported: { reasoning: { effort: 'max' } },
          result: 'incomplete',
        },
      ],
    });

    await runtime.INFERENCE.revoke({ jobId: 'responses-effort-incomplete' });
    const sealed = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-effort-incomplete',
    });
    expect(sealed?.requests[0]).toMatchObject({
      status: 'incomplete',
      attempts: [{ attempt: 1, result: 'incomplete' }],
    });
  });

  it('filters request details by route across a mixed-protocol job', async () => {
    const token = await issueGrant('responses-mixed-routes', [questions.responses, questions.chat]);
    await control('responses-success');
    const responsesResponse = await postResponses(token, responsesBody());
    expect(responsesResponse.status).toBe(200);
    await responsesResponse.text();
    await control('success');
    const chatResponse = await post(token, chatPath(questions.chat.routeId), {
      model: questions.chat.routeId,
      messages: [],
    });
    expect(chatResponse.status).toBe(200);
    await chatResponse.text();

    const responsesOnly = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-mixed-routes',
      route: questions.responses.routeId,
    });
    expect(responsesOnly?.requests.map((request) => request.route)).toEqual([
      questions.responses.routeId,
    ]);
    expect(responsesOnly?.nextCursor).toBeNull();
    const chatOnly = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-mixed-routes',
      route: questions.chat.routeId,
    });
    expect(chatOnly?.requests).toHaveLength(1);
    expect(chatOnly?.requests[0]).toMatchObject({
      route: questions.chat.routeId,
      status: 'complete',
      attempts: [{ attempt: 1, sent: null, reported: null, result: 'complete' }],
    });
    await runtime.INFERENCE.revoke({ jobId: 'responses-mixed-routes' });
  });

  it('projects the frozen route list before usage and filters a route beyond the first page', async () => {
    await issueGrant('responses-frozen-routes', [questions.responses, questions.chat]);
    const now = await d1Now();
    const insert = runtime.RELAY_DB.prepare(
      `INSERT INTO inference_requests
        (request_id, job_id, route, model, status, created_at)
       VALUES (?, ?, ?, ?, 'complete', ?)`,
    );
    for (let index = 0; index < 20; index += 1) {
      await insert
        .bind(
          `frozen-a-${String(index).padStart(2, '0')}`,
          'responses-frozen-routes',
          questions.responses.routeId,
          questions.responses.upstreamModel,
          now + index,
        )
        .run();
    }
    await insert
      .bind(
        'frozen-b',
        'responses-frozen-routes',
        questions.chat.routeId,
        questions.chat.upstreamModel,
        now + 20,
      )
      .run();

    const first = await runtime.INFERENCE.effortDetails({ jobId: 'responses-frozen-routes' });
    expect(first?.routes).toEqual([questions.responses.routeId, questions.chat.routeId]);
    expect(first?.requests).toHaveLength(20);
    expect(first?.requests.every((request) => request.route === questions.responses.routeId)).toBe(
      true,
    );
    expect(first?.nextCursor).toEqual(expect.any(String));

    const filtered = await runtime.INFERENCE.effortDetails({
      jobId: 'responses-frozen-routes',
      route: questions.chat.routeId,
    });
    expect(filtered?.routes).toEqual([questions.responses.routeId, questions.chat.routeId]);
    expect(filtered?.requests.map((request) => request.requestId)).toEqual(['frozen-b']);
    expect(filtered?.nextCursor).toBeNull();
    await runtime.INFERENCE.revoke({ jobId: 'responses-frozen-routes' });
  });

  it('rejects the wrong protocol for a frozen route before contacting upstream', async () => {
    await control('responses-success');
    const token = await issueGrant('responses-wrong-protocol', [
      questions.responses,
      questions.chat,
    ]);

    const responsesOnChat = await postResponses(
      token,
      { ...responsesBody(), model: questions.chat.routeId },
      questions.chat.routeId,
    );
    expect(responsesOnChat.status).toBe(403);

    const chatOnResponses = await post(token, chatPath(questions.responses.routeId), {
      model: questions.responses.routeId,
      messages: [],
    });
    expect(chatOnResponses.status).toBe(403);

    const ungranted = await postResponses(
      token,
      { ...responsesBody(), model: 'not-granted' },
      'not-granted',
    );
    expect(ungranted.status).toBe(403);

    expect((await upstreamState()).requests).toHaveLength(0);
  });
});
