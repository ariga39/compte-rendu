import { deferred, failedCallback, successfulCallback } from './support/core-worker-harness';
import { createCoreWorker, runScheduledMetadataRefresh } from './support/core-worker-runtime';
import { MAX_WEBHOOK_BYTES, type RunnerJobInput } from '../packages/contracts/src';
import { createHmac } from 'node:crypto';
import { expect, it, onTestFinished } from 'vitest';
import { createD1ReviewStateStore } from '../apps/core/src/index';
import {
  createApplication,
  type ApplicationEnv,
} from '../apps/dashboard/src/lib/server/application';
import { SqliteD1Database } from './support/d1-database';

const secret = 'test-webhook-secret';
const pr = {
  number: 4,
  state: 'open',
  draft: false,
  html_url: 'https://forge.test/team/project/pulls/4',
  base: { repo_id: 7, sha: 'a'.repeat(40), ref: 'main' },
  head: { repo_id: 7, sha: 'b'.repeat(40), ref: 'feature' },
};
function webhook(action = 'opened', pull = pr) {
  const body = JSON.stringify({ action, repository: { id: 7 }, pull_request: pull }, null, 2);
  return new Request('https://reviews.test/webhooks/gitea', {
    method: 'POST',
    body,
    headers: {
      'X-Gitea-Signature': createHmac('sha256', secret).update(body).digest('hex'),
      'X-Gitea-Delivery': crypto.randomUUID(),
      'X-Gitea-Event': 'pull_request',
    },
  });
}

function fixture(options: Partial<ApplicationEnv> = {}, accessKey?: CryptoKey) {
  const database = new SqliteD1Database();
  onTestFinished(() => database.close());
  const store = createD1ReviewStateStore(database);
  const live = {
    pull: pr,
    status: 200,
    loseResponse: false,
    identityStatus: 200,
    pageSize: 50,
    totalCount: undefined as string | undefined,
    statusCode: 201,
    beforeRepo: undefined as (() => Promise<void>) | undefined,
    afterListing: () => {},
  };
  const statuses: unknown[] = [];
  const reviews: {
    id: number;
    state: string;
    body: string | null;
    commit_id: string;
    user: { login: string } | null;
  }[] = [];
  const env: ApplicationEnv = {
    RUNNER_CALLBACK_TOKEN: 'test-runner',
    EVIDENCE_BUCKET: { put: async () => undefined },
    REVIEW_DB: database,
    SCM_PLATFORM: 'gitea',
    WEBHOOK_SECRET: secret,
    GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
    GITEA_BASE_URL: 'http://internal/forge/',
    GITEA_BOT_TOKEN: 'test-bot',
    GITEA: {
      async fetch(input, init) {
        const request = new Request(input, init);
        if (request.headers.get('authorization') !== 'token test-bot')
          return new Response(null, { status: 401 });
        if (request.url === 'http://internal/forge/api/v1/repositories/7') {
          await live.beforeRepo?.();
          return Response.json({
            id: 7,
            full_name: 'team/project',
            private: true,
            html_url: 'https://forge.test/team/project',
          });
        }
        if (request.url === 'http://internal/forge/api/v1/repos/team/project/pulls/4')
          return Response.json(live.pull, { status: live.status });
        if (request.url === 'http://internal/forge/api/v1/user')
          return Response.json({ id: 1, login: 'bot' }, { status: live.identityStatus });
        if (
          request.url ===
            'http://internal/forge/api/v1/repos/team/project/statuses/' + live.pull.head.sha &&
          request.method === 'POST'
        ) {
          statuses.push(await request.json());
          return Response.json({}, { status: live.statusCode });
        }
        const path = 'http://internal/forge/api/v1/repos/team/project/pulls/4/reviews';
        if (request.url.startsWith(path + '?limit=50&page=')) {
          const page = Number(new URL(request.url).searchParams.get('page'));
          live.afterListing();
          return Response.json(reviews.slice((page - 1) * live.pageSize, page * live.pageSize), {
            headers: { 'X-Total-Count': live.totalCount ?? String(reviews.length) },
          });
        }
        if (request.url === path && request.method === 'POST') {
          const { body, event, commit_id } = (await request.json()) as Record<string, string>;
          const review = {
            id: reviews.length + 1,
            body: body!,
            state: event!,
            commit_id: commit_id!,
            user: { login: 'bot' },
          };
          reviews.push(review);
          if (live.loseResponse) throw new Error('response lost');
          return Response.json(review);
        }
        return new Response(null, { status: 404 });
      },
    },
    ...options,
  };
  const app = createApplication(env, accessKey ? { accessKey: async () => accessKey } : {});
  const claim = () =>
    store.claimNextJob({
      jobId: crypto.randomUUID(),
      attempt: 1,
      occurredAt: new Date().toISOString(),
    });
  return { env, app, claim, live, store, reviews, statuses, core: createCoreWorker(env) };
}

it('rejects missing or invalid raw signatures and delivery IDs', async () => {
  const { app, claim } = fixture();
  for (const signature of ['', '0'.repeat(64), 'sha256=' + 'a'.repeat(64)]) {
    const request = webhook();
    if (signature) request.headers.set('x-gitea-signature', signature);
    else request.headers.delete('x-gitea-signature');
    expect((await app.fetch(request)).status).toBe(400);
  }
  const request = webhook();
  request.headers.delete('x-gitea-delivery');
  expect((await app.fetch(request)).status).toBe(400);
  expect(await claim()).toEqual({ kind: 'empty' });
});

it.each(['opened', 'reopened', 'synchronized', 'ready_for_review', 'edited'])(
  'freezes live private PR facts on %s',
  async (action) => {
    const { app, claim, live } = fixture();
    live.pull = {
      ...pr,
      head: { ...pr.head, sha: 'c'.repeat(40), ref: 'new' },
      base: { ...pr.base, sha: 'd'.repeat(40) },
    };
    expect((await app.fetch(webhook(action))).status).toBe(202);
    expect(await claim()).toMatchObject({
      kind: 'claimed',
      job: {
        repositoryId: 7,
        pullRequestNumber: 4,
        repositoryVisibility: 'private',
        trigger: 'automatic',
        headSha: 'c'.repeat(40),
        baseSha: 'd'.repeat(40),
        headRef: 'new',
        baseRef: 'main',
      },
    });
  },
);

it.each([undefined, 'bad', '[]', '[7,0]', '[7,1.1]', '["7"]', '[8]'])(
  'fails closed for repository policy %s',
  async (ids) => {
    const { app, claim } = fixture({ GITEA_ALLOWED_REPOSITORY_IDS: ids });
    expect((await app.fetch(webhook())).status).toBe(ids === '[8]' ? 204 : 503);
    expect(await claim()).toEqual({ kind: 'empty' });
  },
);

it('ignores unrelated events, actions and ineligible webhook snapshots', async () => {
  const { app, claim } = fixture();
  for (const event of [
    'pull_request_approved',
    'pull_request_rejected',
    'pull_request_comment',
    'issue_comment',
  ]) {
    const request = webhook();
    request.headers.set('x-gitea-event', event);
    expect((await app.fetch(request)).status).toBe(204);
  }
  for (const request of [
    webhook('closed'),
    webhook('labeled'),
    webhook('synchronize'),
    webhook('edited', { ...pr, draft: true }),
    webhook('edited', { ...pr, state: 'closed' }),
    webhook('opened', { ...pr, draft: true }),
    webhook('opened', { ...pr, head: { ...pr.head, repo_id: 8 } }),
  ]) {
    expect((await app.fetch(request)).status).toBe(204);
  }
  expect(await claim()).toEqual({ kind: 'empty' });
});

it.each([
  { draft: true },
  { state: 'closed' },
  { merged: true },
  { head: { ...pr.head, repo_id: 8 } },
  { base: { ...pr.base, repo_id: 8 } },
])('ignores an ineligible live PR %j', async (change) => {
  const { app, claim, live } = fixture();
  live.pull = { ...pr, ...change };
  expect((await app.fetch(webhook())).status).toBe(204);
  expect(await claim()).toEqual({ kind: 'empty' });
});

it.each([
  [404, 204],
  [502, 503],
])('releases the Gitea error stream on HTTP %i', async (status, expected) => {
  let cancelled = false;
  const body = new ReadableStream({
    cancel() {
      cancelled = true;
    },
  });
  const { app } = fixture({ GITEA: { fetch: async () => new Response(body, { status }) } });
  expect((await app.fetch(webhook())).status).toBe(expected);
  expect(cancelled).toBe(true);
});

it('ignores a missing PR and permits redelivery after an uncertain read', async () => {
  const { app, claim, live } = fixture();
  live.status = 404;
  expect((await app.fetch(webhook())).status).toBe(204);
  live.status = 502;
  const request = webhook();
  expect((await app.fetch(request.clone())).status).toBe(503);
  live.status = 200;
  live.pull = { ...pr, head: { ...pr.head, sha: 'invalid' } };
  expect((await app.fetch(request.clone())).status).toBe(503);
  expect(await claim()).toEqual({ kind: 'empty' });
  live.pull = pr;
  expect((await app.fetch(request)).status).toBe(202);
  expect(await claim()).toMatchObject({ kind: 'claimed' });
});

it('rejects oversized signed bodies and keeps the two webhook routes separate', async () => {
  const { app, claim } = fixture();
  expect(
    (await app.fetch(webhook('opened', { ...pr, html_url: 'x'.repeat(MAX_WEBHOOK_BYTES) }))).status,
  ).toBe(400);
  for (const path of ['/', '/webhooks/github', '/api/other']) {
    expect((await app.fetch(new Request('https://reviews.test' + path, webhook()))).status).toBe(
      401,
    );
  }
  const github = fixture({ SCM_PLATFORM: 'github' });
  expect((await github.app.fetch(webhook())).status).toBe(404);
  expect(await claim()).toEqual({ kind: 'empty' });
});

it('deduplicates deliveries even when the live head changes', async () => {
  const { app, live, claim } = fixture();
  const request = webhook();
  expect((await app.fetch(request.clone())).status).toBe(202);
  live.pull = { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } };
  expect((await app.fetch(request)).status).toBe(202);
  expect(await claim()).toMatchObject({ kind: 'claimed', job: { headSha: pr.head.sha } });
  expect(await claim()).toEqual({ kind: 'empty' });
});

it('supersedes active work on push and keeps the new head on delayed delivery', async () => {
  let runId = '';
  const { app, live, claim, store } = fixture({
    RUNNER_AUTH_TOKEN: 'test-runner',
    RUNNER: {
      fetch: (request) =>
        Response.json({
          id: new URL(request.url).pathname.split('/').pop(),
          runId,
          attempt: 1,
          evidence: { id: 'evidence-old', status: 'pending' },
          status: 'aborted',
          stage: 'cleanup',
          sandbox: { cleanup: 'destroyed' },
        }),
    },
  });
  await app.fetch(webhook());
  const first = await claim();
  if (first.kind !== 'claimed') throw new Error('Expected an active run');
  runId = first.runId;
  live.pull = { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } };
  expect((await app.fetch(webhook('synchronized', live.pull))).status).toBe(202);
  expect(await store.getRunOutcome(runId)).toMatchObject({ status: 'superseded' });
  expect((await app.fetch(webhook('opened', pr))).status).toBe(202);
  expect(await claim()).toMatchObject({ kind: 'claimed', job: { headSha: 'c'.repeat(40) } });
});

it('skips repository metadata refresh on Gitea', async () => {
  const database = new SqliteD1Database();
  onTestFinished(() => database.close());
  const summary = await runScheduledMetadataRefresh({ REVIEW_DB: database, SCM_PLATFORM: 'gitea' });
  expect(summary).toMatchObject({
    dispatched: 0,
    failed: 0,
    skipped: 'unavailable',
    dueAtStart: null,
  });
});

const runnerRequest = (path: string, body?: string) =>
  new Request('https://reviews.test/' + path, {
    method: 'POST',
    headers: { authorization: 'Bearer test-runner' },
    body,
  });

it('hands the Runner a Gitea revision without credentials or token renewal', async () => {
  const { app } = fixture({ RUNNER_CALLBACK_TOKEN: 'test-runner' });
  await app.fetch(webhook());
  const response = await app.fetch(runnerRequest('runner-claim'));
  expect(response.status).toBe(200);
  const input = (await response.json()) as RunnerJobInput;
  expect(input).toMatchObject({
    scm: 'gitea',
    repositoryName: 'team/project',
    pullRequestNumber: 4,
    baseSha: pr.base.sha,
    headSha: pr.head.sha,
  });
  for (const field of ['repositoryUrl', 'repositoryReadToken', 'repositoryReadTokenExpiresAt'])
    expect(input).not.toHaveProperty(field);
  const renewal = JSON.stringify({ runId: input.runId, jobId: input.id, attempt: input.attempt });
  expect((await app.fetch(runnerRequest('runner-read-token', renewal))).status).toBe(401);
  expect((await app.fetch(runnerRequest('runner-read-token'))).status).toBe(401);
});

it.each([{ head: { ...pr.head, sha: 'c'.repeat(40) } }, { state: 'closed' }, { merged: true }])(
  'supersedes an obsolete Gitea claim for %j',
  async (change) => {
    const { app, live, store } = fixture({ RUNNER_CALLBACK_TOKEN: 'test-runner' });
    await app.fetch(webhook());
    live.pull = { ...pr, ...change };
    expect((await app.fetch(runnerRequest('runner-claim'))).status).toBe(204);
    const [row] = await store.listPublicRuns({
      limit: 1,
      filter: { status: 'all', cleanup: 'all' },
      view: 'history',
    });
    expect(row?.status).toBe('superseded');
  },
);

it('fails a Gitea claim when the live PR is unavailable', async () => {
  const { app, live, store } = fixture({ RUNNER_CALLBACK_TOKEN: 'test-runner' });
  await app.fetch(webhook());
  live.status = 503;
  expect((await app.fetch(runnerRequest('runner-claim'))).status).toBe(503);
  const [row] = await store.listPublicRuns({
    limit: 1,
    filter: { status: 'all', cleanup: 'all' },
    view: 'history',
  });
  expect(row?.status).toBe('failed');
});

async function running(options?: Partial<ApplicationEnv>) {
  const f = fixture(options);
  await f.app.fetch(webhook());
  const input = (await (await f.app.fetch(runnerRequest('runner-claim'))).json()) as RunnerJobInput;
  const callback = async (decision = 'comment') => {
    const make = decision === 'failed' ? failedCallback : successfulCallback;
    const data = JSON.parse(await make(input.runId, input.id, input.attempt));
    if (data.result) data.result.decision = decision;
    return f.app.fetch(
      runnerRequest(
        'runner-callback',
        JSON.stringify({ ...data, headSha: input.headSha, baseSha: input.baseSha }),
      ),
    );
  };
  return { ...f, runId: input.runId, callback };
}
it.each([
  ['approve', 'APPROVED'],
  ['comment', 'COMMENT'],
  ['request_changes', 'REQUEST_CHANGES'],
])('publishes one native %s review across duplicate callbacks', async (decision, event) => {
  const { callback, reviews, runId, store } = await running();
  expect((await callback(decision)).status).toBe(202);
  expect((await callback(decision)).status).toBe(202);
  expect(reviews).toMatchObject([
    {
      state: event,
      commit_id: pr.head.sha,
      body: expect.stringContaining(`<!-- compte-rendu:run:${runId} -->`),
    },
  ]);
  expect(await store.getRunOutcome(runId)).toMatchObject({ status: 'completed', decision });
});
it('publishes without bot identity when no review matches the marker', async () => {
  const { live, callback, reviews } = await running();
  live.identityStatus = 503;
  expect((await callback()).status).toBe(202);
  expect(reviews).toHaveLength(1);
});
it.each([5, 50])(
  'recovers a lost POST response on page two with a page size of %i only for the matching marker, bot, SHA and verdict',
  async (pageSize) => {
    const { reviews, live, callback, runId } = await running();
    const match = {
      id: 1,
      state: 'COMMENT',
      user: { login: 'bot' },
      commit_id: pr.head.sha,
      body: `<!-- compte-rendu:run:${runId} -->`,
    };
    reviews.push(
      { ...match, state: 'APPROVED' },
      { ...match, user: null },
      { ...match, body: null },
      { ...match, user: { login: 'other' } },
      { ...match, commit_id: pr.base.sha },
    );
    live.pageSize = pageSize;
    while (reviews.length < pageSize) reviews.push({ ...match, body: 'unrelated' });
    live.loseResponse = true;
    expect((await callback()).status).toBe(202);
    expect((await callback()).status).toBe(202);
    expect(reviews).toHaveLength(pageSize + 1);
  },
);
it.each([{ state: 'closed' }, { merged: true }, { head: { ...pr.head, sha: 'c'.repeat(40) } }])(
  'supersedes a PR changed during marker lookup %j',
  async (change) => {
    const { live, callback, runId, reviews, store } = await running();
    live.afterListing = () => {
      live.pull = { ...pr, ...change };
    };
    expect((await callback()).status).toBe(202);
    expect(reviews).toEqual([]);
    expect((await store.getRunOutcome(runId))?.status).toBe('superseded');
  },
);
it('reports a pending status for the claimed PR with its dashboard URL', async () => {
  const { statuses, runId } = await running({
    DASHBOARD_ORIGIN: 'https://reviews.test',
    GITHUB_CHECK_NAME: '  Review ',
  });
  expect(statuses).toMatchObject([
    { state: 'pending', context: 'Review/pr-4', target_url: `https://reviews.test/jobs/${runId}` },
  ]);
});
it.each([
  ['approve', 'success', /approved/i],
  ['comment', 'success', /advice submitted/i],
  ['request_changes', 'failure', /changes requested/i],
  ['failed', 'error', /failed/i],
] as const)('reports terminal status for %s', async (decision, state, description) => {
  const { callback, statuses } = await running();
  expect((await callback(decision)).status).toBe(202);
  expect(statuses.at(-1)).toEqual({
    state,
    description: expect.stringMatching(description),
    context: 'Compte-rendu review/pr-4',
  });
});
it('reports manual cancellation and suppresses a late verdict', async () => {
  const { core, runId, statuses, reviews, callback } = await running();
  expect((await core.cancelReview(runId, 1)).status).toBe(202);
  await callback();
  expect(reviews).toEqual([]);
  expect(statuses.at(-1)).toMatchObject({ state: 'error', description: 'Review cancelled' });
});
it('reports an expired claim when the next Runner polls', async () => {
  const { app, store, statuses } = fixture();
  await app.fetch(webhook());
  await store.claimNextJob({ jobId: 'old', attempt: 1, occurredAt: '2020-01-01T00:00:00.000Z' });
  await app.fetch(runnerRequest('runner-claim'));
  expect(statuses).toMatchObject([{ state: 'error' }]);
});
it('skips a delayed failure after a fresh attempt claims the same PR and SHA', async () => {
  const { app, live, statuses, callback, runId, store } = await running();
  const blocked = deferred<void>();
  const release = deferred<void>();
  live.beforeRepo = () => {
    live.beforeRepo = undefined;
    blocked.resolve();
    return release.promise;
  };
  const old = callback('failed');
  await blocked.promise;
  await store.claimReview({
    deliveryId: 'retry',
    job: {
      trigger: 'manual',
      installationId: 1,
      repositoryId: 7,
      pullRequestNumber: 4,
      baseSha: pr.base.sha,
      headSha: pr.head.sha,
    },
    occurredAt: new Date().toISOString(),
  });
  const fresh = await app.fetch(runnerRequest('runner-claim'));
  release.resolve();
  expect(((await fresh.json()) as RunnerJobInput).runId).not.toBe(runId);
  expect((await old).status).toBe(202);
  expect(statuses).toMatchObject([{ state: 'pending' }, { state: 'pending' }]);
});
it.each([404, 503])('keeps publication complete when status returns %i', async (status) => {
  const { callback, live, reviews, store, runId } = await running();
  live.statusCode = status;
  expect((await callback()).status).toBe(202);
  expect((await callback()).status).toBe(202);
  expect(reviews).toHaveLength(1);
  expect((await store.getRunOutcome(runId))?.status).toBe('completed');
});

it('supersedes an already closed PR even if its reviews are unavailable', async () => {
  const { live, callback, store, runId, reviews } = await running();
  live.pull = { ...pr, state: 'closed' };
  live.afterListing = () => {
    throw new Error('reviews unavailable');
  };
  expect((await callback()).status).toBe(202);
  expect((await store.getRunOutcome(runId))?.status).toBe('superseded');
  expect(reviews).toEqual([]);
});

it('publishes after a short review page with a malformed total count', async () => {
  const { live, callback, reviews } = await running();
  live.totalCount = 'invalid';
  reviews.push({
    id: 1,
    state: 'COMMENT',
    user: { login: 'other' },
    commit_id: pr.head.sha,
    body: 'Existing review',
  });
  expect((await callback()).status).toBe(202);
  expect(reviews).toHaveLength(2);
});
const access = {
  DASHBOARD_ORIGIN: 'https://reviews.test',
  CLOUDFLARE_ACCESS_TEAM_DOMAIN: 'team.cloudflareaccess.com',
  CLOUDFLARE_ACCESS_AUD: 'review-app',
};

it('rejects private pages and JSON before dispatch even with spoofed Access identity headers', async () => {
  const { app } = fixture(access);
  for (const path of [
    '/',
    '/help',
    '/history',
    '/settings',
    '/jobs/id',
    '/api/dashboard',
    '/api/dashboard-config',
    '/api/jobs',
    '/api/jobs/id',
    '/api/session',
    '/runner-claim',
    '/runner-other',
    '/webhooks/gitea',
    '/auth/login',
    '/api/other',
  ]) {
    const response = await app.fetch(
      new Request(access.DASHBOARD_ORIGIN + path, {
        headers: { 'Cf-Access-Authenticated-User-Email': 'reader@example.test' },
      }),
    );
    expect(response.status, path).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  }
});

const accessKeys = () =>
  crypto.subtle.generateKey(
    {
      name: 'RSASSA-PKCS1-v1_5',
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: 'SHA-256',
    },
    false,
    ['sign', 'verify'],
  );
const keys = await accessKeys();
async function assertion(overrides = {}, key = keys.privateKey) {
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const payload = {
    iss: 'https://team.cloudflareaccess.com',
    aud: ['review-app'],
    exp: Math.floor(Date.now() / 1000) + 300,
    email: 'reader@example.test',
    ...overrides,
  };
  const data = encode({ alg: 'RS256' }) + '.' + encode(payload);
  const signature = await crypto.subtle.sign(
    'RSASSA-PKCS1-v1_5',
    key,
    new TextEncoder().encode(data),
  );
  return data + '.' + Buffer.from(signature).toString('base64url');
}
const browser = (path: string, token: string, origin = access.DASHBOARD_ORIGIN) =>
  new Request(origin + path, { headers: { 'Cf-Access-Jwt-Assertion': token } });

it('requires a signed, current Access assertion for this application and origin', async () => {
  const { app } = fixture(access, keys.publicKey);
  for (const token of [
    'bad',
    await assertion({}, (await accessKeys()).privateKey),
    await assertion({ iss: 'https://wrong.test' }),
    await assertion({ aud: 'other' }),
    await assertion({ exp: 1 }),
    await assertion({ exp: undefined }),
    await assertion({ nbf: 4102444800 }),
  ]) {
    const response = await app.fetch(browser('/api/jobs', token));
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
  }
  const jwt = await assertion();
  expect((await app.fetch(browser('/api/jobs', jwt, 'https://preview.workers.dev'))).status).toBe(
    401,
  );
  for (const missing of Object.keys(access)) {
    const broken = fixture({ ...access, [missing]: '' }, keys.publicKey);
    expect((await broken.app.fetch(browser('/api/jobs', jwt))).status).toBe(401);
  }
  for (const request of [
    browser('/api/session', jwt),
    new Request(access.DASHBOARD_ORIGIN + '/api/session', {
      headers: { cookie: 'CF_Authorization=' + jwt },
    }),
  ]) {
    const response = await app.fetch(request);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      signedIn: true,
      account: { login: 'reader@example.test' },
      operator: false,
    });
  }
});

it('keeps only the read dashboard and independently authenticated machine endpoints', async () => {
  const { app } = fixture(access, keys.publicKey);
  const jwt = await assertion();
  const config = await app.fetch(browser('/api/dashboard-config', jwt));
  expect(config.headers.get('cache-control')).toBe('no-store');
  expect(await config.json()).toMatchObject({ readOnly: true });
  const head = await app.fetch(new Request(browser('/api/session', jwt), { method: 'HEAD' }));
  expect(head.status).toBe(405);
  expect(head.headers.get('cache-control')).toBe('no-store');
  for (const path of [
    '/auth/github',
    '/api/model-settings',
    '/api/jobs/id/cancel',
    '/api/jobs/id/effort-details',
    '/api/review-configuration',
    '/api/review-configuration/catalog',
    '/runner-read-token',
    '/webhooks/github',
    '/api/other',
    '/runner-claim/extra',
  ]) {
    for (const method of ['GET', 'POST']) {
      const response = await app.fetch(new Request(browser(path, jwt), { method }));
      expect(response.status, path).toBe(404);
    }
  }
  for (const path of [
    '/runner-claim',
    '/runner-evidence',
    '/runner-callback',
    '/runner-progress',
    '/runner-llm/revoke',
    '/runner-llm/usage',
    '/runner-llm/issue-v2',
  ]) {
    for (const method of path === '/runner-claim' ? ['HEAD', 'POST'] : ['POST']) {
      const request = new Request(access.DASHBOARD_ORIGIN + path, { method });
      expect((await app.fetch(request)).status).toBe(401);
      request.headers.set('authorization', 'Bearer test-runner');
      expect([200, 204, 400, 503], path).toContain((await app.fetch(request)).status);
    }
  }
});

it('fails closed when Access signing keys are unavailable', async () => {
  const app = createApplication(fixture(access).env, {
    accessKey: async () => {
      throw new Error('offline');
    },
  });
  const response = await app.fetch(browser('/api/session', await assertion()));
  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
});

it('uses an injected reader login for private pages and API reads', async () => {
  const { env } = fixture(access);
  let logins = 0;
  const app = createApplication(env, {
    accessKey: async () => keys.publicKey,
    readerLogin: async (request) => {
      logins++;
      if (logins === 1) expect(request.url).toBe(access.DASHBOARD_ORIGIN + '/api/session');
      return 'local-reader';
    },
  });
  const session = await app.fetch(new Request(access.DASHBOARD_ORIGIN + '/api/session'));
  expect(session.status).toBe(200);
  expect(session.headers.get('cache-control')).toBe('no-store');
  expect(await session.json()).toEqual({
    signedIn: true,
    account: { login: 'local-reader' },
    operator: false,
  });
  expect(logins).toBe(1);

  expect(await app.handle(new Request(access.DASHBOARD_ORIGIN + '/history'))).toBeNull();
  expect(logins).toBe(2);
});

it('does not fall back to Access when an injected reader login rejects', async () => {
  const { env } = fixture(access);
  let logins = 0;
  const app = createApplication(env, {
    accessKey: async () => keys.publicKey,
    readerLogin: async () => {
      logins++;
      return undefined;
    },
  });
  const response = await app.fetch(browser('/api/session', await assertion()));
  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(logins).toBe(1);
});

it('fails closed when an injected reader login throws', async () => {
  const { env } = fixture(access);
  const app = createApplication(env, {
    readerLogin: async () => {
      throw new Error('reader store unavailable');
    },
  });
  const response = await app.fetch(new Request(access.DASHBOARD_ORIGIN + '/api/session'));
  expect(response.status).toBe(401);
  expect(response.headers.get('cache-control')).toBe('no-store');
});
it('reviews the updated head and serves the private job from D1 after Gitea goes offline', async () => {
  const { app, live, reviews, statuses } = fixture(
    { ...access, GITEA_PUBLIC_URL: 'https://forge.test/site/' },
    keys.publicKey,
  );
  expect((await app.fetch(webhook())).status).toBe(202);
  live.pull = { ...pr, head: { ...pr.head, sha: 'c'.repeat(40) } };
  expect((await app.fetch(webhook('synchronized', live.pull))).status).toBe(202);
  const jwt = await assertion();
  const overview = await app.fetch(browser('/api/dashboard', jwt));
  expect(overview.headers.get('cache-control')).toBe('no-store');
  expect(await overview.json()).toMatchObject({
    tasks: [
      {
        identity: {
          kind: 'private',
          pullRequestUrl: 'https://forge.test/site/team/project/pulls/4',
          headSha: live.pull.head.sha,
        },
      },
    ],
  });
  const input = (await (await app.fetch(runnerRequest('runner-claim'))).json()) as RunnerJobInput;
  expect(input.headSha).toBe(live.pull.head.sha);
  const data = JSON.parse(await successfulCallback(input.runId, input.id, input.attempt));
  const advice = 'Reuse the queue.';
  data.result.markdown +=
    '\n## Architect disposition\n\n**Rewrite or change approach**\n\n' + advice + '\n';
  data.result.architect = { disposition: 'rewrite', adviceLength: advice.length };
  const usage = {
    version: 1,
    models: [
      {
        route: 'reviewer',
        model: 'model',
        requests: 1,
        incompleteRequests: 0,
        inputTokens: { total: 200, reportedRequests: 1 },
        uncachedInputTokens: null,
        cacheReadTokens: null,
        cacheWriteTokens: null,
        outputTokens: null,
        reasoningTokens: null,
      },
    ],
  };
  expect(
    (
      await app.fetch(
        runnerRequest(
          'runner-callback',
          JSON.stringify({ ...data, usage, baseSha: input.baseSha, headSha: input.headSha }),
        ),
      )
    ).status,
  ).toBe(202);
  expect(reviews).toMatchObject([{ commit_id: input.headSha, state: 'COMMENT' }]);
  expect(statuses.at(-1)).toMatchObject({
    state: 'success',
    target_url: access.DASHBOARD_ORIGIN + '/jobs/' + input.runId,
  });
  live.status = 503;
  const path = '/api/jobs/' + input.runId;
  expect((await app.fetch(new Request(access.DASHBOARD_ORIGIN + path))).status).toBe(401);
  const response = await app.fetch(browser(path, jwt));
  expect(response.headers.get('cache-control')).toBe('no-store');
  const identity = {
    repositoryFullName: 'team/project',
    pullRequestNumber: 4,
    pullRequestUrl: 'https://forge.test/site/team/project/pulls/4',
    baseRef: 'main',
    headRef: 'feature',
    baseSha: pr.base.sha,
    headSha: live.pull.head.sha,
  };
  expect(await response.json()).toMatchObject({
    task: { status: 'completed', identity },
    usage,
    architectAdvice: { advice },
  });
  expect(await (await app.fetch(browser('/api/jobs', jwt))).json()).toMatchObject({
    tasks: expect.arrayContaining([
      expect.objectContaining({ identity: expect.objectContaining(identity) }),
    ]),
  });
});
