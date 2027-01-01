import { expect, it, vi } from 'vitest';
import type { InferenceWorkerEnv } from '../apps/inference-worker/src/service';
import { InferenceService } from '../apps/inference-worker/src/service';
import { SqliteD1Database } from './support/d1-database';

const encoder = new TextEncoder();

const serviceEnv = (database: SqliteD1Database): InferenceWorkerEnv => ({
  RELAY_DB: database,
  RELAY_CATALOG_SOURCES: JSON.stringify([
    {
      aliases: { 'node/review': 'node-model' },
      providerSlug: 'review-provider',
      credentialAlias: 'review-alias',
    },
  ]),
  AI_GATEWAY_ACCOUNT_ID: 'node-account',
  AI_GATEWAY_ID: 'node-gateway',
  AI_GATEWAY_RUN_TOKEN: 'node-run-token',
});

const issue = async (service: InferenceService, jobId: string) => {
  const issued = await service.issueV2({
    jobId,
    snapshot: { routes: ['node/review'] },
    latestIssueDeadline: Date.now() + 60_000,
  });
  if (issued.kind !== 'issued') throw new Error(`grant unavailable: ${issued.kind}`);
  return issued.token;
};

const chatRequest = (token: string, signal?: AbortSignal) =>
  new Request('https://inference.internal/v1/routes/node/review/chat/completions', {
    method: 'POST',
    headers: {
      authorization: `Bearer ${token}`,
      'content-type': 'application/json',
    },
    body: JSON.stringify({ model: 'node-model', messages: [], stream: true }),
    ...(signal === undefined ? {} : { signal }),
  });

it('runs the hosted handlers through one runtime-neutral Node service', async () => {
  const database = new SqliteD1Database('inference-worker');
  const tasks: Promise<unknown>[] = [];
  const service = new InferenceService(serviceEnv(database), (task) => tasks.push(task));
  let upstreamUrl: string | undefined;
  const upstream = vi.fn(async (input: string) => {
    upstreamUrl = input;
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(
            encoder.encode(
              'data: {"model":"node-model","choices":[{"index":0,"delta":{"content":"Reviewed"}}]}\n\n' +
                'data: {"model":"node-model","choices":[],"usage":{"prompt_tokens":10,"completion_tokens":3,"total_tokens":13,"prompt_tokens_details":{"cached_tokens":4},"completion_tokens_details":{"reasoning_tokens":1}}}\n\n' +
                'data: {"model":"node-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\n' +
                'data: [DONE]\n\n',
            ),
          );
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-type': 'text/event-stream' } },
    );
  });
  vi.stubGlobal('fetch', upstream);
  try {
    await service.refreshCatalog(Date.parse('2026-12-01T00:00:00Z'));
    await expect(service.catalog()).resolves.toMatchObject({ routes: ['node/review'] });
    await expect(service.sweep()).resolves.toBe(0);

    const token = await issue(service, 'node-success');
    const response = await service.fetch(chatRequest(token));
    expect(response.status).toBe(200);
    expect(await response.text()).toContain('[DONE]');
    expect(upstream).toHaveBeenCalledTimes(1);
    expect(upstreamUrl).toBe(
      'https://gateway.ai.cloudflare.com/v1/node-account/node-gateway/custom-review-provider/chat/completions',
    );
    await expect(service.usage({ jobId: 'node-success' })).resolves.toMatchObject({
      models: [
        {
          route: 'node/review',
          model: 'node-model',
          requests: 1,
          incompleteRequests: 0,
          inputTokens: { total: 10, reportedRequests: 1 },
        },
      ],
    });
    await expect(service.effortDetails({ jobId: 'node-success' })).resolves.toMatchObject({
      jobId: 'node-success',
      routes: ['node/review'],
    });

    await expect(service.revoke({ jobId: 'node-success' })).resolves.toEqual({
      kind: 'revoked',
    });
    await expect(
      service.issueV2({
        jobId: 'node-success',
        snapshot: { routes: ['node/review'] },
        latestIssueDeadline: Date.now() + 60_000,
      }),
    ).resolves.toEqual({ kind: 'duplicate' });

    database.database
      .prepare('UPDATE grants SET expires_at = ? WHERE job_id = ?')
      .run(Date.now() - 2 * 24 * 60 * 60 * 1000, 'node-success');
    await expect(service.scheduled()).resolves.toBeUndefined();
    await expect(service.usage({ jobId: 'node-success' })).resolves.toBeNull();
  } finally {
    vi.unstubAllGlobals();
    database.close();
  }
});

it('routes background stream interruption work through the injected waitUntil callback', async () => {
  const database = new SqliteD1Database('inference-worker');
  const tasks: Promise<unknown>[] = [];
  const service = new InferenceService(serviceEnv(database), (task) => tasks.push(task));
  await service.refreshCatalog(Date.parse('2026-12-01T00:00:00Z'));
  let cancelled = false;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"node-model","choices":[{"index":0,"delta":{"content":"First"}}]}\n\n',
                ),
              );
            },
            cancel() {
              cancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    ),
  );
  try {
    const token = await issue(service, 'node-interrupt');
    const aborter = new AbortController();
    const response = await service.fetch(chatRequest(token, aborter.signal));
    const reader = response.body!.getReader();
    await reader.read();
    aborter.abort();
    await expect(reader.read()).rejects.toThrow();
    expect(tasks.length).toBeGreaterThan(0);
    await Promise.all(tasks);
    expect(cancelled).toBe(true);
    await expect(service.usage({ jobId: 'node-interrupt' })).resolves.toMatchObject({
      models: [{ route: 'node/review', requests: 1, incompleteRequests: 1 }],
    });
  } finally {
    vi.unstubAllGlobals();
    database.close();
  }
});
