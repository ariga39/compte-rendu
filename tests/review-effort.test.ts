import { expect, it, vi } from 'vitest';
import type { EffortJobDetail } from '../packages/contracts/src';
import { createCoreWorker } from './support/core-worker-runtime';
import { createD1ReviewStateStore } from '../apps/core/src/index';
import {
  createApplication,
  runApplicationScheduled,
} from '../apps/dashboard/src/lib/server/application';
import { SqliteD1Database } from './support/d1-database';

const deepseek = 'review-provider/deepseek-v4.1-flash';
const mimo = 'review-provider/mimo-v2.6-flash';
const deepseekControls = { reasoning_effort: 'high' as const };
const mimoControls = { thinking: { type: 'disabled' as const } };

const catalog = () => ({
  routes: [deepseek, mimo],
  efforts: {
    [deepseek]: [{ name: 'high', controls: deepseekControls }],
    [mimo]: [{ name: 'off', controls: mimoControls }],
  },
  lastAttemptAt: null,
  lastSuccessAt: null,
  rejected: 0,
  lastRefreshError: null,
});

const selection = {
  reviewers: [deepseek, mimo],
  synthesis: deepseek,
  efforts: { [deepseek]: 'high', [mimo]: 'off' },
};

const environment = (database: SqliteD1Database, overrides: Record<string, unknown> = {}) => ({
  REVIEW_DB: database,
  GITHUB_APP_ID: '1',
  GITHUB_APP_PRIVATE_KEY: 'test-private-key',
  REVIEW_CONFIGURATION_TOKEN: 'operator-token',
  INFERENCE_RELAY: {
    catalog: async () => catalog(),
    refreshCatalog: async () => {},
    issueV2: async () => ({ kind: 'invalid' as const }),
    revoke: async () => ({ kind: 'revoked' as const }),
    usage: async () => null,
    effortDetails: async () => null,
    ...overrides,
  },
});

const settingsRequest = (method: string, body?: unknown, path = '/api/review-configuration') =>
  new Request('https://reviews.test' + path, {
    method,
    headers: { authorization: 'Bearer operator-token', 'content-type': 'application/json' },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });

it('resolves operator effort names against the trusted catalog without accepting controls', async () => {
  const database = new SqliteD1Database();
  try {
    const core = createCoreWorker(environment(database));
    const saved = await core.handleReviewConfiguration(
      settingsRequest('PUT', { revision: 0, selection }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      revision: 1,
      selection,
      concurrency: null,
      architectRoundThreshold: 3,
    });

    const row = database.database
      .prepare('SELECT effort_snapshot FROM review_configuration WHERE id = 1')
      .get() as { effort_snapshot: string };
    expect(JSON.parse(row.effort_snapshot)).toEqual([
      { routeId: deepseek, name: 'high', controls: deepseekControls },
      { routeId: mimo, name: 'off', controls: mimoControls },
    ]);

    for (const invalid of [
      {
        revision: 1,
        selection: { ...selection, efforts: { [deepseek]: 'missing' } },
      },
      {
        revision: 1,
        selection: { ...selection, efforts: { 'not-selected': 'high' } },
      },
      {
        revision: 1,
        selection: {
          ...selection,
          efforts: { [deepseek]: { name: 'high', controls: deepseekControls } },
        },
      },
      {
        revision: 1,
        selection,
        efforts: [{ routeId: deepseek, name: 'high', controls: deepseekControls }],
      },
    ]) {
      expect((await core.handleReviewConfiguration(settingsRequest('PUT', invalid))).status).toBe(
        400,
      );
    }
    const restored = await core.handleReviewConfiguration(settingsRequest('GET'));
    expect(await restored.json()).toEqual({
      revision: 1,
      selection,
      concurrency: null,
      architectRoundThreshold: 3,
    });
  } finally {
    database.close();
  }
});

it('saves a Responses reviewer effort through the existing settings chain', async () => {
  const database = new SqliteD1Database();
  const route = 'openai-platform/gpt-6.1-terra';
  const controls = { reasoning: { effort: 'low' as const } };
  try {
    const core = createCoreWorker(
      environment(database, {
        catalog: async () => ({
          ...catalog(),
          routes: [route],
          efforts: { [route]: [{ name: 'low', controls }] },
        }),
      }),
    );
    const selection = { reviewers: [route], synthesis: route, efforts: { [route]: 'low' } };
    const saved = await core.handleReviewConfiguration(
      settingsRequest('PUT', { revision: 0, selection }),
    );
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({
      revision: 1,
      selection,
      concurrency: null,
      architectRoundThreshold: 3,
    });
    const row = database.database
      .prepare('SELECT effort_snapshot FROM review_configuration WHERE id = 1')
      .get() as { effort_snapshot: string };
    expect(JSON.parse(row.effort_snapshot)).toEqual([{ routeId: route, name: 'low', controls }]);

    const cleared = { reviewers: [route], synthesis: route };
    expect(
      (
        await core.handleReviewConfiguration(
          settingsRequest('PUT', { revision: 1, selection: cleared }),
        )
      ).status,
    ).toBe(200);
    expect(
      JSON.parse(
        (
          database.database
            .prepare('SELECT effort_snapshot FROM review_configuration WHERE id = 1')
            .get() as { effort_snapshot: string }
        ).effort_snapshot,
      ),
    ).toEqual([]);
  } finally {
    database.close();
  }
});

it('filters withdrawn reviewers on refresh and freezes only surviving effort controls for new jobs', async () => {
  const database = new SqliteD1Database();
  try {
    const core = createCoreWorker(environment(database));
    const saved = await core.handleReviewConfiguration(
      settingsRequest('PUT', { revision: 0, selection }),
    );
    expect(saved.status).toBe(200);
    const scheduledTime = Date.parse('2026-11-20T00:00:00Z');
    const refreshed = environment(database, {
      catalog: async () => ({
        ...catalog(),
        routes: [deepseek],
        efforts: {},
        lastSuccessAt: new Date(scheduledTime).toISOString(),
        lastAttemptAt: new Date(scheduledTime).toISOString(),
      }),
    });
    await runApplicationScheduled({ scheduledTime }, refreshed);
    const expected = {
      reviewers: [deepseek],
      synthesis: deepseek,
      efforts: { [deepseek]: 'high' },
    };
    const read = await core.handleReviewConfiguration(settingsRequest('GET'));
    expect(await read.json()).toMatchObject({ revision: 2, selection: expected });
    const store = createD1ReviewStateStore(database);
    const admit = (deliveryId: string, pullRequestNumber: number, occurredAt: string) =>
      store.claimReview({
        deliveryId,
        occurredAt,
        job: {
          repositoryId: 11,
          installationId: 7,
          pullRequestNumber,
          baseSha: '1'.repeat(40),
          headSha: '2'.repeat(40),
          trigger: 'automatic',
        },
      });
    await admit('after-withdrawal', 42, '2026-11-20T00:01:00Z');
    const claim = await store.claimNextJob({
      jobId: 'after-withdrawal',
      attempt: 1,
      occurredAt: '2026-11-20T00:02:00Z',
    });
    if (claim.kind !== 'claimed') throw new Error('expected the queued review');
    expect(claim.job.reviewConfiguration).toEqual({
      revision: 2,
      selection: expected,
      efforts: [{ routeId: deepseek, name: 'high', controls: deepseekControls }],
    });
  } finally {
    database.close();
  }
});

it('freezes effort controls at admission and clears them on a later save', async () => {
  const database = new SqliteD1Database();
  try {
    const core = createCoreWorker(environment(database));
    expect(
      (await core.handleReviewConfiguration(settingsRequest('PUT', { revision: 0, selection })))
        .status,
    ).toBe(200);
    const store = createD1ReviewStateStore(database);
    const admit = (deliveryId: string, pullRequestNumber: number, occurredAt: string) =>
      store.claimReview({
        deliveryId,
        occurredAt,
        job: {
          repositoryId: 11,
          installationId: 7,
          pullRequestNumber,
          baseSha: '1'.repeat(40),
          headSha: '2'.repeat(40),
          trigger: 'automatic',
        },
      });
    await admit('before-clear', 42, '2026-11-20T00:00:00.000Z');

    expect(
      (await core.handleReviewConfiguration(settingsRequest('PUT', { revision: 1, selection })))
        .status,
    ).toBe(200);
    const first = await store.claimNextJob({
      jobId: 'job-before-clear',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (first.kind !== 'claimed') throw new Error('expected the queued review');
    expect(first.job.reviewConfiguration?.efforts).toEqual([
      { routeId: deepseek, name: 'high', controls: deepseekControls },
      { routeId: mimo, name: 'off', controls: mimoControls },
    ]);

    const cleared = { reviewers: [deepseek, mimo], synthesis: deepseek };
    expect(
      (
        await core.handleReviewConfiguration(
          settingsRequest('PUT', { revision: 2, selection: cleared }),
        )
      ).status,
    ).toBe(200);
    await admit('after-clear', 44, '2026-11-20T00:04:00.000Z');
    const clearedClaim = await store.claimNextJob({
      jobId: 'job-after-clear',
      attempt: 1,
      occurredAt: '2026-11-20T00:05:00.000Z',
    });
    if (clearedClaim.kind !== 'claimed') throw new Error('expected the cleared review');
    expect(clearedClaim.job.reviewConfiguration?.efforts).toBeUndefined();
  } finally {
    database.close();
  }
});

it('issues the frozen route efforts to the v2 grant', async () => {
  const database = new SqliteD1Database();
  const v2: unknown[] = [];
  try {
    const store = createD1ReviewStateStore(database);
    const saved = await createCoreWorker(environment(database)).handleReviewConfiguration(
      settingsRequest('PUT', { revision: 0, selection }),
    );
    expect(saved.status).toBe(200);
    await store.claimReview({
      deliveryId: 'grant-efforts',
      occurredAt: '2026-11-20T00:00:00.000Z',
      job: {
        repositoryId: 11,
        installationId: 7,
        pullRequestNumber: 42,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        trigger: 'automatic',
      },
    });
    const claim = await store.claimNextJob({
      jobId: 'grant-job',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (claim.kind !== 'claimed') throw new Error('expected a claim');
    const application = createApplication({
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'test',
      WEBHOOK_SECRET: 'test',
      ALLOWED_INSTALLATION_IDS: '[7]',
      RUNNER_CALLBACK_TOKEN: 'callback-token',
      INFERENCE_RELAY: {
        catalog: async () => catalog(),
        refreshCatalog: async () => {},
        issueV2: async (input) => {
          v2.push(input);
          return {
            kind: 'issued' as const,
            token: 'v2',
            expiresAt: '2030-01-01T00:00:00Z',
            descriptors: [deepseek, mimo].map((routeId) => ({
              routeId,
              profile: 'chat' as const,
              upstreamModel: `${routeId}-native`,
            })),
          };
        },
        revoke: async () => ({ kind: 'revoked' as const }),
        usage: async () => null,
        effortDetails: async () => null,
      },
    });
    const issue = (path: string) =>
      application.fetch(
        new Request('https://reviews.test' + path, {
          method: 'POST',
          headers: { authorization: 'Bearer callback-token' },
          body: JSON.stringify({
            runId: claim.runId,
            jobId: 'grant-job',
            attempt: 1,
            routes: [deepseek, mimo],
          }),
        }),
      );
    expect((await issue('/runner-llm/issue-v2')).status).toBe(201);
    expect(v2).toEqual([
      {
        jobId: 'grant-job',
        snapshot: {
          routes: [deepseek, mimo],
          efforts: [
            { routeId: deepseek, name: 'high', controls: deepseekControls },
            { routeId: mimo, name: 'off', controls: mimoControls },
          ],
        },
        latestIssueDeadline: expect.any(Number),
      },
    ]);
  } finally {
    database.close();
  }
});

it('preserves old explicit controls while dropping old ungranted generation-only entries', async () => {
  const database = new SqliteD1Database();
  const v2: unknown[] = [];
  try {
    const single = {
      reviewers: [deepseek],
      synthesis: mimo,
      efforts: { [deepseek]: 'high' },
    };
    const core = createCoreWorker(environment(database));
    expect(
      (
        await core.handleReviewConfiguration(
          settingsRequest('PUT', { revision: 0, selection: single }),
        )
      ).status,
    ).toBe(200);
    const saved = database.database
      .prepare('SELECT effort_snapshot FROM review_configuration WHERE id = 1')
      .get() as { effort_snapshot: string };
    expect(JSON.parse(saved.effort_snapshot)).toEqual([
      { routeId: deepseek, name: 'high', controls: deepseekControls },
    ]);

    const store = createD1ReviewStateStore(database);
    const admitted = await store.claimReview({
      deliveryId: 'single-unused-synthesis',
      occurredAt: '2026-11-20T00:00:00.000Z',
      job: {
        repositoryId: 11,
        installationId: 7,
        pullRequestNumber: 42,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        trigger: 'automatic',
      },
    });
    if (admitted.kind !== 'claimed') throw new Error('expected admission');
    const claim = await store.claimNextJob({
      jobId: 'single-job',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (claim.kind !== 'claimed') throw new Error('expected a claim');

    // Simulate a run frozen by a previous build: the explicit control keeps its
    // old generation, and an unused synthesis generation-only entry is dropped.
    const frozen = JSON.parse(
      (
        database.database
          .prepare('SELECT review_configuration FROM review_runs WHERE run_id = ?')
          .get(admitted.runId) as { review_configuration: string }
      ).review_configuration,
    ) as { efforts: unknown[] };
    frozen.efforts = [
      { routeId: deepseek, generation: 7, name: 'high', controls: deepseekControls },
      { routeId: mimo, generation: 0 },
    ];
    database.database
      .prepare('UPDATE review_runs SET review_configuration = ? WHERE run_id = ?')
      .run(JSON.stringify(frozen), admitted.runId);

    const application = createApplication({
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'test',
      WEBHOOK_SECRET: 'test',
      ALLOWED_INSTALLATION_IDS: '[7]',
      RUNNER_CALLBACK_TOKEN: 'callback-token',
      INFERENCE_RELAY: {
        catalog: async () => catalog(),
        refreshCatalog: async () => {},
        issueV2: async (input) => {
          v2.push(input);
          return {
            kind: 'issued' as const,
            token: 'v2',
            expiresAt: '2030-01-01T00:00:00Z',
            descriptors: [
              {
                routeId: deepseek,
                profile: 'chat' as const,
                upstreamModel: `${deepseek}-native`,
              },
            ],
          };
        },
        revoke: async () => ({ kind: 'revoked' as const }),
        usage: async () => null,
        effortDetails: async () => null,
      },
    });
    const issue = (path: string) =>
      application.fetch(
        new Request('https://reviews.test' + path, {
          method: 'POST',
          headers: { authorization: 'Bearer callback-token' },
          body: JSON.stringify({
            runId: claim.runId,
            jobId: 'single-job',
            attempt: 1,
            routes: [deepseek],
          }),
        }),
      );
    expect((await issue('/runner-llm/issue-v2')).status).toBe(201);
    expect(v2).toEqual([
      {
        jobId: 'single-job',
        snapshot: {
          routes: [deepseek],
          efforts: [{ routeId: deepseek, generation: 7, name: 'high', controls: deepseekControls }],
        },
        latestIssueDeadline: expect.any(Number),
      },
    ]);
  } finally {
    database.close();
  }
});

it('issues only explicit effort entries and ignores legacy generation-only entries', async () => {
  const database = new SqliteD1Database();
  const v2: unknown[] = [];
  try {
    const multi = {
      reviewers: [deepseek, mimo],
      synthesis: deepseek,
      efforts: { [deepseek]: 'high' },
    };
    const core = createCoreWorker(environment(database));
    expect(
      (
        await core.handleReviewConfiguration(
          settingsRequest('PUT', { revision: 0, selection: multi }),
        )
      ).status,
    ).toBe(200);
    const store = createD1ReviewStateStore(database);
    const admit = (deliveryId: string, pullRequestNumber: number, occurredAt: string) =>
      store.claimReview({
        deliveryId,
        occurredAt,
        job: {
          repositoryId: 11,
          installationId: 7,
          pullRequestNumber,
          baseSha: '1'.repeat(40),
          headSha: '2'.repeat(40),
          trigger: 'automatic',
        },
      });
    await admit('multi-efforts', 42, '2026-11-20T00:00:00.000Z');
    const first = await store.claimNextJob({
      jobId: 'multi-job',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (first.kind !== 'claimed') throw new Error('expected the first claim');
    const application = createApplication({
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'test',
      WEBHOOK_SECRET: 'test',
      ALLOWED_INSTALLATION_IDS: '[7]',
      RUNNER_CALLBACK_TOKEN: 'callback-token',
      INFERENCE_RELAY: {
        catalog: async () => ({
          ...catalog(),
          efforts: { [deepseek]: [{ name: 'high', controls: deepseekControls }] },
        }),
        refreshCatalog: async () => {},
        issueV2: async (input) => {
          v2.push(input);
          return {
            kind: 'issued' as const,
            token: 'v2',
            expiresAt: '2030-01-01T00:00:00Z',
            descriptors: [
              {
                routeId: deepseek,
                profile: 'chat' as const,
                upstreamModel: `${deepseek}-native`,
              },
              {
                routeId: mimo,
                profile: 'responses' as const,
                upstreamModel: `${mimo}-native`,
              },
            ],
          };
        },
        revoke: async () => ({ kind: 'revoked' as const }),
        usage: async () => null,
        effortDetails: async () => null,
      },
    });
    const issue = (runId: string, jobId: string) =>
      application.fetch(
        new Request('https://reviews.test/runner-llm/issue-v2', {
          method: 'POST',
          headers: { authorization: 'Bearer callback-token' },
          body: JSON.stringify({
            runId,
            jobId,
            attempt: 1,
            routes: [deepseek, mimo],
          }),
        }),
      );
    expect((await issue(first.runId, 'multi-job')).status).toBe(201);
    expect(v2[0]).toMatchObject({
      snapshot: {
        routes: [deepseek, mimo],
        efforts: [{ routeId: deepseek, name: 'high', controls: deepseekControls }],
      },
    });

    expect(
      (
        await core.handleReviewConfiguration(
          settingsRequest('PUT', {
            revision: 1,
            selection: { reviewers: [deepseek, mimo], synthesis: deepseek },
          }),
        )
      ).status,
    ).toBe(200);
    await admit('multi-efforts-cleared', 43, '2026-11-20T00:02:00.000Z');
    const second = await store.claimNextJob({
      jobId: 'multi-job-cleared',
      attempt: 1,
      occurredAt: '2026-11-20T00:03:00.000Z',
    });
    if (second.kind !== 'claimed') throw new Error('expected the second claim');
    expect((await issue(second.runId, 'multi-job-cleared')).status).toBe(201);
    expect(v2[1]).toMatchObject({ snapshot: { routes: [deepseek, mimo] } });
    expect((v2[1] as { snapshot: { efforts?: unknown } }).snapshot.efforts).toBeUndefined();
  } finally {
    database.close();
  }
});

it('projects the admission effort snapshot and terminal route summary in public detail', async () => {
  const database = new SqliteD1Database();
  try {
    const core = createCoreWorker(environment(database));
    expect(
      (await core.handleReviewConfiguration(settingsRequest('PUT', { revision: 0, selection })))
        .status,
    ).toBe(200);
    const store = createD1ReviewStateStore(database);
    const admitted = await store.claimReview({
      deliveryId: 'detail-efforts',
      occurredAt: '2026-11-20T00:00:00.000Z',
      job: {
        repositoryId: 11,
        installationId: 7,
        pullRequestNumber: 42,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        trigger: 'automatic',
      },
    });
    if (admitted.kind !== 'claimed') throw new Error('expected admission');
    const claimed = await store.claimNextJob({
      jobId: 'detail-job',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (claimed.kind !== 'claimed') throw new Error('expected a claim');

    const waiting = await core.getPublicJobDetail(admitted.runId);
    expect(await waiting.json()).toMatchObject({
      efforts: {
        selection: [
          { route: deepseek, name: 'high' },
          { route: mimo, name: 'off' },
        ],
        summary: null,
      },
    });

    await store.recordModelUsage({
      runId: admitted.runId,
      jobId: 'detail-job',
      attempt: 1,
      usage: {
        version: 1,
        models: [],
        efforts: [
          {
            route: deepseek,
            selected: 'high',
            generation: 0,
            outcomes: [
              { kind: 'switched', reason: 'upstream rejected reasoning_effort', requests: 1 },
            ],
          },
        ],
      },
    });
    const terminal = await core.getPublicJobDetail(admitted.runId);
    expect(await terminal.json()).toMatchObject({
      efforts: {
        selection: expect.any(Array),
        summary: [
          {
            route: deepseek,
            selected: 'high',
            generation: 0,
            outcomes: [{ kind: 'switched', requests: 1 }],
          },
        ],
      },
    });
  } finally {
    database.close();
  }
});

const origin = 'https://reviews.test';
const tokenEndpoint = 'https://github.com/login/oauth/access_token';
const userEndpoint = 'https://api.github.com/user';

const signIn = async (app: ReturnType<typeof createApplication>) => {
  const login = await app.fetch(new Request(origin + '/auth/github'));
  expect(login.status).toBe(303);
  const authorize = new URL(login.headers.get('location')!);
  const flow = login.headers.getSetCookie()[0]!.split(';')[0]!;
  const callback = await app.fetch(
    new Request(
      origin + '/auth/github/callback?code=test&state=' + authorize.searchParams.get('state'),
      { headers: { cookie: flow } },
    ),
  );
  expect(callback.status).toBe(303);
  return callback.headers
    .getSetCookie()
    .find((value) => value.startsWith('__Host-cr-session='))!
    .split(';')[0]!;
};

const stubGitHub = (profile: Record<string, unknown>) => {
  vi.stubGlobal('fetch', async (input: string | URL | Request) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url === tokenEndpoint)
      return Response.json({ token_type: 'bearer', access_token: 'github-user-token' });
    if (url === userEndpoint) return Response.json(profile);
    throw Error('unexpected upstream');
  });
};

it('returns bounded per-request effort details only to the current editor', async () => {
  const database = new SqliteD1Database();
  const asked: { jobId: string; cursor?: string; route?: string }[] = [];
  const detail: EffortJobDetail = {
    jobId: 'detail-job',
    routes: [deepseek, mimo],
    nextCursor: null,
    requests: [
      {
        requestId: 'request-1',
        route: deepseek,
        status: 'complete',
        selected: 'high',
        generation: 0,
        fallback: 'switched',
        reason: 'upstream rejected reasoning_effort',
        attempts: [
          {
            attempt: 1,
            sent: deepseekControls,
            reported: null,
            result: 'rejected',
          },
          { attempt: 2, sent: null, reported: null, result: 'complete' },
        ],
      },
    ],
  };
  const app = createApplication({
    REVIEW_DB: database,
    GITHUB_APP_ID: '1',
    GITHUB_APP_PRIVATE_KEY: 'test',
    WEBHOOK_SECRET: 'test',
    ALLOWED_INSTALLATION_IDS: '[7]',
    DASHBOARD_ORIGIN: origin,
    DASHBOARD_GITHUB_CLIENT_ID: 'Iv23test',
    DASHBOARD_GITHUB_CLIENT_SECRET: 'test-secret',
    DASHBOARD_MODEL_EDITOR_IDS: '[42]',
    INFERENCE_RELAY: {
      catalog: async () => catalog(),
      refreshCatalog: async () => {},
      issueV2: async () => ({ kind: 'invalid' as const }),
      revoke: async () => ({ kind: 'revoked' as const }),
      usage: async () => null,
      effortDetails: async (input) => {
        asked.push(input);
        return detail;
      },
    },
  });
  stubGitHub({ id: 42, login: 'operator' });
  try {
    const store = createD1ReviewStateStore(database);
    await store.claimReview({
      deliveryId: 'detail-auth',
      occurredAt: '2026-11-20T00:00:00.000Z',
      job: {
        repositoryId: 11,
        installationId: 7,
        pullRequestNumber: 42,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        trigger: 'automatic',
      },
    });
    const claim = await store.claimNextJob({
      jobId: 'detail-job',
      attempt: 1,
      occurredAt: '2026-11-20T00:01:00.000Z',
    });
    if (claim.kind !== 'claimed') throw new Error('expected a claim');

    const path = '/api/jobs/' + claim.runId + '/effort-details';
    expect((await app.fetch(new Request(origin + path))).status).toBe(401);
    const cookie = await signIn(app);
    const allowed = await app.fetch(new Request(origin + path, { headers: { cookie } }));
    expect(allowed.status).toBe(200);
    expect(await allowed.json()).toEqual(detail);
    const filtered = await app.fetch(
      new Request(origin + path + '?route=' + encodeURIComponent(deepseek) + '&cursor=next-page', {
        headers: { cookie },
      }),
    );
    expect(filtered.status).toBe(200);
    expect(asked).toEqual([
      { jobId: 'detail-job' },
      { jobId: 'detail-job', cursor: 'next-page', route: deepseek },
    ]);
    const invalid = await app.fetch(
      new Request(origin + path + '?route=' + encodeURIComponent('not a route'), {
        headers: { cookie },
      }),
    );
    expect(invalid.status).toBe(400);
    expect(asked).toHaveLength(2);
  } finally {
    database.close();
    vi.unstubAllGlobals();
  }
});
