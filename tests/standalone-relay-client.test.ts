import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { describe, expect, it, onTestFinished } from 'vitest';
import { createRelayClient } from '../apps/standalone/src/relay-client';

const startServer = async (
  handler: (request: IncomingMessage, response: ServerResponse, body: string) => void,
): Promise<{ url: string; server: Server }> => {
  const server = createServer((request, response) => {
    const chunks: Buffer[] = [];
    request.on('data', (chunk: Buffer) => chunks.push(chunk));
    request.on('end', () => handler(request, response, Buffer.concat(chunks).toString('utf8')));
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  onTestFinished(
    () =>
      new Promise<void>((resolve) => {
        server.close(() => resolve());
      }),
  );
  const address = server.address() as AddressInfo;
  return { url: `http://127.0.0.1:${address.port}`, server };
};

const json = (response: ServerResponse, value: unknown, status = 200) => {
  const body = JSON.stringify(value);
  response.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body),
  });
  response.end(body);
};

const catalogSnapshot = {
  routes: ['review/model'],
  efforts: {},
  lastAttemptAt: '2026-01-01T00:00:00.000Z',
  lastSuccessAt: '2026-01-01T00:00:00.000Z',
  rejected: 0,
  lastRefreshError: null,
};

describe('standalone relay control client', () => {
  it('matches every Core relay call over authenticated private HTTP RPC', async () => {
    const calls: Array<{ path: string; auth: string | undefined; body: unknown }> = [];
    const { url } = await startServer((request, response, body) => {
      const parsed = body === '' ? undefined : JSON.parse(body);
      calls.push({ path: request.url ?? '', auth: request.headers.authorization, body: parsed });
      switch (request.url) {
        case '/catalog':
          json(response, catalogSnapshot);
          return;
        case '/refresh-catalog':
          response.writeHead(204);
          response.end();
          return;
        case '/issue-v2':
          json(response, {
            kind: 'issued',
            token: 'grant-token',
            expiresAt: '2026-01-01T06:00:00.000Z',
            descriptors: [
              { routeId: 'review/model', profile: 'chat', upstreamModel: 'upstream-model' },
            ],
          });
          return;
        case '/revoke':
          json(response, { kind: 'revoked' });
          return;
        case '/usage':
          json(response, { version: 1, models: [] });
          return;
        case '/effort-details':
          json(response, {
            jobId: 'job-1',
            routes: ['review/model'],
            requests: [],
            nextCursor: null,
          });
          return;
        default:
          response.writeHead(404);
          response.end();
      }
    });
    const client = createRelayClient(url, 'control-secret');

    await expect(client.catalog({ includeModels: true })).resolves.toEqual(catalogSnapshot);
    await expect(client.refreshCatalog(1_234_567)).resolves.toBeUndefined();
    await expect(
      client.issueV2({
        jobId: 'job-1',
        snapshot: { routes: ['review/model'] },
        latestIssueDeadline: 9_999_999,
      }),
    ).resolves.toMatchObject({ kind: 'issued', token: 'grant-token' });
    await expect(client.revoke({ jobId: 'job-1' })).resolves.toEqual({ kind: 'revoked' });
    await expect(client.usage({ jobId: 'job-1' })).resolves.toEqual({ version: 1, models: [] });
    await expect(client.effortDetails({ jobId: 'job-1' })).resolves.toEqual({
      jobId: 'job-1',
      routes: ['review/model'],
      requests: [],
      nextCursor: null,
    });

    expect(calls).toEqual([
      {
        path: '/catalog',
        auth: 'Bearer control-secret',
        body: { includeModels: true },
      },
      {
        path: '/refresh-catalog',
        auth: 'Bearer control-secret',
        body: { scheduledTime: 1_234_567 },
      },
      {
        path: '/issue-v2',
        auth: 'Bearer control-secret',
        body: {
          jobId: 'job-1',
          snapshot: { routes: ['review/model'] },
          latestIssueDeadline: 9_999_999,
        },
      },
      { path: '/revoke', auth: 'Bearer control-secret', body: { jobId: 'job-1' } },
      { path: '/usage', auth: 'Bearer control-secret', body: { jobId: 'job-1' } },
      { path: '/effort-details', auth: 'Bearer control-secret', body: { jobId: 'job-1' } },
    ]);
  });

  it('preserves null reads for absent usage and effort details', async () => {
    const { url } = await startServer((request, response) => {
      if (request.url === '/usage' || request.url === '/effort-details') {
        json(response, null);
        return;
      }
      response.writeHead(404);
      response.end();
    });
    const client = createRelayClient(url, 'control-secret');
    await expect(client.usage({ jobId: 'job-1' })).resolves.toBeNull();
    await expect(client.effortDetails({ jobId: 'job-1' })).resolves.toBeNull();
  });

  it('rejects bad credentials, malformed responses, oversized responses and redirects', async () => {
    const redirectTargets: string[] = [];
    let mode: 'unauthorized' | 'malformed' | 'redirect' | 'oversized' = 'unauthorized';
    const { url } = await startServer((request, response) => {
      redirectTargets.push(request.url ?? '');
      if (mode === 'unauthorized') {
        response.writeHead(401);
        response.end();
        return;
      }
      if (mode === 'malformed') {
        json(response, { route: 'only-one-field' });
        return;
      }
      if (mode === 'redirect') {
        response.writeHead(307, { location: '/usage' });
        response.end();
        return;
      }
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(' '.repeat(2 * 1024 * 1024));
    });
    const client = createRelayClient(url, 'wrong-secret');
    await expect(client.usage({ jobId: 'job-1' })).rejects.toThrow();
    mode = 'malformed';
    await expect(client.catalog()).rejects.toThrow();
    mode = 'redirect';
    await expect(client.usage({ jobId: 'job-1' })).rejects.toThrow();
    expect(redirectTargets).not.toContain('/usage'.repeat(2));
    expect(redirectTargets.length).toBe(3);
    mode = 'oversized';
    await expect(client.usage({ jobId: 'job-1' })).rejects.toThrow();
  });

  it('bounds each control request with a timeout', async () => {
    const { url } = await startServer(() => {
      // Intentionally never answer.
    });
    const client = createRelayClient(url, 'control-secret', { timeoutMs: 50 });
    await expect(client.usage({ jobId: 'job-1' })).rejects.toThrow();
  });

  it('rejects an invalid control URL or empty token at construction', () => {
    expect(() => createRelayClient('ftp://relay.internal', 'token')).toThrow();
    expect(() => createRelayClient('http://user:pass@relay.internal:8080', 'token')).toThrow();
    expect(() => createRelayClient('http://relay.internal:8080/path', 'token')).toThrow();
    expect(() => createRelayClient('http://relay.internal:8080', '')).toThrow();
  });
});
