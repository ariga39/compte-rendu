import { describe, expect, it } from 'vitest';
import { createD1ReviewStateStore, type ReviewJob } from '../apps/core/src/index';
import type { ReviewDecision } from '../packages/contracts/src';
import { createCoreWorker } from './support/core-worker-runtime';
import { claimGithub, coreEnv } from './support/core-worker-harness';
import { SqliteD1Database } from './support/d1-database';

type RoundScope = {
  readonly pullRequestNumber?: number;
  readonly repositoryId?: number;
};

/**
 * One pull request's D1 history. Rounds are admitted and published through the
 * production writes, in order, with generated delivery ids, heads and
 * timestamps; each case only states the decisions that matter.
 */
const reviewHistory = () => {
  const database = new SqliteD1Database();
  const store = createD1ReviewStateStore(database);
  let rounds = 0;
  const occurredAt = () => new Date(Date.UTC(2026, 8, 1, 0, 0, rounds)).toISOString();
  const admit = async ({ pullRequestNumber = 42, repositoryId = 11 }: RoundScope = {}) => {
    rounds += 1;
    const headSha = String(rounds).repeat(40);
    const job: ReviewJob = {
      installationId: 7,
      repositoryId,
      pullRequestNumber,
      baseSha: '0'.repeat(40),
      headSha,
      trigger: 'automatic',
    };
    const admitted = await store.claimReview({
      deliveryId: `delivery-${rounds}`,
      job,
      occurredAt: occurredAt(),
    });
    if (admitted.kind !== 'claimed') throw new Error('round was not admitted');
    return { runId: admitted.runId, headSha };
  };
  const publish = async (decision: ReviewDecision, scope?: RoundScope) => {
    const round = await admit(scope);
    await store.completeRunPublication({ runId: round.runId, occurredAt: occurredAt(), decision });
    return round;
  };
  const claim = async (headSha: string, request?: Request) => {
    const worker = createCoreWorker(coreEnv(database), {
      github: claimGithub(headSha),
      getReadInstallationToken: async () => ({
        token: 'repository-read-token',
        expiresAt: '2026-09-01T01:00:00.000Z',
      }),
    });
    const response = await worker.claimRunnerJob(
      request ?? new Request('https://reviews.test/runner-claim', { method: 'POST' }),
    );
    expect(response.status).toBe(200);
    return (await response.json()) as {
      priorNonApproveRounds?: number;
      architectRoundThreshold?: number;
      runId: string;
    };
  };
  return {
    admit,
    publish,
    claim,
    configureThreshold: (value: number) =>
      database
        .prepare('UPDATE review_configuration SET architect_round_threshold = ? WHERE id = 1')
        .bind(value)
        .run(),
    fail: (runId: string) => store.markSchedulingFailed({ runId, occurredAt: occurredAt() }),
    supersede: (runId: string) => store.markRunSuperseded({ runId, occurredAt: occurredAt() }),
    complete: (runId: string) => store.markRunCompleted({ runId, occurredAt: occurredAt() }),
    close: () => database.close(),
  };
};

describe('Prior published review rounds in the Runner claim', () => {
  it('claims a pull request with no published history at zero prior rounds', async () => {
    const history = reviewHistory();
    try {
      const { headSha } = await history.admit();

      await expect(history.claim(headSha)).resolves.toMatchObject({
        priorNonApproveRounds: 0,
        architectRoundThreshold: 3,
      });
    } finally {
      history.close();
    }
  });

  it('carries the configured Architect round threshold into the Runner claim', async () => {
    const history = reviewHistory();
    try {
      await history.configureThreshold(1);
      const current = await history.admit();

      await expect(history.claim(current.headSha)).resolves.toMatchObject({
        architectRoundThreshold: 1,
      });
    } finally {
      history.close();
    }
  });

  it('counts only this pull request’s published non-approve rounds', async () => {
    const history = reviewHistory();
    try {
      await history.publish('comment');
      await history.publish('request_changes');
      await history.publish('request_changes', { pullRequestNumber: 43 });
      await history.publish('request_changes', { repositoryId: 12 });
      const current = await history.admit();

      await expect(history.claim(current.headSha)).resolves.toMatchObject({
        priorNonApproveRounds: 2,
      });
    } finally {
      history.close();
    }
  });

  it('restarts the count after a published approve', async () => {
    const history = reviewHistory();
    try {
      await history.publish('request_changes');
      await history.publish('request_changes');
      await history.publish('approve');
      await history.publish('comment');
      const current = await history.admit();

      await expect(history.claim(current.headSha)).resolves.toMatchObject({
        priorNonApproveRounds: 1,
      });
    } finally {
      history.close();
    }
  });

  it('ignores rounds that never published a decision', async () => {
    const history = reviewHistory();
    try {
      const failed = await history.admit();
      await history.fail(failed.runId);
      const superseded = await history.admit();
      await history.supersede(superseded.runId);
      const completed = await history.admit();
      await history.complete(completed.runId);
      const current = await history.admit();

      await expect(history.claim(current.headSha)).resolves.toMatchObject({
        priorNonApproveRounds: 0,
      });
    } finally {
      history.close();
    }
  });

  it('reports the same prior rounds for a replayed claim handoff', async () => {
    const history = reviewHistory();
    const requestId = crypto.randomUUID();
    const replayable = () =>
      new Request('https://reviews.test/runner-claim', {
        method: 'POST',
        body: JSON.stringify({ requestId }),
      });
    try {
      await history.publish('comment');
      await history.publish('request_changes');
      const current = await history.admit();

      const first = await history.claim(current.headSha, replayable());
      const replay = await history.claim(current.headSha, replayable());

      expect(first).toMatchObject({ priorNonApproveRounds: 2 });
      expect(replay).toMatchObject({ runId: first.runId, priorNonApproveRounds: 2 });
    } finally {
      history.close();
    }
  });
});
