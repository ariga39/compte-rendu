import { DateTime, Effect } from 'effect';
import type { GitHubAdapter } from './github-adapter-contract';
import type { ReviewCheckSetupDefer, ReviewJob, ReviewOutcome } from './review-records';
import type { ReviewCompletionStateStore } from './review-publication';
import type { RunStatusReporter } from './scm-platform';

const checkStatusForOutcome = (
  outcome: ReviewOutcome | undefined,
): 'in_progress' | 'success' | 'failure' | 'cancelled' | undefined =>
  outcome?.status === 'completed'
    ? 'success'
    : outcome?.status === 'failed'
      ? 'failure'
      : outcome?.status === 'superseded' || outcome?.status === 'cancelled'
        ? 'cancelled'
        : outcome?.status === 'scheduled' && outcome.runnerJobId !== undefined
          ? 'in_progress'
          : undefined;

export const publishTerminalCheck = async (input: {
  github: GitHubAdapter;
  stateStore: ReviewCompletionStateStore;
  runId: string;
}): Promise<boolean> => {
  const { github, stateStore, runId } = input;
  if (github.updateCheckRun === undefined) return false;
  const outcome = await stateStore.getRunOutcome(runId);
  if (!outcome || outcome.status === 'scheduled' || outcome.status === 'cancelled') return false;
  return reportCheck(github, runId, outcome);
};

export const createGitHubStatus = (
  github: GitHubAdapter,
  stateStore: ReviewCompletionStateStore,
  defer?: ReviewCheckSetupDefer,
): RunStatusReporter => ({
  setup: (runId, job) => startCheckSetup(github, stateStore, runId, job, defer),
  report: (runId, outcome) => reportCheck(github, runId, outcome),
});

async function reportCheck(github: GitHubAdapter, runId: string, outcome: ReviewOutcome) {
  const status = checkStatusForOutcome(outcome);
  if (!github.updateCheckRun || outcome.checkRunId === undefined || !status) return false;
  await github.updateCheckRun({
    runId,
    repositoryId: outcome.repositoryId,
    pullRequestNumber: outcome.pullRequestNumber,
    headSha: outcome.headSha,
    installationId: outcome.installationId,
    checkRunId: outcome.checkRunId,
    status,
    ...(outcome.status === 'cancelled' ? { cancellationReason: 'manual' as const } : {}),
    ...(status === 'success' && outcome.decision !== undefined
      ? { decision: outcome.decision }
      : {}),
  });
  return true;
}

const checkSetupLeaseDuration = { minutes: 1 } as const;

export const setupCheck = Effect.fn('setupCheck')(function* (
  github: GitHubAdapter,
  stateStore: ReviewCompletionStateStore,
  runId: string,
  job: ReviewJob,
) {
  const now = yield* DateTime.now;
  const setupClaim = DateTime.formatIso(now);
  const staleBefore = DateTime.formatIso(DateTime.subtract(now, checkSetupLeaseDuration));
  const claimed = yield* Effect.tryPromise(() =>
    stateStore.claimCheckSetup({ runId, claimedAt: setupClaim, staleBefore }),
  ).pipe(Effect.catch(() => Effect.succeed(false)));
  if (!claimed) return;

  const recorded = yield* Effect.tryPromise(async () => {
    if (!github.createCheckRun) return false;
    const check = await github.createCheckRun({
      repositoryId: job.repositoryId,
      pullRequestNumber: job.pullRequestNumber,
      installationId: job.installationId,
      headSha: job.headSha,
      runId,
    });
    return stateStore.recordCheckRun({ runId, checkRunId: check.id, setupClaim });
  }).pipe(Effect.catch(() => Effect.succeed(false)));
  if (!recorded) {
    yield* Effect.tryPromise(() => stateStore.markCheckSetupFailed({ runId, setupClaim })).pipe(
      Effect.ignore,
    );
    return;
  }
  if (!github.updateCheckRun) return;
  const read = Effect.tryPromise(() => stateStore.getRunOutcome(runId)).pipe(
    Effect.catch(() => Effect.succeed(undefined)),
  );
  const current = yield* read;
  if (!current) return;
  const deliver = (outcome: ReviewOutcome) =>
    Effect.tryPromise(() => reportCheck(github, runId, outcome)).pipe(Effect.ignore);
  yield* deliver(current);
  // A terminal transition may have won during the in-progress write.
  if (checkStatusForOutcome(current) === 'in_progress') {
    const latest = yield* read;
    if (latest && latest.status !== 'scheduled') yield* deliver(latest);
  }
});

export const startCheckSetup = Effect.fn('startCheckSetup')(function* (
  github: GitHubAdapter,
  stateStore: ReviewCompletionStateStore,
  runId: string,
  job: ReviewJob,
  defer?: ReviewCheckSetupDefer,
) {
  const task = setupCheck(github, stateStore, runId, job);
  if (defer === undefined) return yield* task;
  yield* Effect.sync(() => defer(task));
});
