import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createRunner } from '../apps/runner/src/runner';
import { createRelayLlmServiceClient } from '../apps/runner/src/llm-service-client';
import type { SandboxJobSpec } from '../apps/runner/src/sandbox-runtime';
import { createClaimExecution } from './support/runner-execution';

const evidenceRoots: string[] = [];

const evidenceRoot = async () => {
  const root = await mkdtemp(join(tmpdir(), 'cr-relay-runner-'));
  evidenceRoots.push(root);
  return root;
};

afterEach(async () => {
  vi.unstubAllEnvs();
  for (const root of evidenceRoots.splice(0)) await rm(root, { recursive: true, force: true });
});

const relayModelConfig = (baseUrl = 'https://relay.example/v1') =>
  JSON.stringify({
    id: 'opencode-go/deepseek-review',
    baseUrl,
    definition: { name: 'DeepSeek review' },
  });

const relayBaseOptions = (baseUrl = 'https://relay.example/v1') => ({
  authToken: 'runner-test-token',
  callbackUrl: 'https://ingress.test/runner-callback',
  callbackToken: 'callback-token',
  callbackFetch: async () => new Response(null, { status: 204 }),
  claimUrl: '',
  modelConfig: relayModelConfig(baseUrl),
});

describe('Runner relay control client', () => {
  it('uses the callback credential for issue, revoke and usage on the relay control paths', async () => {
    const requests: Array<{ path: string; authorization?: string; body: unknown }> = [];
    const server = createServer(async (incoming, outgoing) => {
      const chunks: Buffer[] = [];
      for await (const chunk of incoming) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
      const authorization = incoming.headers.authorization;
      requests.push({
        path: incoming.url ?? '',
        ...(typeof authorization === 'string' ? { authorization } : {}),
        body,
      });
      if (incoming.url === '/runner-llm/issue-v2') {
        outgoing.writeHead(201, { 'content-type': 'application/json' });
        outgoing.end(
          JSON.stringify({
            token: 'job-bearer',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            descriptors: [
              { routeId: 'reviewer-a', profile: 'chat', upstreamModel: 'reviewer-a-native' },
              { routeId: 'reviewer-b', profile: 'chat', upstreamModel: 'reviewer-b-native' },
            ],
          }),
        );
        return;
      }
      if (incoming.url === '/runner-llm/revoke') {
        outgoing.writeHead(204);
        outgoing.end();
        return;
      }
      if (incoming.url === '/runner-llm/usage') {
        outgoing.writeHead(200, { 'content-type': 'application/json' });
        outgoing.end(JSON.stringify({ version: 1, models: [] }));
        return;
      }
      outgoing.writeHead(404);
      outgoing.end();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    if (address === null || typeof address === 'string') throw new Error('no relay listener');
    try {
      const client = createRelayLlmServiceClient({
        origin: `http://127.0.0.1:${address.port}`,
        token: 'relay-callback-token',
        fetch: globalThis.fetch,
      });
      const grant = await client.issue({ runId: 'run-1', jobId: 'job-1', attempt: 2 }, [
        'reviewer-a',
        'reviewer-b',
      ]);
      expect(grant.token).toBe('job-bearer');
      await client.revoke('job-1');
      await client.usage('job-1');

      expect(requests).toEqual([
        {
          path: '/runner-llm/issue-v2',
          authorization: 'Bearer relay-callback-token',
          body: {
            runId: 'run-1',
            jobId: 'job-1',
            attempt: 2,
            routes: ['reviewer-a', 'reviewer-b'],
          },
        },
        {
          path: '/runner-llm/revoke',
          authorization: 'Bearer relay-callback-token',
          body: { jobId: 'job-1' },
        },
        {
          path: '/runner-llm/usage',
          authorization: 'Bearer relay-callback-token',
          body: { jobId: 'job-1' },
        },
      ]);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  it('sanitizes issue, revoke and usage transport failures', async () => {
    const client = createRelayLlmServiceClient({
      origin: 'https://relay.example',
      token: 'relay-token',
      fetch: async () => {
        throw new Error('private relay diagnostic');
      },
    });
    const issue = client
      .issue({ runId: 'run-failure', jobId: 'job-failure', attempt: 1 }, ['reviewer-a'])
      .catch((error: unknown) => error);
    const usage = client.usage('job-failure').catch((error: unknown) => error);
    const revoke = client.revoke('job-failure').catch((error: unknown) => error);

    await expect(issue).resolves.toHaveProperty('message', 'LLM service grant unavailable');
    await expect(usage).resolves.toHaveProperty('message', 'LLM usage unavailable');
    await expect(revoke).resolves.toHaveProperty('message', 'LLM service control request failed');
    for (const error of await Promise.all([issue, usage, revoke])) {
      expect(String(error)).not.toContain('private relay diagnostic');
    }
  });

  it('maps a timed-out body read to the sanitized error and aborts the signal', async () => {
    vi.useFakeTimers();
    let aborted = false;
    let bodyStarted = false;
    let signalSeen = false;
    try {
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async (_input, init) => {
          signalSeen = init?.signal !== undefined;
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                bodyStarted = true;
                controller.enqueue(new TextEncoder().encode('{"version":1,'));
                init?.signal?.addEventListener('abort', () => {
                  aborted = true;
                  controller.error(new Error('aborted'));
                });
              },
            }),
            { status: 200, headers: { 'content-type': 'application/json' } },
          );
        },
      });
      const pending = client.usage('job-timeout').catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(5000);
      const error = await pending;

      expect(signalSeen).toBe(true);
      expect(bodyStarted).toBe(true);
      expect(aborted).toBe(true);
      expect(error).toHaveProperty('message', 'LLM usage unavailable');
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    [
      'a schema-invalid successful issue',
      () =>
        Response.json(
          {
            token: 'schema-token-canary',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            descriptors: [
              {
                routeId: 'reviewer-a',
                profile: 'custom-script',
                upstreamModel: 'reviewer-a-native',
              },
            ],
          },
          { status: 201 },
        ),
      'invalid-response',
    ],
    [
      'a route-set-mismatched successful issue',
      () =>
        Response.json(
          {
            token: 'route-set-token-canary',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            descriptors: [
              {
                routeId: 'other-route-body-canary',
                profile: 'chat',
                upstreamModel: 'other-native',
              },
            ],
          },
          { status: 201 },
        ),
      'invalid-response',
    ],
    [
      'an oversized successful issue',
      () =>
        new Response(
          JSON.stringify({
            token: 'oversized-token',
            expiresAt: new Date(Date.now() + 60_000).toISOString(),
            descriptors: [
              { routeId: 'reviewer-a', profile: 'chat', upstreamModel: 'reviewer-a-native' },
            ],
          }) + ' '.repeat(384 * 1024),
          { status: 201, headers: { 'content-type': 'application/json' } },
        ),
      'invalid-response',
    ],
    [
      'an HTTP-rejected issue',
      () => new Response('http-body-canary', { status: 503 }),
      'http-error',
    ],
    [
      'a transport-failed issue',
      () => {
        throw new Error('transport-message-canary');
      },
      'transport-error',
    ],
  ])('classifies %s without exposing the body or credential', async (_label, respond, reason) => {
    const client = createRelayLlmServiceClient({
      origin: 'https://relay.example',
      token: 'relay-token',
      fetch: async () => respond(),
    });
    const error = await client
      .issue({ runId: 'run-classify', jobId: 'job-classify', attempt: 1 }, ['reviewer-a'])
      .catch((value: unknown) => value);

    expect(error).toMatchObject({
      name: 'LlmGrantIssueError',
      message: 'LLM service grant unavailable',
      reason,
      ...(reason === 'http-error' ? { status: 503 } : {}),
    });
    expect(JSON.stringify(error)).not.toContain('canary');
  });

  const grantResponse = () =>
    Response.json(
      {
        token: 'job-token',
        expiresAt: new Date(Date.now() + 60_000).toISOString(),
        descriptors: [{ routeId: 'reviewer-a', profile: 'chat', upstreamModel: 'native' }],
      },
      { status: 201 },
    );

  it('accepts slow issuance within the 15 second grant deadline', async () => {
    vi.useFakeTimers();
    try {
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async () => {
          await new Promise((resolve) => setTimeout(resolve, 14_000));
          return grantResponse();
        },
      });
      const result = expect(
        client.issue({ runId: 'slow', jobId: 'slow', attempt: 1 }, ['reviewer-a']),
      ).resolves.toMatchObject({ token: 'job-token' });
      await vi.advanceTimersByTimeAsync(14_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('recovers interrupted issuance with the same job after a timeout and reset', async () => {
    vi.useFakeTimers();
    try {
      const identity = { runId: 'run-network', jobId: 'job-network', attempt: 2 };
      const start = Date.now();
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async (_input, init) => {
          const elapsed = Date.now() - start;
          if (elapsed < 15_000) return new Promise<Response>(() => undefined);
          if (elapsed < 21_000)
            throw new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
          expect(await new Response(init?.body).json()).toEqual({
            ...identity,
            routes: ['reviewer-a'],
          });
          return grantResponse();
        },
      });
      const result = expect(client.issue(identity, ['reviewer-a'])).resolves.toMatchObject({
        token: 'job-token',
      });
      await vi.advanceTimersByTimeAsync(24_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops on a grant conflict after losing the first response', async () => {
    vi.useFakeTimers();
    try {
      const start = Date.now();
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async () => {
          if (Date.now() === start) return new Promise<Response>(() => undefined);
          return new Response(null, { status: 409 });
        },
      });
      const result = expect(
        client.issue({ runId: 'lost', jobId: 'lost', attempt: 1 }, ['reviewer-a']),
      ).rejects.toMatchObject({ reason: 'http-error', status: 409 });
      await vi.advanceTimersByTimeAsync(18_000);
      await result;
    } finally {
      vi.useRealTimers();
    }
  });

  it('cancels grant backoff before the network recovers', async () => {
    vi.useFakeTimers();
    try {
      const controller = new AbortController();
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async () => new Promise<Response>(() => undefined),
      });
      const pending = client.issue(
        { runId: 'cancel', jobId: 'cancel', attempt: 1 },
        ['reviewer-a'],
        controller.signal,
      );
      await vi.advanceTimersByTimeAsync(16_000);
      controller.abort();
      await expect(pending).rejects.toMatchObject({ name: 'LlmGrantIssueError' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('classifies an issue timeout separately from transport and HTTP failures', async () => {
    vi.useFakeTimers();
    try {
      const client = createRelayLlmServiceClient({
        origin: 'https://relay.example',
        token: 'relay-token',
        fetch: async () => new Promise<Response>(() => undefined),
      });
      const pending = client
        .issue({ runId: 'run-timeout', jobId: 'job-timeout', attempt: 1 }, ['reviewer-a'])
        .catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(53_000);

      expect(await pending).toMatchObject({
        name: 'LlmGrantIssueError',
        reason: 'timeout',
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Runner relay configuration', () => {
  it.each([
    'http://relay.example/v1',
    'https://relay.example:8443/v1',
    'https://user:password@relay.example/v1',
    'https://relay.example/v1?token=private',
    'https://relay.example/v1#fragment',
    'https://*.relay.example/v1',
    'https://127.0.0.1/v1',
    'https://relay.example/v2',
    'https://relay.example/v1/chat/completions',
  ])('rejects an unsafe inference origin: %s', (baseUrl) => {
    expect(() => createRunner(relayBaseOptions(baseUrl))).toThrow();
  });

  it.each(['https://relay.example/v1', 'https://relay.example:443/v1'])(
    'accepts a strict HTTPS inference origin: %s',
    async (baseUrl) => {
      const runner = createRunner(relayBaseOptions(baseUrl));
      await runner.close();
    },
  );

  it('rejects the callback hostname as the inference hostname', () => {
    expect(() => createRunner(relayBaseOptions('https://ingress.test/v1'))).toThrow(
      /dedicated inference hostname/,
    );
  });

  it('fails startup without the callback transport settings', () => {
    expect(() =>
      createRunner({
        ...relayBaseOptions(),
        callbackUrl: undefined,
        callbackToken: undefined,
      }),
    ).toThrow();
  });

  it('rejects an http callback origin before transmitting the relay credential', () => {
    let transmitted = 0;
    expect(() =>
      createRunner({
        ...relayBaseOptions(),
        callbackUrl: 'http://insecure.example/runner-callback',
        callbackFetch: async () => {
          transmitted += 1;
          return new Response(null, { status: 204 });
        },
      }),
    ).toThrow(/HTTPS/);
    expect(transmitted).toBe(0);
  });

  it('ignores the retired local service socket setting', async () => {
    vi.stubEnv('RUNNER_LLM_SERVICE_SOCKET', 'relative/control.sock');
    const runner = createRunner(relayBaseOptions());
    await runner.close();
  });

  it.each([undefined, '2'])(
    'starts with RUNNER_LLM_GRANT_VERSION unset or 2: %s',
    async (value) => {
      vi.stubEnv('RUNNER_LLM_GRANT_VERSION', value ?? '');
      const runner = createRunner(relayBaseOptions());
      await runner.close();
    },
  );

  it.each(['1', '3'])('fails closed when RUNNER_LLM_GRANT_VERSION=%s', (value) => {
    vi.stubEnv('RUNNER_LLM_GRANT_VERSION', value);
    expect(() => createRunner(relayBaseOptions())).toThrow(/grant v1|RUNNER_LLM_GRANT_VERSION/);
  });
});

describe('Runner relay admission and recovery', () => {
  it("claims through a previous release's stale grant marker and generation", async () => {
    const root = await evidenceRoot();
    const jobId = 'stale-relay-job';
    const markerRoot = join(root, 'llm-grant-pending');
    await mkdir(markerRoot, { recursive: true, mode: 0o700 });
    await writeFile(
      join(markerRoot, `${createHash('sha256').update(jobId).digest('hex')}.marker`),
      JSON.stringify({
        version: 1,
        jobId,
        issuer: {
          transport: 'relay',
          origin: 'https://old.example',
          generation: 'generation-old',
        },
      }),
      { mode: 0o600 },
    );
    vi.stubEnv('RUNNER_LLM_RELAY_GENERATION', 'generation-old');
    const events: Array<Record<string, unknown>> = [];
    const execution = createClaimExecution();
    const runner = createRunner({
      destroyRetryDelaysMs: [0],
      ...relayBaseOptions(),
      evidenceRoot: root,
      claimUrl: 'https://ingress.test/runner-claim',
      claimIntervalMs: 1,
      claimFetch: execution.claimFetch,
      callbackFetch: execution.callbackFetch,
      process: async (_command, args) => ({
        exitCode: args[0] === 'ls' ? 0 : 1,
        stdout: '',
        timedOut: false,
        truncated: false,
      }),
      log: {
        record: async (event) => {
          events.push(event as Record<string, unknown>);
        },
      },
    });
    try {
      await vi.waitFor(() => expect(execution.claimRequests.length).toBeGreaterThan(0));
      expect(events.filter((event) => event.outcome === 'claim')).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  it('fails a relay claim without a frozen selection before checkout', async () => {
    const commands: string[] = [];
    const execution = createClaimExecution({ reviewConfiguration: null });
    const runner = createRunner({
      destroyRetryDelaysMs: [0],
      ...relayBaseOptions(),
      evidenceRoot: await evidenceRoot(),
      claimUrl: 'https://ingress.test/runner-claim',
      claimIntervalMs: 1,
      claimFetch: execution.claimFetch,
      callbackFetch: execution.callbackFetch,
      process: async (_command, args) => {
        commands.push([...args].join(' '));
        return { exitCode: 0, stdout: '', timedOut: false, truncated: false };
      },
    });
    try {
      execution.enqueue({
        id: 'relay-no-selection',
        runId: 'run-relay-no-selection',
        attempt: 1,
        repositoryName: 'acme/reviewed',
        pullRequestNumber: 42,
        repositoryUrl: 'https://github.com/acme/reviewed.git',
        baseSha: '1111111111111111111111111111111111111111',
        headSha: '2222222222222222222222222222222222222222',
        repositoryReadToken: 'github-read-token',
      });
      const terminal = await execution.waitForTerminal('relay-no-selection');
      expect(terminal.terminal).toMatchObject({
        status: 'failed',
        failure: { reason: 'configuration' },
      });
      expect(
        commands.filter(
          (command) =>
            !command.startsWith('ls') &&
            !command.startsWith('policy ls') &&
            !command.startsWith('secret ls'),
        ),
      ).toEqual([]);
    } finally {
      await runner.close();
    }
  });

  it('runs a relay job over the authenticated HTTPS relay with a frozen selection', async () => {
    const root = await evidenceRoot();
    const specs: SandboxJobSpec[] = [];
    const issued: Array<Record<string, unknown>> = [];
    const revoked: string[] = [];
    let injectedToken = '';
    const baseSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    const execution = createClaimExecution();
    const runner = createRunner({
      destroyRetryDelaysMs: [0],
      ...relayBaseOptions('https://inference.example/v1'),
      evidenceRoot: root,
      claimUrl: 'https://ingress.test/runner-claim',
      claimIntervalMs: 1,
      claimFetch: execution.claimFetch,
      sandboxBackend: {
        kind: 'sbx',
        health: () => 'ready',
        checkReady: async () => 'ready',
        reconcileOrphans: async () => ({
          ok: true,
          recovered: 0,
          recoveredJobIds: [],
          failures: [],
        }),
        createJob: (spec) => {
          specs.push(spec);
          let hostCleanupConfirmed = false;
          const ok = { exitCode: 0, stdout: '', timedOut: false, truncated: false };
          return {
            metadata: {
              created: true,
              get hostCleanupConfirmed() {
                return hostCleanupConfirmed;
              },
              id: spec.name,
              name: spec.name,
              runtime: 'sbx',
              imageRef: 'review:test',
              evidenceRoot: '/tmp/compte-rendu-evidence',
            },
            setup: async () => {
              injectedToken = await readFile(spec.modelTokenFile!, 'utf8');
            },
            exec: async () => ok,
            copyOut: async () => ok,
            destroy: async () => {
              hostCleanupConfirmed = true;
            },
          };
        },
      },
      callbackFetch: async (input, init) => {
        const inputUrl =
          input instanceof Request ? input.url : input instanceof URL ? input.href : input;
        const path = new URL(inputUrl).pathname;
        if (!path.startsWith('/runner-llm/')) return execution.callbackFetch(input, init);
        const body = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        if (path === '/runner-llm/issue-v2') {
          issued.push(body as Record<string, unknown>);
          return Response.json(
            {
              token: 'relay-job-token',
              expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
              descriptors: [
                { routeId: 'reviewer-a', profile: 'chat', upstreamModel: 'reviewer-a-native' },
              ],
            },
            { status: 201 },
          );
        }
        if (path === '/runner-llm/revoke') {
          revoked.push(String((body as Record<string, unknown>).jobId));
          return new Response(null, { status: 204 });
        }
        if (path === '/runner-llm/usage') return Response.json({ version: 1, models: [] });
        return new Response(null, { status: 202 });
      },
      process: async (_command, args, options = {}) => ({
        exitCode: 0,
        stdout: args.includes('merge-base')
          ? `${baseSha}\n`
          : args.includes('rev-parse')
            ? `${baseSha}\n${headSha}\n`
            : options.captureStdout === true
              ? '[]\n'
              : '',
        timedOut: false,
        truncated: false,
      }),
    });
    try {
      execution.enqueue({
        id: 'relay-job',
        runId: 'run-relay-job',
        attempt: 1,
        repositoryName: 'acme/reviewed',
        pullRequestNumber: 42,
        repositoryUrl: 'https://github.com/acme/reviewed.git',
        baseSha,
        headSha,
        repositoryReadToken: 'github-read-token',
        reviewConfiguration: {
          revision: 4,
          selection: { reviewers: ['reviewer-a'], synthesis: 'reviewer-a' },
        },
      });
      await execution.waitForTerminal('relay-job');
      expect(specs).toHaveLength(1);
      expect(specs[0]).toMatchObject({
        modelResource: 'inference.example:443',
        modelTokenFile: expect.any(String),
      });
      expect(injectedToken).toBe('relay-job-token');
      expect(issued).toContainEqual({
        runId: 'run-relay-job',
        jobId: 'relay-job',
        attempt: 1,
        routes: ['reviewer-a'],
      });
      expect(revoked).toEqual(['relay-job']);
    } finally {
      await runner.close();
    }
  });

  it('issues with the full claim identity and revokes through the relay transport', async () => {
    const requests: Array<{ path: string; body: Record<string, unknown> }> = [];
    const baseSha = '1111111111111111111111111111111111111111';
    const headSha = '2222222222222222222222222222222222222222';
    const execution = createClaimExecution();
    const runner = createRunner({
      destroyRetryDelaysMs: [0],
      ...relayBaseOptions(),
      evidenceRoot: await evidenceRoot(),
      claimUrl: 'https://ingress.test/runner-claim',
      claimIntervalMs: 1,
      claimFetch: execution.claimFetch,
      callbackFetch: async (input, init) => {
        const inputUrl =
          input instanceof Request ? input.url : input instanceof URL ? input.href : input;
        const path = new URL(inputUrl).pathname;
        if (!path.startsWith('/runner-llm/')) return execution.callbackFetch(input, init);
        const bodyValue = typeof init?.body === 'string' ? JSON.parse(init.body) : {};
        requests.push({ path, body: bodyValue as Record<string, unknown> });
        if (path === '/runner-llm/issue-v2') {
          return Response.json(
            {
              token: 'relay-job-token',
              expiresAt: new Date(Date.now() + 2 * 60 * 60 * 1000).toISOString(),
              descriptors: [
                { routeId: 'reviewer-a', profile: 'chat', upstreamModel: 'reviewer-a-native' },
              ],
            },
            { status: 201 },
          );
        }
        if (path === '/runner-llm/usage') return Response.json({ version: 1, models: [] });
        return new Response(null, { status: 204 });
      },
      process: async (_command, args, options = {}) => ({
        exitCode: 0,
        stdout: args.includes('merge-base')
          ? `${baseSha}\n`
          : args.includes('rev-parse')
            ? `${baseSha}\n${headSha}\n`
            : options.captureStdout === true
              ? '[]\n'
              : '',
        timedOut: false,
        truncated: false,
      }),
    });
    try {
      execution.enqueue({
        id: 'relay-issue-job',
        runId: 'run-relay-issue',
        attempt: 3,
        repositoryName: 'acme/reviewed',
        pullRequestNumber: 42,
        repositoryUrl: 'https://github.com/acme/reviewed.git',
        baseSha,
        headSha,
        repositoryReadToken: 'github-read-token',
        reviewConfiguration: {
          revision: 2,
          selection: { reviewers: ['reviewer-a'], synthesis: 'reviewer-a' },
        },
      });
      await execution.waitForTerminal('relay-issue-job');
      expect(requests).toContainEqual({
        path: '/runner-llm/issue-v2',
        body: {
          runId: 'run-relay-issue',
          jobId: 'relay-issue-job',
          attempt: 3,
          routes: ['reviewer-a'],
        },
      });
      expect(requests).toContainEqual({
        path: '/runner-llm/revoke',
        body: { jobId: 'relay-issue-job' },
      });
    } finally {
      await runner.close();
    }
  });

  it('claims with an existing managed-relay environment and ignores a stale grant marker', async () => {
    const root = await evidenceRoot();
    const markerRoot = join(root, 'llm-grant-pending');
    const jobId = 'managed-stale-job';
    await mkdir(markerRoot, { recursive: true, mode: 0o700 });
    await writeFile(
      join(markerRoot, `${createHash('sha256').update(jobId).digest('hex')}.marker`),
      jobId,
      { mode: 0o600 },
    );
    const execution = createClaimExecution();
    let claims = 0;
    const previous = process.env.RUNNER_LLM_RELAY;
    process.env.RUNNER_LLM_RELAY = '1';
    const runner = createRunner({
      destroyRetryDelaysMs: [0],
      evidenceRoot: root,
      authToken: 'runner-test-token',
      modelConfig: relayModelConfig(),
      callbackUrl: 'https://ingress.test/runner-callback',
      callbackToken: 'callback-token',
      callbackFetch: execution.callbackFetch,
      claimUrl: 'https://ingress.test/runner-claim',
      claimIntervalMs: 10,
      claimFetch: async () => {
        claims += 1;
        return new Response(null, { status: 204 });
      },
      process: async (_command, args) => ({
        exitCode: args[0] === 'ls' ? 0 : 1,
        stdout: '',
        timedOut: false,
        truncated: false,
      }),
    });
    try {
      await vi.waitFor(() => expect(claims).toBeGreaterThan(0));
    } finally {
      await runner.close();
      if (previous === undefined) delete process.env.RUNNER_LLM_RELAY;
      else process.env.RUNNER_LLM_RELAY = previous;
    }
  });
});
