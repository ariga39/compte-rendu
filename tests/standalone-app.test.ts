import { execFileSync } from 'node:child_process';
import { createHmac, randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { request as httpsRequest } from 'node:https';
import { connect as tlsConnect } from 'node:tls';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished, vi } from 'vitest';
import type { ApplicationEnv } from '../apps/dashboard/src/lib/server/application';
import { createD1ReviewStateStore } from '../apps/core/src/index';
import { readPublicationRecord } from '../apps/core/src/publication-record';
import type { CoreWorkerEnv } from '../apps/core/src/core-worker';
import {
  createStandaloneApplicationEnv,
  createStandaloneRuntime,
  loadDashboardHandler,
} from '../apps/standalone/src/app-runtime';
import {
  createStandaloneServer,
  type ApplicationFactory,
  type StandaloneServerOptions,
} from '../apps/standalone/src/app-http';
import { parseStandaloneReaders } from '../apps/standalone/src/app-config';
import { createFileEvidenceBucket } from '../apps/standalone/src/evidence';
import { openStandaloneDatabase } from '../apps/standalone/src/sqlite';

const dashboardOrigin = 'https://dashboard.test';

const certificate = () => {
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-app-cert-'));
  onTestFinished(() => rmSync(root, { recursive: true, force: true }));
  execFileSync(
    'openssl',
    [
      'req',
      '-x509',
      '-newkey',
      'rsa:2048',
      '-nodes',
      '-keyout',
      join(root, 'key.pem'),
      '-out',
      join(root, 'cert.pem'),
      '-days',
      '1',
      '-subj',
      '/CN=dashboard.test',
      '-addext',
      'subjectAltName=DNS:dashboard.test',
    ],
    { stdio: 'pipe' },
  );
  return {
    cert: readFileSync(join(root, 'cert.pem'), 'utf8'),
    key: readFileSync(join(root, 'key.pem'), 'utf8'),
  };
};

const reader = (login: string, password: string, salt = randomBytes(16)) => {
  const hash = scryptSync(password, salt, 64);
  const encoded = salt.toString('hex') + ':' + hash.toString('hex');
  return {
    login,
    password,
    encoded,
    readers: parseStandaloneReaders(JSON.stringify({ [login]: encoded })),
    authorization: 'Basic ' + Buffer.from(login + ':' + password).toString('base64'),
  };
};

interface CallResult {
  readonly status: number;
  readonly headers: Record<string, string | string[] | undefined>;
  readonly body: Buffer;
}

const call = (
  port: number,
  options: {
    readonly method?: string;
    readonly path?: string;
    readonly headers?: Record<string, string>;
    readonly body?: string | Buffer | readonly Buffer[];
    readonly servername?: string | null;
    readonly rejectUnauthorized?: boolean;
    readonly ca?: string;
  },
): Promise<CallResult> =>
  new Promise((resolve, reject) => {
    const request = httpsRequest(
      {
        host: '127.0.0.1',
        port,
        method: options.method ?? 'GET',
        path: options.path ?? '/',
        headers: {
          host: 'dashboard.test',
          ...options.headers,
        },
        ca: options.ca,
        servername:
          options.servername === null ? undefined : (options.servername ?? 'dashboard.test'),
        rejectUnauthorized: options.rejectUnauthorized ?? true,
      },
      (response) => {
        const chunks: Buffer[] = [];
        response.on('data', (chunk: Buffer) => chunks.push(chunk));
        response.on('end', () => {
          resolve({
            status: response.statusCode ?? 0,
            headers: response.headers,
            body: Buffer.concat(chunks),
          });
        });
      },
    );
    request.on('error', reject);
    if (Array.isArray(options.body)) {
      for (const chunk of options.body) request.write(chunk);
      request.end();
    } else {
      request.end(options.body);
    }
  });

const serverFixture = async (overrides: Partial<StandaloneServerOptions> = {}) => {
  const tls = certificate();
  const alice = reader('alice', 'correct horse');
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-app-'));
  const database = openStandaloneDatabase(join(root, 'state.sqlite'), 'core');
  const evidence = createFileEvidenceBucket(join(root, 'evidence'));
  const env = {
    REVIEW_DB: database,
    EVIDENCE_BUCKET: evidence,
    SCM_PLATFORM: 'gitea',
    WEBHOOK_SECRET: 'webhook-secret',
    GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
    GITEA_BASE_URL: 'https://forge.test/forge',
    GITEA_BOT_TOKEN: 'bot-token',
    DASHBOARD_ORIGIN: dashboardOrigin,
    RUNNER_CALLBACK_TOKEN: 'callback-token',
    RUNNER_AUTH_TOKEN: 'runner-auth',
    INFERENCE_RELAY: {
      catalog: async () => ({
        routes: [],
        efforts: {},
        lastAttemptAt: null,
        lastSuccessAt: null,
        rejected: 0,
        lastRefreshError: null,
      }),
      refreshCatalog: async () => undefined,
      issueV2: async () => ({ kind: 'invalid' as const }),
      revoke: async () => ({ kind: 'invalid' as const }),
      usage: async () => null,
      effortDetails: async () => null,
    },
    RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
  } as unknown as ApplicationEnv;
  const handlerCalls: Array<{ url?: string; method?: string }> = [];
  const dashboardHandler: StandaloneServerOptions['dashboardHandler'] = (request, response) => {
    handlerCalls.push({ url: request.url, method: request.method });
    response.statusCode = 200;
    response.setHeader('cache-control', 'no-store');
    response.end('dashboard:' + (request.url ?? ''));
  };
  const server = createStandaloneServer({
    env,
    dashboardOrigin,
    tls,
    readers: alice.readers,
    dashboardHandler,
    startScheduler: false,
    logger: () => undefined,
    ...overrides,
  });
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  onTestFinished(async () => {
    await server.drain(1000);
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { port: address.port, server, env, database, evidence, tls, alice, handlerCalls };
};

const fakeApplication = (
  calls: Array<{ url: string; method: string; login: string | undefined }>,
): Partial<StandaloneServerOptions> => {
  const createApplication: ApplicationFactory = (_env, dependencies) => ({
    async handle(request) {
      const url = new URL(request.url);
      const login = await dependencies.readerLogin?.(request);
      calls.push({ url: request.url, method: request.method, login });
      if (url.pathname === '/api/dashboard') {
        return Response.json(
          { path: url.pathname, login },
          { headers: { 'cache-control': 'no-store' } },
        );
      }
      if (url.pathname === '/webhooks/gitea' && request.method === 'POST') {
        return new Response(await request.text(), { status: 202 });
      }
      if (url.pathname === '/runner-claim' && request.method === 'HEAD') {
        return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
      }
      return null;
    },
  });
  return { createApplication };
};

describe('standalone app HTTPS server auth and routing', () => {
  it('requires strict SNI and Host before any route handling', async () => {
    const { port, tls, alice, handlerCalls } = await serverFixture();
    await expect(
      call(port, {
        path: '/api/dashboard',
        headers: { authorization: alice.authorization, host: 'other.test' },
        rejectUnauthorized: false,
      }),
    ).resolves.toMatchObject({ status: 421 });

    await expect(
      call(port, {
        path: '/',
        servername: 'other.test',
        rejectUnauthorized: false,
      }),
    ).rejects.toThrow();
    const noSni = await new Promise<'closed' | 'data'>((resolve, reject) => {
      const socket = tlsConnect({ host: '127.0.0.1', port, rejectUnauthorized: false });
      const timer = setTimeout(() => {
        socket.destroy();
        reject(new Error('No-SNI connection stayed open'));
      }, 1000);
      const finish = (result: 'closed' | 'data') => {
        clearTimeout(timer);
        socket.destroy();
        resolve(result);
      };
      socket.on('secureConnect', () => {
        socket.write('GET / HTTP/1.1\r\nHost: dashboard.test\r\nConnection: close\r\n\r\n');
      });
      socket.on('data', () => finish('data'));
      socket.on('close', () => finish('closed'));
      socket.on('error', () => finish('closed'));
    });
    expect(noSni).toBe('closed');

    const normal = await call(port, {
      path: '/',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(normal.status).toBe(200);
    expect(normal.body.toString()).toBe('dashboard:/');
    expect(handlerCalls).toHaveLength(1);
  });

  it('authenticates every browser path including assets and enforces read-only methods', async () => {
    const appCalls: Array<{ url: string; method: string; login: string | undefined }> = [];
    const { port, tls, alice, handlerCalls } = await serverFixture(fakeApplication(appCalls));
    for (const path of ['/', '/assets/app.js', '/api/dashboard', '/history', '/help']) {
      const response = await call(port, { path, ca: tls.cert });
      expect(response.status, path).toBe(401);
      expect(response.headers['www-authenticate']).toContain('Basic');
      expect(response.headers['cache-control']).toBe('no-store');
      expect(response.body).toHaveLength(0);
    }
    expect(handlerCalls).toEqual([]);
    expect(appCalls).toEqual([]);

    const asset = await call(port, {
      path: '/assets/app.js',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(asset.status).toBe(200);
    expect(asset.body.toString()).toBe('dashboard:/assets/app.js');

    const api = await call(port, {
      path: '/api/dashboard',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(api.status).toBe(200);
    expect(JSON.parse(api.body.toString())).toEqual({ path: '/api/dashboard', login: 'alice' });
    expect(appCalls).toEqual([
      { url: dashboardOrigin + '/assets/app.js', method: 'GET', login: 'alice' },
      { url: dashboardOrigin + '/api/dashboard', method: 'GET', login: 'alice' },
    ]);

    const readOnly = await call(port, {
      method: 'POST',
      path: '/api/dashboard',
      headers: { authorization: alice.authorization, 'content-type': 'application/json' },
      body: '{"cancel":true}',
      ca: tls.cert,
    });
    expect(readOnly.status).toBe(405);
    expect(readOnly.headers.allow).toBe('GET, HEAD');
    expect(readOnly.headers['cache-control']).toBe('no-store');
    expect(readOnly.body).toHaveLength(0);
    expect(appCalls).toHaveLength(2);

    for (const path of [
      '/a/../webhooks/gitea',
      '/%2e/webhooks/gitea',
      '/a/%2e%2e/webhooks/gitea',
      '/a/%2e%2e/runner-claim',
    ]) {
      const ambiguous = await call(port, {
        method: 'POST',
        path,
        body: '{}',
        ca: tls.cert,
      });
      expect(ambiguous.status, path).toBe(400);
    }
    expect(appCalls).toHaveLength(2);
  });

  it('bypasses browser Basic auth only for exact machine paths and methods', async () => {
    const appCalls: Array<{ url: string; method: string; login: string | undefined }> = [];
    const { port, tls, alice } = await serverFixture(fakeApplication(appCalls));
    const unauthorized = await call(port, {
      method: 'POST',
      path: '/webhooks/gitea',
      ca: tls.cert,
    });
    // Machine route reaches the application directly, which returns 202 here.
    expect(unauthorized.status).toBe(202);
    expect(unauthorized.body.toString()).toBe('');

    const head = await call(port, {
      method: 'HEAD',
      path: '/runner-claim',
      ca: tls.cert,
    });
    expect(head.status).toBe(204);
    expect(head.headers['cache-control']).toBe('no-store');

    for (const [method, path] of [
      ['GET', '/runner-claim'],
      ['POST', '/runner-claim/extra'],
      ['POST', '/webhooks/gitea/'],
      ['GET', '/webhooks/gitea'],
      ['POST', '/runner-callback/'],
      ['POST', '/runner-llm/issue'],
    ] as const) {
      const response = await call(port, {
        method,
        path,
        ...(method === 'POST' ? { body: '{}' } : {}),
        ca: tls.cert,
      });
      expect(response.status, `${method} ${path}`).toBe(401);
    }

    const authenticatedInstead = await call(port, {
      method: 'POST',
      path: '/runner-claim/extra',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(authenticatedInstead.status).toBe(405);
    const unhandledApi = await call(port, {
      path: '/api',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(unhandledApi.status).toBe(404);
    expect(unhandledApi.headers['cache-control']).toBe('no-store');
    expect(appCalls.map((entry) => entry.method + ' ' + new URL(entry.url).pathname)).toEqual([
      'POST /webhooks/gitea',
      'HEAD /runner-claim',
      'GET /api',
    ]);
  });

  it('rate limits failed Basic authentication with Retry-After', async () => {
    let clock = 1_000_000;
    const { port, tls } = await serverFixture({
      rateLimit: { maxFailures: 2, windowMs: 60_000, now: () => clock },
    });
    const wrong = 'Basic ' + Buffer.from('alice:wrong').toString('base64');
    for (let attempt = 0; attempt < 2; attempt++) {
      const response = await call(port, {
        path: '/',
        headers: { authorization: wrong },
        ca: tls.cert,
      });
      expect(response.status).toBe(401);
    }
    const limited = await call(port, {
      path: '/',
      headers: { authorization: wrong },
      ca: tls.cert,
    });
    expect(limited.status).toBe(429);
    expect(limited.headers['retry-after']).toBe('60');
    expect(limited.headers['cache-control']).toBe('no-store');
    const valid = reader('alice', 'correct horse');
    // Rate limiting occurs before credential verification for the blocked client.
    const stillBlocked = await call(port, {
      path: '/',
      headers: { authorization: valid.authorization },
      ca: tls.cert,
    });
    expect(stillBlocked.status).toBe(429);
  });

  it('rate limits signed webhook submissions separately from Basic auth', async () => {
    let clock = 2_000_000;
    const appCalls: Array<{ url: string; method: string; login: string | undefined }> = [];
    const { port, tls, alice } = await serverFixture({
      ...fakeApplication(appCalls),
      rateLimit: { maxFailures: 1, windowMs: 60_000, now: () => clock },
      webhookRateLimit: { maxRequests: 2, windowMs: 60_000, now: () => clock },
    });
    for (let attempt = 0; attempt < 2; attempt++) {
      const webhook = await call(port, {
        method: 'POST',
        path: '/webhooks/gitea',
        body: '{}',
        ca: tls.cert,
      });
      expect(webhook.status).toBe(202);
    }
    const webhookLimited = await call(port, {
      method: 'POST',
      path: '/webhooks/gitea',
      body: '{}',
      ca: tls.cert,
    });
    expect(webhookLimited.status).toBe(429);
    expect(webhookLimited.headers['retry-after']).toBe('60');
    const page = await call(port, {
      path: '/',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(page.status).toBe(200);

    const second = await serverFixture({
      ...fakeApplication([]),
      rateLimit: { maxFailures: 1, windowMs: 60_000, now: () => clock },
      webhookRateLimit: { maxRequests: 5, windowMs: 60_000, now: () => clock },
    });
    const wrong = 'Basic ' + Buffer.from('alice:wrong').toString('base64');
    for (let attempt = 0; attempt < 2; attempt++) {
      const failed = await call(second.port, {
        path: '/',
        headers: { authorization: wrong },
        ca: second.tls.cert,
      });
      expect(failed.status, String(attempt)).toBe(attempt === 0 ? 401 : 429);
    }
    const webhookStillOpen = await call(second.port, {
      method: 'POST',
      path: '/webhooks/gitea',
      body: '{}',
      ca: second.tls.cert,
    });
    expect(webhookStillOpen.status).toBe(202);
  });

  it('supplies SSR internal reads only for same-origin GET /api/ through ALS', async () => {
    const appCalls: Array<{ url: string; method: string; login: string | undefined }> = [];
    const observed: {
      readType: string;
      session?: unknown;
      rejections: string[];
      marker?: unknown;
    } = { readType: 'none', rejections: [] };
    const tls = certificate();
    const alice = reader('alice', 'correct horse');
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-app-als-'));
    const database = openStandaloneDatabase(join(root, 'state.sqlite'), 'core');
    const server = createStandaloneServer({
      env: {
        REVIEW_DB: database,
        EVIDENCE_BUCKET: createFileEvidenceBucket(join(root, 'evidence')),
        SCM_PLATFORM: 'gitea',
        WEBHOOK_SECRET: 'webhook-secret',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_BOT_TOKEN: 'bot-token',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RUNNER_CALLBACK_TOKEN: 'callback-token',
        RUNNER_AUTH_TOKEN: 'runner-auth',
        INFERENCE_RELAY: {
          catalog: async () => ({
            routes: [],
            efforts: {},
            lastAttemptAt: null,
            lastSuccessAt: null,
            rejected: 0,
            lastRefreshError: null,
          }),
          refreshCatalog: async () => undefined,
          issueV2: async () => ({ kind: 'invalid' as const }),
          revoke: async () => ({ kind: 'invalid' as const }),
          usage: async () => null,
          effortDetails: async () => null,
        },
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
      } as unknown as ApplicationEnv,
      dashboardOrigin,
      tls,
      readers: alice.readers,
      startScheduler: false,
      logger: () => undefined,
      ...fakeApplication(appCalls),
      dashboardHandler: async (request, response) => {
        const context = (globalThis as unknown as Record<PropertyKey, unknown>)[
          Symbol.for('compte-rendu.context')
        ] as { getStore?: () => unknown } | undefined;
        const read = context?.getStore?.();
        observed.readType = typeof read;
        observed.marker = (request as unknown as Record<PropertyKey, unknown>)[
          Symbol.for('compte-rendu.read')
        ];
        const internalRead = read as (request: Request) => Promise<Response>;
        const session = await internalRead(
          new Request(dashboardOrigin + '/api/dashboard?view=current', {
            headers: { accept: 'application/json' },
          }),
        );
        observed.session = await session.json();
        for (const bad of [
          new Request(dashboardOrigin + '/api/dashboard', { method: 'POST' }),
          new Request('https://other.test/api/dashboard'),
          new Request(dashboardOrigin + '/not-api'),
        ]) {
          await internalRead(bad).then(
            () => observed.rejections.push('resolved'),
            () => observed.rejections.push('rejected'),
          );
        }
        response.setHeader('cache-control', 'no-store');
        response.end(JSON.stringify(observed));
      },
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    onTestFinished(async () => {
      await server.drain(1000);
      database.close();
      rmSync(root, { recursive: true, force: true });
    });
    const response = await call(address.port, {
      path: '/',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(response.status).toBe(200);
    expect(JSON.parse(response.body.toString())).toEqual({
      readType: 'function',
      session: { path: '/api/dashboard', login: 'alice' },
      rejections: ['rejected', 'rejected', 'rejected'],
    });
    expect(appCalls).toEqual([
      // Page request first passes through the application edge.
      expect.objectContaining({ url: dashboardOrigin + '/', method: 'GET', login: 'alice' }),
      {
        url: dashboardOrigin + '/api/dashboard?view=current',
        method: 'GET',
        login: 'alice',
      },
    ]);
  });
});

const pr = {
  number: 4,
  state: 'open',
  draft: false,
  html_url: 'https://forge.test/team/project/pulls/4',
  base: { repo_id: 7, sha: '1'.repeat(40), ref: 'main' },
  head: { repo_id: 7, sha: '2'.repeat(40), ref: 'feature' },
};

const syntheticGitea = () => {
  const statuses: unknown[] = [];
  const calls: string[] = [];
  const reviews: Array<{
    id: number;
    state: string;
    commit_id: string;
    body: string;
    user: { login: string };
  }> = [];
  const transport: NonNullable<ApplicationEnv['GITEA']> = {
    async fetch(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      calls.push(request.method + ' ' + url.pathname);
      if (request.headers.get('authorization') !== 'token bot-token') {
        return new Response(null, { status: 401 });
      }
      const path = url.pathname.replace(/^\/forge\/api\/v1\//, '');
      if (request.method === 'GET' && path === 'repositories/7') {
        return Response.json({
          id: 7,
          full_name: 'team/project',
          private: true,
          html_url: 'https://forge.test/team/project',
        });
      }
      if (request.method === 'GET' && path === 'repos/team/project/pulls/4') {
        return Response.json(pr);
      }
      if (request.method === 'GET' && path === 'user') {
        return Response.json({ id: 1, login: 'bot' });
      }
      if (request.method === 'POST' && path.startsWith('repos/team/project/statuses/')) {
        statuses.push(await request.json());
        return Response.json({}, { status: 201 });
      }
      if (path === 'repos/team/project/pulls/4/reviews') {
        if (request.method === 'GET') {
          return Response.json([], { headers: { 'X-Total-Count': '0' } });
        }
        if (request.method === 'POST') {
          const body = (await request.json()) as Record<string, string>;
          const review = {
            id: reviews.length + 1,
            state: body.event ?? '',
            commit_id: body.commit_id ?? '',
            body: body.body ?? '',
            user: { login: 'bot' },
          };
          reviews.push(review);
          return Response.json(review);
        }
      }
      return new Response(null, { status: 404 });
    },
  };
  return { fetch: transport.fetch.bind(transport), statuses, reviews, calls };
};

const syntheticFixture = async () => {
  const tls = certificate();
  const alice = reader('alice', 'correct horse');
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-synthetic-'));
  const database = openStandaloneDatabase(join(root, 'state.sqlite'), 'core');
  const evidence = createFileEvidenceBucket(join(root, 'evidence'));
  const gitea = syntheticGitea();
  const env = {
    REVIEW_DB: database,
    EVIDENCE_BUCKET: evidence,
    SCM_PLATFORM: 'gitea',
    WEBHOOK_SECRET: 'webhook-secret',
    GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
    GITEA_BASE_URL: 'https://forge.test/forge',
    GITEA_BOT_TOKEN: 'bot-token',
    GITEA: gitea,
    DASHBOARD_ORIGIN: dashboardOrigin,
    RUNNER_CALLBACK_TOKEN: 'callback-token',
    RUNNER_AUTH_TOKEN: 'runner-auth',
    RUNNER: { fetch: async () => new Response(null, { status: 404 }) },
    INFERENCE_RELAY: {
      catalog: async () => ({
        routes: [],
        efforts: {},
        lastAttemptAt: null,
        lastSuccessAt: null,
        rejected: 0,
        lastRefreshError: null,
      }),
      refreshCatalog: async () => undefined,
      issueV2: async () => ({ kind: 'invalid' as const }),
      revoke: async () => ({ kind: 'invalid' as const }),
      usage: async () => null,
      effortDetails: async () => null,
    },
    RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
  } as unknown as ApplicationEnv;
  const server = createStandaloneServer({
    env,
    dashboardOrigin,
    tls,
    readers: alice.readers,
    dashboardHandler: (request, response) => {
      response.statusCode = 404;
      response.setHeader('cache-control', 'no-store');
      response.end();
    },
    startScheduler: false,
    logger: () => undefined,
  });
  const address = await server.listen({ host: '127.0.0.1', port: 0 });
  onTestFinished(async () => {
    await server.drain(1000);
    database.close();
    rmSync(root, { recursive: true, force: true });
  });
  return { port: address.port, tls, env, database, evidence, gitea };
};

const webhookRequest = (
  port: number,
  tls: { cert: string },
  options: {
    readonly body: string | Buffer;
    readonly chunks?: readonly Buffer[];
    readonly signature?: string;
    readonly event?: string;
    readonly delivery?: string;
    readonly path?: string;
  },
) =>
  call(port, {
    method: 'POST',
    path: options.path ?? '/webhooks/gitea',
    headers: {
      'content-type': 'application/json',
      'x-gitea-event': options.event ?? 'pull_request',
      'x-gitea-delivery': options.delivery ?? crypto.randomUUID(),
      'x-gitea-signature':
        options.signature ??
        createHmac('sha256', 'webhook-secret').update(options.body).digest('hex'),
    },
    body: options.chunks ?? [Buffer.from(options.body)],
    ca: tls.cert,
  });

describe('standalone app synthetic Gitea lifecycle', () => {
  it('accepts a signed webhook, returns a Runner claim, and publishes a callback', async () => {
    const { port, tls, database, evidence, gitea } = await syntheticFixture();
    const body = JSON.stringify({ action: 'opened', repository: { id: 7 }, pull_request: pr });
    const webhook = await webhookRequest(port, tls, { body, delivery: 'delivery-1' });
    expect(webhook.status, JSON.stringify(gitea.calls)).toBe(202);

    // Auth failures never reach Core or issue work.
    const badSignature = await webhookRequest(port, tls, {
      body,
      delivery: 'delivery-bad',
      signature: '0'.repeat(64),
    });
    expect(badSignature.status).toBe(400);
    const unauthorizedClaim = await call(port, {
      method: 'POST',
      path: '/runner-claim',
      ca: tls.cert,
    });
    expect(unauthorizedClaim.status).toBe(401);
    const wrongBearer = await call(port, {
      method: 'POST',
      path: '/runner-claim',
      headers: { authorization: 'Bearer wrong-token' },
      ca: tls.cert,
    });
    expect(wrongBearer.status).toBe(401);

    const claim = await call(port, {
      method: 'POST',
      path: '/runner-claim',
      headers: { authorization: 'Bearer callback-token' },
      ca: tls.cert,
    });
    expect(claim.status).toBe(200);
    const input = JSON.parse(claim.body.toString()) as {
      id: string;
      runId: string;
      attempt: number;
      baseSha: string;
      headSha: string;
      scm: string;
      repositoryName: string;
    };
    expect(input).toMatchObject({
      scm: 'gitea',
      repositoryName: 'team/project',
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
    });
    expect(gitea.statuses).toContainEqual(
      expect.objectContaining({
        state: 'pending',
        target_url: dashboardOrigin + '/jobs/' + input.runId,
      }),
    );

    const callback = JSON.stringify({
      version: 2,
      id: input.id,
      runId: input.runId,
      attempt: input.attempt,
      baseSha: input.baseSha,
      headSha: input.headSha,
      status: 'succeeded',
      stage: 'cleanup',
      sandbox: { cleanup: 'destroyed' },
      evidence: { id: 'evidence-1', status: 'complete' },
      timestamps: {
        executionStartedAt: '2026-09-01T00:00:01.000Z',
        submissionCompletedAt: '2026-09-01T00:00:02.000Z',
        cleanupCompletedAt: '2026-09-01T00:00:03.000Z',
      },
      result: {
        version: 2,
        decision: 'comment',
        markdown: '## Review:\n\nNo defects found.\n',
      },
    });
    const unauthorizedCallback = await call(port, {
      method: 'POST',
      path: '/runner-callback',
      headers: { 'content-type': 'application/json' },
      body: callback,
      ca: tls.cert,
    });
    expect(unauthorizedCallback.status).toBe(401);
    const callbackResponse = await call(port, {
      method: 'POST',
      path: '/runner-callback',
      headers: {
        authorization: 'Bearer callback-token',
        'content-type': 'application/json',
      },
      body: callback,
      ca: tls.cert,
    });
    expect(callbackResponse.status).toBe(202);
    expect(gitea.reviews).toMatchObject([
      {
        state: 'COMMENT',
        commit_id: pr.head.sha,
        body: expect.stringContaining('<!-- compte-rendu:run:' + input.runId + ' -->'),
      },
    ]);
    expect(gitea.statuses.at(-1)).toMatchObject({ state: 'success' });
    const outcome = await createD1ReviewStateStore(database).getRunOutcome(input.runId);
    expect(outcome).toMatchObject({ status: 'completed', decision: 'comment' });
    await expect(
      readPublicationRecord(evidence, { runId: input.runId, jobId: input.id, attempt: 1 }),
    ).resolves.toMatchObject({ kind: 'valid' });
  });

  it('preserves raw HMAC bytes and bounds oversized chunked webhook bodies', async () => {
    const { port, tls } = await syntheticFixture();
    const raw = '{\n  "zen" : "héllo ☃",\n  "action": "push"\n}\n';
    const ignored = await webhookRequest(port, tls, {
      body: raw,
      event: 'push',
      chunks: [Buffer.from(raw.slice(0, 10)), Buffer.from(raw.slice(10))],
    });
    expect(ignored.status).toBe(204);
    expect(ignored.body).toHaveLength(0);

    const oversizedBody = Buffer.alloc(256 * 1024 + 1, 0x61);
    const oversized = await webhookRequest(port, tls, {
      body: oversizedBody,
      event: 'push',
      chunks: [
        oversizedBody.subarray(0, 64 * 1024),
        oversizedBody.subarray(64 * 1024, 128 * 1024),
        oversizedBody.subarray(128 * 1024, 200 * 1024),
        oversizedBody.subarray(200 * 1024),
      ],
    }).catch((error: unknown) => error);
    expect(oversized).toMatchObject({ status: 413 });

    const oversizedProgress = await call(port, {
      method: 'POST',
      path: '/runner-progress',
      headers: { authorization: 'Bearer callback-token', 'content-type': 'application/json' },
      body: [Buffer.alloc(8 * 1024, 0x61), Buffer.alloc(8 * 1024 + 1, 0x61)],
      ca: tls.cert,
    });
    expect(oversizedProgress.status).toBe(413);
    expect(oversizedProgress.headers['cache-control']).toBe('no-store');
  });
});

describe('standalone app scheduler and bounded drain', () => {
  it('runs the application scheduled task every minute and stops on drain', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    onTestFinished(() => {
      vi.useRealTimers();
    });
    const scheduled: number[] = [];
    const { port, tls, alice } = await serverFixture({
      startScheduler: true,
      runScheduled: async ({ scheduledTime }) => {
        scheduled.push(scheduledTime);
      },
    });
    expect(scheduled).toEqual([]);
    await vi.advanceTimersByTimeAsync(59_999);
    expect(scheduled).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await Promise.resolve();
    expect(scheduled).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(60_000);
    await Promise.resolve();
    expect(scheduled).toHaveLength(2);

    const response = await call(port, {
      path: '/',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(response.status).toBe(200);
  });

  it('waits for in-flight background work and bounds a stuck drain', async () => {
    let release!: () => void;
    const background = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tls = certificate();
    const alice = reader('alice', 'correct horse');
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-drain-'));
    const database = openStandaloneDatabase(join(root, 'state.sqlite'), 'core');
    let started!: () => void;
    const startedPromise = new Promise<void>((resolve) => {
      started = resolve;
    });
    const server = createStandaloneServer({
      env: {
        REVIEW_DB: database,
        EVIDENCE_BUCKET: createFileEvidenceBucket(join(root, 'evidence')),
        SCM_PLATFORM: 'gitea',
        WEBHOOK_SECRET: 'webhook-secret',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_BOT_TOKEN: 'bot-token',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RUNNER_CALLBACK_TOKEN: 'callback-token',
        RUNNER_AUTH_TOKEN: 'runner-auth',
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
      } as unknown as ApplicationEnv,
      dashboardOrigin,
      tls,
      readers: alice.readers,
      dashboardHandler: () => undefined,
      startScheduler: false,
      logger: () => undefined,
      createApplication: () => ({
        async handle(request, context) {
          if (new URL(request.url).pathname === '/api/background') {
            context?.waitUntil(
              background.then(() => {
                started();
              }),
            );
            return Response.json({ queued: true });
          }
          if (new URL(request.url).pathname === '/api/slow') {
            await new Promise((resolve) => setTimeout(resolve, 40));
            return Response.json({ slow: true });
          }
          return null;
        },
      }),
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    onTestFinished(async () => {
      await server.drain(1000);
      database.close();
      rmSync(root, { recursive: true, force: true });
    });
    const queued = await call(address.port, {
      path: '/api/background',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(queued.status).toBe(200);
    release();
    await startedPromise;
    const drained = await server.drain(1000);
    expect(drained).toEqual({ drained: true });
  });

  it('returns after the drain bound when work cannot finish', async () => {
    const tls = certificate();
    const alice = reader('alice', 'correct horse');
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-drain-bound-'));
    const database = openStandaloneDatabase(join(root, 'state.sqlite'), 'core');
    const server = createStandaloneServer({
      env: {
        REVIEW_DB: database,
        EVIDENCE_BUCKET: createFileEvidenceBucket(join(root, 'evidence')),
        SCM_PLATFORM: 'gitea',
        WEBHOOK_SECRET: 'webhook-secret',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_BOT_TOKEN: 'bot-token',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RUNNER_CALLBACK_TOKEN: 'callback-token',
        RUNNER_AUTH_TOKEN: 'runner-auth',
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
      } as unknown as ApplicationEnv,
      dashboardOrigin,
      tls,
      readers: alice.readers,
      dashboardHandler: () => undefined,
      startScheduler: false,
      logger: () => undefined,
      createApplication: () => ({
        async handle() {
          await new Promise(() => undefined);
          return null;
        },
      }),
    });
    const address = await server.listen({ host: '127.0.0.1', port: 0 });
    onTestFinished(async () => {
      await server.drain(100);
      database.close();
      rmSync(root, { recursive: true, force: true });
    });
    const pending = call(address.port, {
      path: '/api/stuck',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    }).catch((error: unknown) => error);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const startedAt = Date.now();
    const result = await server.drain(80);
    const elapsed = Date.now() - startedAt;
    expect(result).toEqual({ drained: false });
    expect(elapsed).toBeLessThan(500);
    await pending;
  });
});

describe('standalone runtime wiring', () => {
  it('builds the Gitea application environment with SQLite, evidence and fixed bindings', async () => {
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-runtime-'));
    const secretsRoot = join(root, 'secrets');
    mkdirSync(secretsRoot, { recursive: true });
    const [login, encoded] = (() => {
      const salt = randomBytes(16);
      const hash = scryptSync('correct horse', salt, 64);
      return ['alice', salt.toString('hex') + ':' + hash.toString('hex')] as const;
    })();
    for (const [name, value] of Object.entries({
      READERS: JSON.stringify({ [login]: encoded }),
      GITEA_BOT_TOKEN: 'bot-token',
      WEBHOOK_SECRET: 'webhook-secret',
      RUNNER_CALLBACK_TOKEN: 'callback-token',
      RUNNER_AUTH_TOKEN: 'runner-auth',
      RELAY_CONTROL_TOKEN: 'relay-token',
      'tls.crt': 'cert-data',
      'tls.key': 'key-data',
      'runner-ca.crt': 'ca-data',
      'runner-client.crt': 'client-cert',
      'runner-client.key': 'client-key',
    })) {
      writeFileSync(join(secretsRoot, name), value);
    }
    const options = {
      env: {
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_PUBLIC_URL: 'https://git.corp.example/',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
        RUNNER_ORIGIN: 'https://runner.test:8443',
        RELAY_CONTROL_URL: 'http://172.29.51.3:8080',
      },
      secretsRoot,
      dataRoot: join(root, 'data'),
    };
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const { loadStandaloneConfig } = await import('../apps/standalone/src/app-config');
    const config = loadStandaloneConfig(options);
    mkdirSync(config.dataRoot, { recursive: true, mode: 0o700 });
    const database = openStandaloneDatabase(config.databasePath, 'core');
    try {
      const evidence = createFileEvidenceBucket(config.evidencePath);
      const relay = {
        catalog: async () => ({
          routes: [],
          efforts: {},
          lastAttemptAt: null,
          lastSuccessAt: null,
          rejected: 0,
          lastRefreshError: null,
        }),
        refreshCatalog: async () => undefined,
        issueV2: async () => ({ kind: 'invalid' as const }),
        revoke: async () => ({ kind: 'invalid' as const }),
        usage: async () => null,
        effortDetails: async () => null,
      } satisfies NonNullable<CoreWorkerEnv['INFERENCE_RELAY']>;
      const env = createStandaloneApplicationEnv({
        config,
        database,
        evidence,
        relay,
      });
      expect(env).toMatchObject({
        SCM_PLATFORM: 'gitea',
        WEBHOOK_SECRET: 'webhook-secret',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_PUBLIC_URL: 'https://git.corp.example/',
        GITEA_BOT_TOKEN: 'bot-token',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RUNNER_CALLBACK_TOKEN: 'callback-token',
        RUNNER_AUTH_TOKEN: 'runner-auth',
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
        INFERENCE_RELAY: relay,
        REVIEW_DB: database,
        EVIDENCE_BUCKET: evidence,
      });
      expect(typeof (env.GITEA as { fetch?: unknown }).fetch).toBe('function');
      expect(typeof (env.RUNNER as { fetch?: unknown }).fetch).toBe('function');
    } finally {
      database.close();
    }
  });

  it('sets ORIGIN before dynamically importing the adapter-node handler', async () => {
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-handler-'));
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    mkdirSync(join(root, 'apps/dashboard/build'), { recursive: true });
    writeFileSync(
      join(root, 'apps/dashboard/build/handler.js'),
      'export const handler = (req, res, next) => { res.end(process.env.ORIGIN ?? ""); };\n',
    );
    const previous = process.env.ORIGIN;
    try {
      const handler = await loadDashboardHandler('https://dash.example:8443', root);
      expect(process.env.ORIGIN).toBe('https://dash.example:8443');
      expect(typeof handler).toBe('function');
      await expect(
        loadDashboardHandler('https://dash.example', join(root, 'missing')),
      ).rejects.toThrow();
      expect(process.env.ORIGIN).toBe('https://dash.example');
    } finally {
      if (previous === undefined) delete process.env.ORIGIN;
      else process.env.ORIGIN = previous;
    }
  });

  it('starts the real server with configured secrets, SQLite, evidence and reader auth', async () => {
    const tls = certificate();
    const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-runtime-start-'));
    const secretsRoot = join(root, 'secrets');
    mkdirSync(secretsRoot, { recursive: true });
    const alice = reader('alice', 'correct horse');
    for (const [name, value] of Object.entries({
      READERS: JSON.stringify({ [alice.login]: alice.encoded }),
      GITEA_BOT_TOKEN: 'bot-token',
      WEBHOOK_SECRET: 'webhook-secret',
      RUNNER_CALLBACK_TOKEN: 'callback-token',
      RUNNER_AUTH_TOKEN: 'runner-auth',
      RELAY_CONTROL_TOKEN: 'relay-token',
      'tls.crt': tls.cert,
      'tls.key': tls.key,
      'runner-ca.crt': 'ca-data',
      'runner-client.crt': 'client-cert',
      'runner-client.key': 'client-key',
    })) {
      writeFileSync(join(secretsRoot, name), value);
    }
    onTestFinished(() => rmSync(root, { recursive: true, force: true }));
    const runtime = await createStandaloneRuntime({
      env: {
        GITEA_BASE_URL: 'https://forge.test/forge',
        GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
        DASHBOARD_ORIGIN: dashboardOrigin,
        RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
        RUNNER_ORIGIN: 'https://runner.test:8443',
        RELAY_CONTROL_URL: 'http://127.0.0.1:9',
      },
      secretsRoot,
      dataRoot: join(root, 'data'),
      loadDashboardHandler: async (origin) => {
        process.env.ORIGIN = origin;
        return (request, response) => {
          response.statusCode = 200;
          response.setHeader('cache-control', 'no-store');
          response.end('page:' + process.env.ORIGIN + ':' + request.url);
        };
      },
      serverOptions: { startScheduler: false, logger: () => undefined },
    });
    const address = await runtime.server.listen({ host: '127.0.0.1', port: 0 });
    onTestFinished(async () => {
      await runtime.close(1000);
    });
    const session = await call(address.port, {
      path: '/api/session',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(session.status).toBe(200);
    expect(session.headers['cache-control']).toBe('no-store');
    expect(JSON.parse(session.body.toString())).toEqual({
      signedIn: true,
      account: { login: 'alice' },
      operator: false,
    });
    const page = await call(address.port, {
      path: '/history',
      headers: { authorization: alice.authorization },
      ca: tls.cert,
    });
    expect(page.status).toBe(200);
    expect(page.body.toString()).toBe('page:' + dashboardOrigin + ':/history');
  });
});
