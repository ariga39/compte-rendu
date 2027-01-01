import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import {
  createServer as createHttpServer,
  request as httpRequest,
  type IncomingMessage,
} from 'node:http';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { connect as netConnect, type AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import * as tls from 'node:tls';
import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createRelayClient } from '../apps/standalone/src/relay-client';
import { createRelayControlHandler } from '../apps/standalone/src/relay-control';
import { startRelay, type RunningRelay } from '../apps/standalone/src/relay';
import { openStandaloneDatabase } from '../apps/standalone/src/sqlite';

const CONTROL_TOKEN = 'relay-control-secret';
const GATEWAY_RUN_TOKEN = 'gateway-run-secret';
const CATALOG_SOURCES = JSON.stringify([
  {
    aliases: {
      'review/model': 'upstream-model',
      'review/responses': 'responses-model',
    },
    models: {
      'review/model': { profile: 'chat' },
      'review/responses': { profile: 'responses' },
    },
    providerSlug: 'review-provider',
    credentialAlias: 'review-alias',
  },
]);

let tlsRoot: string;
let tlsCertPath: string;
let tlsKeyPath: string;
let tlsCert: Buffer;

beforeAll(() => {
  tlsRoot = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-relay-tls-'));
  tlsCertPath = join(tlsRoot, 'tls.crt');
  tlsKeyPath = join(tlsRoot, 'tls.key');
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      tlsKeyPath,
      '-out',
      tlsCertPath,
      '-days',
      '1',
      '-subj',
      '/CN=localhost',
      '-addext',
      'subjectAltName=DNS:localhost',
      '-addext',
      'basicConstraints=critical,CA:TRUE',
    ],
    { stdio: 'pipe' },
  );
  tlsCert = readFileSync(tlsCertPath);
});

afterAll(() => {
  rmSync(tlsRoot, { recursive: true, force: true });
});

const freePort = async (): Promise<number> => {
  const server = createHttpServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const port = (server.address() as AddressInfo).port;
  await new Promise<void>((resolve) => server.close(() => resolve()));
  return port;
};

type UpstreamHandler = (url: string, init?: RequestInit) => Promise<Response>;

interface Fixture {
  readonly root: string;
  readonly relay: RunningRelay;
  readonly client: ReturnType<typeof createRelayClient>;
  readonly upstreamCalls: Array<{ readonly url: string; readonly init?: RequestInit }>;
}

const startFixture = async (
  options: {
    upstream?: UpstreamHandler;
    drainTimeoutMs?: number;
  } = {},
): Promise<Fixture> => {
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-relay-'));
  const dataDirectory = join(root, 'data');
  mkdirSync(dataDirectory, { recursive: true, mode: 0o700 });
  const controlTokenPath = join(root, 'RELAY_CONTROL_TOKEN');
  const gatewayRunTokenPath = join(root, 'AI_GATEWAY_RUN_TOKEN');
  writeFileSync(controlTokenPath, `${CONTROL_TOKEN}\n`);
  writeFileSync(gatewayRunTokenPath, `${GATEWAY_RUN_TOKEN}\n`);

  const dataPort = await freePort();
  const nativeFetch = globalThis.fetch;
  const upstreamCalls: Array<{ readonly url: string; readonly init?: RequestInit }> = [];
  const fetchStub = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (url.startsWith('https://gateway.ai.cloudflare.com/')) {
      upstreamCalls.push({ url, init });
      if (options.upstream === undefined) return new Response(null, { status: 500 });
      return options.upstream(url, init);
    }
    return nativeFetch(input, init);
  }) as typeof fetch;
  vi.stubGlobal('fetch', fetchStub);

  let relay: RunningRelay | undefined;
  onTestFinished(async () => {
    await relay?.close();
    vi.unstubAllGlobals();
    rmSync(root, { recursive: true, force: true });
  });

  relay = await startRelay({
    env: {
      INFERENCE_ORIGIN: `https://localhost:${dataPort}`,
      RELAY_CONTROL_URL: 'http://127.0.0.1:0',
      AI_GATEWAY_ACCOUNT_ID: 'account',
      AI_GATEWAY_ID: 'gateway',
      RELAY_CATALOG_SOURCES: CATALOG_SOURCES,
    },
    dataDirectory,
    databasePath: join(dataDirectory, 'state.sqlite'),
    tlsCertPath,
    tlsKeyPath,
    controlTokenPath,
    gatewayRunTokenPath,
    listenHost: '127.0.0.1',
    listenPort: dataPort,
    drainTimeoutMs: options.drainTimeoutMs ?? 1_000,
  });

  expect(globalThis.fetch).toBe(fetchStub);
  return {
    root,
    relay,
    client: createRelayClient(relay.controlUrl, CONTROL_TOKEN),
    upstreamCalls,
  };
};

const issue = async (
  fixture: Fixture,
  jobId: string,
  routes: readonly string[] = ['review/model'],
): Promise<string> => {
  const issued = await fixture.client.issueV2({
    jobId,
    snapshot: { routes: [...routes] },
    latestIssueDeadline: Date.now() + 60_000,
  });
  if (issued.kind !== 'issued') throw new Error(`grant was not issued: ${issued.kind}`);
  return issued.token;
};

interface HttpsCall {
  readonly request: ReturnType<typeof httpsRequest>;
  readonly response: Promise<IncomingMessage>;
}

const openHttps = (
  relay: RunningRelay,
  options: {
    readonly path: string;
    readonly method?: string;
    readonly headers?: Readonly<Record<string, string>>;
    readonly body?: string;
    readonly servername?: string;
    readonly rejectUnauthorized?: boolean;
  },
): HttpsCall => {
  const port = relay.dataAddress.port;
  const requestOptions: RequestOptions = {
    host: '127.0.0.1',
    port,
    method: options.method ?? 'POST',
    path: options.path,
    headers: {
      host: `localhost:${port}`,
      ...options.headers,
    },
    servername: options.servername ?? 'localhost',
    ca: tlsCert,
    rejectUnauthorized: options.rejectUnauthorized ?? true,
    checkServerIdentity: (_hostname, certificate) =>
      tls.checkServerIdentity('localhost', certificate),
  };
  let resolveResponse: (response: IncomingMessage) => void = () => undefined;
  let rejectResponse: (error: unknown) => void = () => undefined;
  const response = new Promise<IncomingMessage>((resolve, reject) => {
    resolveResponse = resolve;
    rejectResponse = reject;
  });
  const request = httpsRequest(requestOptions, (incoming) => resolveResponse(incoming));
  request.once('error', (error) => rejectResponse(error));
  if (options.body === undefined) request.end();
  else request.end(options.body);
  return { request, response };
};

const readBody = (response: IncomingMessage): Promise<string> =>
  new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    response.on('data', (chunk: Buffer) => chunks.push(chunk));
    response.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    response.on('error', reject);
  });

const readChunk = (response: IncomingMessage): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    response.once('data', (chunk: Buffer) => {
      response.pause();
      resolve(chunk);
    });
    response.once('error', reject);
  });

interface ControlResponse {
  readonly status: number;
  readonly body: string;
}

const controlRequest = (
  relay: RunningRelay,
  path: string,
  options: {
    readonly method?: string;
    readonly token?: string | null;
    readonly body?: string;
    readonly host?: string;
    readonly port?: number;
  } = {},
): Promise<ControlResponse> =>
  new Promise((resolve, reject) => {
    const body = options.body ?? '';
    const headers: Record<string, string | number> = {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    };
    if (options.token !== null) headers.authorization = `Bearer ${options.token ?? CONTROL_TOKEN}`;
    const request = httpRequest(
      {
        host: options.host ?? '127.0.0.1',
        port: options.port ?? relay.controlAddress.port,
        path,
        method: options.method ?? 'POST',
        headers,
      },
      (response) => {
        readBody(response).then(
          (text) => resolve({ status: response.statusCode ?? 0, body: text }),
          reject,
        );
      },
    );
    request.once('error', reject);
    request.end(body);
  });

const encoder = new TextEncoder();

const sseStream = (frames: readonly string[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(encoder.encode(frame));
        controller.close();
      },
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } },
  );

describe('standalone inference relay', () => {
  it('streams HTTPS inference using SQLite and exposes all control RPCs', async () => {
    const fixture = await startFixture({
      upstream: async () =>
        sseStream([
          'data: {"model":"upstream-model","choices":[{"index":0,"delta":{"content":"Hel"}}]}\n\n',
          'data: {"model":"upstream-model","choices":[{"index":0,"delta":{"content":"lo"}}]}\n\n',
          'data: {"model":"upstream-model","choices":[{"index":0,"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":7,"completion_tokens":3}}\n\n',
          'data: [DONE]\n\n',
        ]),
    });

    await fixture.client.refreshCatalog(Date.parse('2026-01-01T00:00:00.000Z'));
    await expect(fixture.client.catalog()).resolves.toMatchObject({
      routes: ['review/model', 'review/responses'],
      efforts: {},
    });
    const token = await issue(fixture, 'job-stream');

    const call = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'upstream-model', messages: [], stream: true }),
    });
    const response = await call.response;
    expect(response.statusCode).toBe(200);
    expect(response.headers['content-type']).toBe('text/event-stream');
    expect(response.headers['cache-control']).toBe('no-store');
    const text = await readBody(response);
    expect(text).toContain('"content":"Hel"');
    expect(text).toContain('"content":"lo"');
    expect(text).toContain('data: [DONE]');

    expect(fixture.upstreamCalls).toHaveLength(1);
    expect(fixture.upstreamCalls[0]?.url).toBe(
      'https://gateway.ai.cloudflare.com/v1/account/gateway/custom-review-provider/chat/completions',
    );
    expect((fixture.upstreamCalls[0]?.init as RequestInit & { duplex?: string })?.duplex).toBe(
      'half',
    );

    await expect(fixture.client.usage({ jobId: 'job-stream' })).resolves.toMatchObject({
      version: 1,
      models: [
        {
          route: 'review/model',
          model: 'upstream-model',
          requests: 1,
          incompleteRequests: 0,
          inputTokens: { total: 7, reportedRequests: 1 },
          outputTokens: { total: 3, reportedRequests: 1 },
        },
      ],
    });
    await expect(fixture.client.effortDetails({ jobId: 'job-stream' })).resolves.toMatchObject({
      jobId: 'job-stream',
      routes: ['review/model'],
      requests: [{ route: 'review/model', status: 'complete' }],
    });
    await expect(fixture.client.revoke({ jobId: 'job-stream' })).resolves.toEqual({
      kind: 'revoked',
    });

    await fixture.relay.close();
    const reopened = openStandaloneDatabase(fixture.relay.databasePath, 'inference-worker');
    try {
      await expect(
        reopened
          .prepare('SELECT status, model FROM inference_requests WHERE job_id = ?')
          .bind('job-stream')
          .first(),
      ).resolves.toEqual({ status: 'complete', model: 'upstream-model' });
    } finally {
      reopened.close();
    }
  });

  it('forwards the injected upstream fetch on the Responses streaming path', async () => {
    const fixture = await startFixture({
      upstream: async () =>
        sseStream([
          'event: response.completed\n' +
            'data: {"type":"response.completed","response":{"status":"completed","model":"responses-model","usage":{"input_tokens":5,"output_tokens":2}}}\n\n',
        ]),
    });
    await fixture.client.refreshCatalog(Date.now());
    const token = await issue(fixture, 'job-responses', ['review/responses']);
    const call = openHttps(fixture.relay, {
      path: '/v1/routes/review/responses/responses',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ model: 'responses-model', input: 'hi', stream: true }),
    });
    const response = await call.response;
    expect(response.statusCode).toBe(200);
    const text = await readBody(response);
    expect(text).toContain('event: response.completed');
    expect(fixture.upstreamCalls).toHaveLength(1);
    expect(fixture.upstreamCalls[0]?.url).toBe(
      'https://gateway.ai.cloudflare.com/v1/account/gateway/custom-review-provider/responses',
    );
    expect((fixture.upstreamCalls[0]?.init as RequestInit & { duplex?: string })?.duplex).toBe(
      'half',
    );
    await expect(fixture.client.usage({ jobId: 'job-responses' })).resolves.toMatchObject({
      models: [
        {
          route: 'review/responses',
          model: 'responses-model',
          requests: 1,
          incompleteRequests: 0,
          inputTokens: { total: 5, reportedRequests: 1 },
          outputTokens: { total: 2, reportedRequests: 1 },
        },
      ],
    });
  });

  it('rejects public, DNS, wildcard, IPv6 and non-canonical control URLs', async () => {
    const invalidUrls = [
      'http://8.8.8.8:8080',
      'http://172.15.0.1:8080',
      'http://172.32.0.1:8080',
      'http://192.169.0.1:8080',
      'http://169.254.0.1:8080',
      'http://100.64.0.1:8080',
      'http://0.0.0.0:8080',
      'http://relay.internal:8080',
      'http://localhost:8080',
      'http://[::1]:8080',
      'http://[fd00::1]:8080',
      'http://127.000.000.001:8080',
      'http://127.1:8080',
      'http://2130706433:8080',
      'http://0x7f.0.0.1:8080',
      'http://user:pass@172.29.51.3:8080',
      'http://172.29.51.3:8080/path',
      'http://172.29.51.3:8080?extra=1',
      'http://172.29.51.3:8080#fragment',
      'https://172.29.51.3:8080',
      'http://172.29.51.3:99999',
    ];
    for (const RELAY_CONTROL_URL of invalidUrls) {
      await expect(
        startRelay({
          env: {
            INFERENCE_ORIGIN: 'https://inference.example',
            RELAY_CONTROL_URL,
            AI_GATEWAY_ACCOUNT_ID: 'account',
            AI_GATEWAY_ID: 'gateway',
            RELAY_CATALOG_SOURCES: CATALOG_SOURCES,
          },
        }),
      ).rejects.toThrow(/RELAY_CONTROL_URL/);
    }
  });

  it('rejects mismatched SNI and Host, missing SNI and plaintext on the data port', async () => {
    const fixture = await startFixture();
    const port = fixture.relay.dataAddress.port;

    const wrongHost = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: { host: 'inference.invalid', 'content-type': 'application/json' },
      body: '{}',
    });
    const wrongHostResponse = await wrongHost.response;
    expect(wrongHostResponse.statusCode).toBe(421);
    await readBody(wrongHostResponse);

    const unauthorized = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: { 'content-type': 'application/json' },
      body: '{}',
    });
    const unauthorizedResponse = await unauthorized.response;
    expect(unauthorizedResponse.statusCode).toBe(401);
    await expect(readBody(unauthorizedResponse)).resolves.toContain('unauthorized');

    const wrongSni = openHttps(fixture.relay, {
      path: '/',
      servername: 'other.invalid',
      rejectUnauthorized: false,
    });
    await expect(wrongSni.response).rejects.toThrow();

    const missingSniResponse = new Promise<void>((resolve, reject) => {
      const request = httpsRequest(
        {
          host: '127.0.0.1',
          port,
          path: '/',
          rejectUnauthorized: false,
        },
        (response) => {
          response.resume();
          reject(new Error('missing SNI was accepted'));
        },
      );
      request.once('error', () => resolve());
      request.end();
    });
    await missingSniResponse;

    const plaintext = await new Promise<'rejected' | 'accepted'>((resolve) => {
      const request = httpRequest(
        { host: '127.0.0.1', port, path: '/', method: 'POST' },
        (response) => {
          response.resume();
          resolve('accepted');
        },
      );
      request.once('error', () => resolve('rejected'));
      request.end('{}');
    });
    expect(plaintext).toBe('rejected');
  });

  it('keeps private authenticated control separate from TLS inference traffic', async () => {
    const fixture = await startFixture();
    const relay = fixture.relay;
    expect(relay.controlAddress.address).toBe('127.0.0.1');
    expect(relay.controlAddress.address).not.toBe('0.0.0.0');

    const refusedOtherAddress = await new Promise<boolean>((resolve) => {
      const socket = netConnect({ host: '127.0.0.2', port: relay.controlAddress.port });
      const done = (refused: boolean) => {
        socket.destroy();
        resolve(refused);
      };
      socket.setTimeout(1_000, () => done(true));
      socket.once('connect', () => done(false));
      socket.once('error', () => done(true));
    });
    expect(refusedOtherAddress).toBe(true);

    await expect(controlRequest(relay, '/usage', { token: null })).resolves.toMatchObject({
      status: 401,
    });
    await expect(controlRequest(relay, '/usage', { token: 'wrong' })).resolves.toMatchObject({
      status: 401,
    });
    await expect(
      controlRequest(relay, '/usage', { token: null, method: 'GET' }),
    ).resolves.toMatchObject({
      status: 405,
    });
    await expect(controlRequest(relay, '/admin')).resolves.toMatchObject({ status: 404 });
    await expect(controlRequest(relay, '/usage?extra=1')).resolves.toMatchObject({ status: 404 });
    await expect(
      controlRequest(relay, '/usage', { body: '{"jobId":"job-1","extra":true}' }),
    ).resolves.toMatchObject({ status: 400 });
    await expect(controlRequest(relay, '/usage', { body: '{' })).resolves.toMatchObject({
      status: 400,
    });
    await expect(
      controlRequest(relay, '/issue-v2', {
        body: JSON.stringify({
          jobId: 'job-1',
          snapshot: { routes: [] },
          latestIssueDeadline: Date.now() + 1_000,
        }),
      }),
    ).resolves.toMatchObject({ status: 400 });
    await expect(
      controlRequest(relay, '/usage', { body: `{"jobId":"${'x'.repeat(20 * 1024)}"}` }),
    ).resolves.toMatchObject({ status: 413 });
    await expect(controlRequest(relay, '/usage', { body: '{"jobId":"job-1"}' })).resolves.toEqual({
      status: 200,
      body: 'null',
    });

    const dataControlPath = openHttps(relay, {
      path: '/usage',
      headers: { authorization: `Bearer ${CONTROL_TOKEN}`, 'content-type': 'application/json' },
      body: '{"jobId":"job-1"}',
    });
    const dataControlResponse = await dataControlPath.response;
    expect(dataControlResponse.statusCode).toBe(404);
    await readBody(dataControlResponse);

    await expect(
      controlRequest(relay, '/v1/routes/review/model/chat/completions', { body: '{}' }),
    ).resolves.toMatchObject({ status: 404 });

    const directHandler = createRelayControlHandler(relay.service, CONTROL_TOKEN);
    const directRequest = new Request('http://relay.internal/usage', {
      method: 'POST',
      headers: {
        authorization: `Bearer ${CONTROL_TOKEN}`,
        'content-type': 'application/json',
      },
      body: '{"jobId":"job-direct"}',
    });
    const directResponse = await directHandler(directRequest);
    expect(directResponse.status).toBe(200);
    await expect(directResponse.text()).resolves.toBe('null');
    const badDirect = await directHandler(
      new Request('http://relay.internal/usage', {
        method: 'POST',
        headers: { authorization: 'Bearer wrong' },
        body: '{"jobId":"job-direct"}',
      }),
    );
    expect(badDirect.status).toBe(401);
  });

  it('cancels the upstream stream and settles partial usage when the HTTPS client disconnects', async () => {
    let upstreamCancelled = false;
    const fixture = await startFixture({
      upstream: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"upstream-model","choices":[{"index":0,"delta":{"content":"First"}}]}\n\n',
                ),
              );
            },
            cancel() {
              upstreamCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await fixture.client.refreshCatalog(Date.now());
    const token = await issue(fixture, 'job-abort');
    const call = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    });
    const response = await call.response;
    await readChunk(response);
    response.destroy();
    call.request.destroy();

    await expect.poll(() => upstreamCancelled, { timeout: 2_000 }).toBe(true);
    await expect
      .poll(async () => fixture.client.usage({ jobId: 'job-abort' }), { timeout: 2_000 })
      .toMatchObject({
        models: [{ route: 'review/model', requests: 1, incompleteRequests: 1 }],
      });
  });

  it('applies downstream backpressure to the upstream stream', async () => {
    let pulled = 0;
    let upstreamCancelled = false;
    const frame = encoder.encode(
      `data: {"model":"upstream-model","choices":[{"index":0,"delta":{"content":"${'x'.repeat(8000)}"}}]}\n\n`,
    );
    const fixture = await startFixture({
      upstream: async () =>
        new Response(
          new ReadableStream<Uint8Array>(
            {
              pull(controller) {
                if (pulled >= 1_000) {
                  controller.enqueue(encoder.encode('data: [DONE]\n\n'));
                  controller.close();
                  return;
                }
                pulled += 1;
                controller.enqueue(frame);
              },
              cancel() {
                upstreamCancelled = true;
              },
            },
            { highWaterMark: 0 },
          ),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await fixture.client.refreshCatalog(Date.now());
    const token = await issue(fixture, 'job-backpressure');
    const call = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    });
    const response = await call.response;
    response.pause();
    await new Promise((resolve) => setTimeout(resolve, 150));
    expect(pulled).toBeGreaterThan(0);
    expect(pulled).toBeLessThan(500);
    response.destroy();
    call.request.destroy();
    await expect.poll(() => upstreamCancelled, { timeout: 2_000 }).toBe(true);
  });

  it('bounds graceful drain while aborting active streams and settles background work', async () => {
    let upstreamCancelled = false;
    const fixture = await startFixture({
      drainTimeoutMs: 100,
      upstream: async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(
                encoder.encode(
                  'data: {"model":"upstream-model","choices":[{"index":0,"delta":{"content":"First"}}]}\n\n',
                ),
              );
            },
            cancel() {
              upstreamCancelled = true;
            },
          }),
          { status: 200, headers: { 'content-type': 'text/event-stream' } },
        ),
    });
    await fixture.client.refreshCatalog(Date.now());
    const token = await issue(fixture, 'job-drain');
    const call = openHttps(fixture.relay, {
      path: '/v1/routes/review/model/chat/completions',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: '{"stream":true}',
    });
    const response = await call.response;
    await readChunk(response);

    const startedAt = Date.now();
    await fixture.relay.close({ timeoutMs: 150 });
    expect(Date.now() - startedAt).toBeLessThan(2_000);
    expect(upstreamCancelled).toBe(true);
    expect(fixture.relay.dataServer.listening).toBe(false);
    expect(fixture.relay.controlServer.listening).toBe(false);

    const reopened = openStandaloneDatabase(fixture.relay.databasePath, 'inference-worker');
    try {
      await expect(
        reopened
          .prepare('SELECT status, model FROM inference_requests WHERE job_id = ?')
          .bind('job-drain')
          .first(),
      ).resolves.toEqual({ status: 'pending', model: 'upstream-model' });
    } finally {
      reopened.close();
    }
  });
});
