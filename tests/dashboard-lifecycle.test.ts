import { expect, it, vi } from 'vitest';
import { createCoreWorker } from './support/core-worker-runtime';
import { createD1ReviewStateStore } from '../apps/core/src/index';
import { createReviewCoordinator } from './support/review-coordinator';
import { SqliteD1Database } from './support/d1-database';
import { recordTestEvidence } from './support/core-worker-harness';

const time = (seconds: number) => `2026-01-01T00:00:${String(seconds).padStart(2, '0')}.000Z`;
const fixture = async (claim = true) => {
  const database = new SqliteD1Database();
  const store = createD1ReviewStateStore(database);
  const review = await store.claimReview({
    deliveryId: 'lifecycle',
    occurredAt: time(0),
    job: {
      repositoryId: 11,
      pullRequestNumber: 42,
      installationId: 7,
      baseSha: '1'.repeat(40),
      headSha: '2'.repeat(40),
      trigger: 'automatic',
    },
  });
  if (review.kind !== 'claimed') throw new Error('not admitted');
  if (claim) await store.claimNextJob({ jobId: 'runner-job', attempt: 1, occurredAt: time(1) });
  const identity = { runId: review.runId, jobId: 'runner-job', attempt: 1 };
  const detail = async () => {
    const worker = createCoreWorker({
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'unused',
      RUNNER_AUTH_TOKEN: 'unused',
    });
    return (await worker.getPublicJobDetail(review.runId)).json();
  };
  return { database, store, identity, detail };
};

it('fans out the Architect start into the timeline and keeps it after the run ends', async () => {
  const { store, identity, detail } = await fixture();
  const checkout = { stage: 'checkout' as const, startedAt: time(1) };
  const sandbox = { stage: 'sandbox' as const, startedAt: time(2) };
  const agent = { stage: 'agent' as const, startedAt: time(3) };
  await store.recordProgress({
    ...identity,
    receivedAt: time(3),
    sequence: 1,
    stage: 'agent',
    milestones: [checkout, sandbox, agent],
  });
  await store.recordProgress({
    ...identity,
    receivedAt: time(4),
    sequence: 2,
    stage: 'agent',
    milestones: [checkout, sandbox, { ...agent, architectStartedAt: time(4) }],
  });
  await store.markRunCompleted({ runId: identity.runId, occurredAt: time(9) });

  expect(await detail()).toMatchObject({
    task: { status: 'completed' },
    milestones: [checkout, sandbox, agent, { stage: 'architect', startedAt: time(4) }],
  });
});

it('leaves the timeline unchanged when no Architect start was recorded', async () => {
  const { store, identity, detail } = await fixture();
  const checkout = { stage: 'checkout' as const, startedAt: time(1) };
  const agent = { stage: 'agent' as const, startedAt: time(2) };
  await store.recordProgress({
    ...identity,
    receivedAt: time(2),
    sequence: 1,
    stage: 'agent',
    milestones: [checkout, agent],
  });

  expect((await detail()).milestones).toEqual([checkout, agent]);
});

it('retains newer progress and immutable milestones when a terminal snapshot races it', async () => {
  const { store, identity, detail } = await fixture();
  await Promise.all([
    store.recordProgress({
      ...identity,
      receivedAt: time(5),
      sequence: 3,
      stage: 'agent',
      milestones: [
        { stage: 'checkout', startedAt: time(1) },
        { stage: 'sandbox', startedAt: time(2) },
        { stage: 'agent', startedAt: time(3) },
      ],
    }),
    store.recordTerminalLifecycle({
      ...identity,
      receivedAt: time(6),
      sequence: 1,
      stage: 'checkout',
      milestones: [{ stage: 'checkout', startedAt: time(4) }],
    }),
  ]);
  expect(await detail()).toMatchObject({
    task: { stage: 'agent' },
    milestones: [
      { stage: 'checkout', startedAt: time(1) },
      { stage: 'sandbox', startedAt: time(2) },
      { stage: 'agent', startedAt: time(3) },
    ],
  });
});

it('persists bounded failure categories and keeps the first terminal time', async () => {
  const { store, identity, detail } = await fixture();
  await store.markSchedulingFailed({
    runId: identity.runId,
    occurredAt: time(10),
    failure: { phase: 'sandbox', reason: 'timeout' },
  });
  await store.markSchedulingFailed({
    runId: identity.runId,
    occurredAt: time(20),
    failure: { phase: 'publication', reason: 'unknown' },
  });
  expect(await detail()).toMatchObject({
    task: {
      status: 'failed',
      terminalAt: time(10),
      failure: { phase: 'sandbox', reason: 'timeout' },
    },
  });
});

it('shows durable result receipt and publication milestones without inventing execution stages', async () => {
  const { store, identity, detail } = await fixture();
  await store.recordResultReceived({ ...identity, occurredAt: time(8) });
  expect(await detail()).toMatchObject({
    task: { processing: 'received', resultReceivedAt: time(8), publicationStartedAt: null },
  });
  await store.claimRunPublication({
    runId: identity.runId,
    occurredAt: time(9),
    publishing: true,
  });
  expect(await detail()).toMatchObject({
    task: { processing: 'publishing', publicationStartedAt: time(9) },
    processingMilestones: [
      { stage: 'received', startedAt: time(8) },
      { stage: 'publishing', startedAt: time(9) },
    ],
  });
  await store.markRunCompleted({ runId: identity.runId, occurredAt: time(10) });
  expect(await detail()).toMatchObject({
    task: { processing: null, resultReceivedAt: time(8), publicationStartedAt: time(9) },
  });
});

it('counts a manual cancellation separately from failures in the received cohort', async () => {
  const { store, identity } = await fixture(false);
  await store.cancelRun({ runId: identity.runId, requestedByUid: 17, occurredAt: time(2) });
  const overview = (since: string) => store.getPublicOverview({ since, limit: 25 });
  expect((await overview(time(0))).counts).toMatchObject({ cancelledLast24h: 1, failedLast24h: 0 });
  expect((await overview(time(1))).counts).toMatchObject({ cancelledLast24h: 0, failedLast24h: 0 });
});

it('counts the received cohort and independently overlapping cleanup attention', async () => {
  const { store, identity } = await fixture();
  await store.markRunCompleted({ runId: identity.runId, occurredAt: '2026-01-03T00:00:00.000Z' });
  expect(
    (
      await store.getPublicOverview({
        limit: 25,
        since: '2026-01-02T12:00:00.000Z',
      })
    ).counts,
  ).toEqual({
    queued: 0,
    claimed: 0,
    publishedLast24h: 0,
    failedLast24h: 0,
    cancelledLast24h: 0,
    cleanupAttention: 1,
  });
});

it('projects an authenticated failed callback through a fresh dashboard worker', async () => {
  const { database, identity, detail } = await fixture();
  const worker = createCoreWorker(
    {
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'unused',
      EVIDENCE_BUCKET: { put: async () => undefined },
    },
    { github: {} },
  );
  const response = await worker.handleRunnerCallback(
    new Request('https://reviews.test/runner-callback', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        version: 2,
        id: identity.jobId,
        runId: identity.runId,
        attempt: 1,
        baseSha: '1'.repeat(40),
        headSha: '2'.repeat(40),
        status: 'failed',
        stage: 'cleanup',
        sandbox: { cleanup: 'destroyed' },
        evidence: { id: 'evidence', status: 'incomplete' },
        timestamps: {},
        failure: { reason: 'invalid-output' },
      }),
    }),
  );
  expect(response.status).toBe(202);
  expect(await detail()).toMatchObject({
    task: {
      status: 'failed',
      failure: { phase: 'output_validation', reason: 'invalid_output' },
      resultReceivedAt: expect.any(String),
      cleanup: 'destroyed',
      processing: null,
    },
  });
});

it('does not advance a live report that changes an already recorded milestone', async () => {
  const { store, identity, detail } = await fixture();
  await store.recordProgress({
    ...identity,
    receivedAt: time(2),
    sequence: 1,
    stage: 'checkout',
    milestones: [{ stage: 'checkout', startedAt: time(1) }],
  });
  expect(
    await store.recordProgress({
      ...identity,
      receivedAt: time(5),
      sequence: 2,
      stage: 'agent',
      milestones: [
        { stage: 'checkout', startedAt: time(3) },
        { stage: 'agent', startedAt: time(4) },
      ],
    }),
  ).toBe(false);
  expect(await detail()).toMatchObject({
    task: { stage: 'checkout' },
    milestones: [{ stage: 'checkout', startedAt: time(1) }],
  });
});

it.each(['complete', 'publication', 'fail', 'supersede', 'replace'] as const)(
  'persists immutable terminal time through the %s path',
  async (path) => {
    const { store, identity, detail } = await fixture(path !== 'replace');
    const terminal = { runId: identity.runId, occurredAt: time(10) };
    if (path === 'complete') await store.markRunCompleted(terminal);
    if (path === 'publication') await store.completeRunPublication({ ...terminal });
    if (path === 'fail') await store.markSchedulingFailed(terminal);
    if (path === 'supersede') await store.markRunSuperseded(terminal);
    if (path === 'replace')
      await store.claimReview({
        deliveryId: 'replacement',
        occurredAt: time(10),
        job: {
          repositoryId: 11,
          pullRequestNumber: 42,
          installationId: 7,
          baseSha: '1'.repeat(40),
          headSha: '3'.repeat(40),
          trigger: 'automatic',
        },
      });
    expect(await detail()).toMatchObject({
      task: {
        terminalAt: time(10),
        status:
          path === 'complete' || path === 'publication'
            ? 'completed'
            : path === 'fail'
              ? 'failed'
              : 'superseded',
      },
    });
    await store.markRunCompleted({ ...terminal, occurredAt: time(20) });
    await store.markRunSuperseded({ ...terminal, occurredAt: time(20) });
    await store.markSchedulingFailed({ ...terminal, occurredAt: time(20) });
    expect(await detail()).toMatchObject({ task: { terminalAt: time(10) } });
  },
);

it('records publication start and completion at their actual transitions', async () => {
  const { store, identity, detail } = await fixture();
  vi.useFakeTimers();
  vi.setSystemTime(new Date(time(5)));
  try {
    const coordinator = createReviewCoordinator({
      stateStore: store,
      github: {
        loadReviewTarget: async () => {
          vi.setSystemTime(new Date(time(10)));
          return { headSha: '2'.repeat(40), files: [] };
        },
        createReview: async () => {
          vi.setSystemTime(new Date(time(20)));
          return { kind: 'created', review: {} };
        },
      },
    });
    expect(
      await coordinator.completeReview({
        runId: identity.runId,
        output: {
          version: 2,
          decision: 'comment',
          markdown: '## Review: No actionable findings.',
        },
      }),
    ).toBe('completed');
    expect(await detail()).toMatchObject({
      task: { publicationStartedAt: time(10), terminalAt: time(20) },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('serves every public query without contacting GitHub or Runner', async () => {
  const { database, identity } = await fixture();
  let externalRequests = 0;
  const forbidden = async (): Promise<never> => {
    externalRequests += 1;
    throw new Error('external read forbidden');
  };
  const worker = createCoreWorker(
    {
      REVIEW_DB: database,
      GITHUB_APP_ID: '1',
      GITHUB_APP_PRIVATE_KEY: 'unused',
      RUNNER: { fetch: forbidden },
    },
    {
      github: {
        getRepositoryMetadata: forbidden,
        getRepositoryUrl: forbidden,
        getPullRequest: forbidden,
      },
    },
  );
  for (const response of [
    await worker.getDashboardOverview(),
    await worker.listPublicJobs(new URLSearchParams()),
    await worker.getPublicJobDetail(identity.runId),
  ]) {
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const body = await response.text();
    expect(body).not.toContain('repositoryId');
    expect(body).not.toContain('installationId');
  }
  expect(externalRequests).toBe(0);
});

it('records pre-handoff failure at the failure time rather than the earlier claim time', async () => {
  const { database, detail } = await fixture(false);
  vi.useFakeTimers();
  vi.setSystemTime(new Date(time(5)));
  try {
    const worker = createCoreWorker(
      { REVIEW_DB: database, GITHUB_APP_ID: '1', GITHUB_APP_PRIVATE_KEY: 'unused' },
      {
        github: {
          loadReviewTarget: async () => ({ headSha: '2'.repeat(40) }),
          getRepositoryUrl: async () => {
            vi.setSystemTime(new Date(time(10)));
            throw new Error('lookup unavailable');
          },
        },
      },
    );
    expect(
      (
        await worker.claimRunnerJob(
          new Request('https://reviews.test/runner-claim', {
            method: 'POST',
          }),
        )
      ).status,
    ).toBe(503);
    expect(await detail()).toMatchObject({
      task: { claimedAt: time(5), terminalAt: time(10), status: 'failed' },
    });
  } finally {
    vi.useRealTimers();
  }
});

it('does not report fresh progress when a terminal snapshot is repeated', async () => {
  const { store, identity, detail } = await fixture();
  const snapshot = {
    ...identity,
    sequence: 1,
    stage: 'checkout' as const,
    milestones: [{ stage: 'checkout' as const, startedAt: time(1) }],
  };
  await store.recordTerminalLifecycle({ ...snapshot, receivedAt: time(2) });
  await store.recordTerminalLifecycle({ ...snapshot, receivedAt: time(10) });
  expect(await detail()).toMatchObject({ task: { lastProgressAt: time(2) } });
});

it('retains callback observation times after supersession without treating cleanup finish as success', async () => {
  const { store, identity, detail } = await fixture();
  await store.markRunSuperseded({ runId: identity.runId, occurredAt: time(10) });
  await recordTestEvidence(store, {
    runId: identity.runId,
    sandboxCleanup: 'failed',
    evidence: {
      key: `reviews/${identity.runId}`,
      status: 'incomplete',
      size: 1,
      sha256: 'a'.repeat(64),
      uploadedAt: time(25),
      executionStartedAt: time(2),
      submissionCompletedAt: time(8),
      cleanupCompletedAt: time(20),
    },
  });
  expect(await detail()).toMatchObject({
    task: {
      status: 'superseded',
      terminalAt: time(10),
      cleanup: 'failed',
      executionStartedAt: time(2),
      submissionCompletedAt: time(8),
      cleanupCompletedAt: time(20),
    },
  });
});

it('does not disclose arbitrary callback strings as public observation timestamps', async () => {
  const { store, identity, detail } = await fixture();
  await recordTestEvidence(store, {
    runId: identity.runId,
    evidence: {
      key: `reviews/${identity.runId}`,
      status: 'incomplete',
      size: 1,
      sha256: 'a'.repeat(64),
      uploadedAt: time(25),
      executionStartedAt: 'private callback diagnostic',
      submissionCompletedAt: 'secret-like fixture',
      cleanupCompletedAt: time(20),
    },
  });
  const result = await detail();
  expect(result).toMatchObject({
    task: { executionStartedAt: null, submissionCompletedAt: null, cleanupCompletedAt: time(20) },
  });
  expect(JSON.stringify(result)).not.toContain('private callback diagnostic');
  expect(JSON.stringify(result)).not.toContain('secret-like fixture');
});
