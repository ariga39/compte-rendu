import { runScheduledMetadataRefresh } from './support/core-worker-runtime';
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

function fixture(options: Partial<ApplicationEnv> = {}) {
  const database = new SqliteD1Database();
  onTestFinished(() => database.close());
  const store = createD1ReviewStateStore(database);
  const live = { pull: pr, status: 200 };
  const app = createApplication({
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
        if (request.url === 'http://internal/forge/api/v1/repositories/7')
          return Response.json({
            id: 7,
            full_name: 'team/project',
            private: true,
            html_url: 'https://forge.test/team/project',
          });
        if (request.url === 'http://internal/forge/api/v1/repos/team/project/pulls/4')
          return Response.json(live.pull, { status: live.status });
        return new Response(null, { status: 404 });
      },
    },
    ...options,
  });
  const claim = () =>
    store.claimNextJob({
      jobId: crypto.randomUUID(),
      attempt: 1,
      occurredAt: new Date().toISOString(),
    });
  return { app, claim, live, store };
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
      404,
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
  expect((await app.fetch(runnerRequest('runner-read-token', renewal))).status).toBe(404);
  expect((await app.fetch(runnerRequest('runner-read-token'))).status).toBe(404);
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
