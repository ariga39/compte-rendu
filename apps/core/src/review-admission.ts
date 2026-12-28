import type { OperationalLog } from '@compte-rendu/contracts';
import { Effect, Schema } from 'effect';
import {
  reportTerminalStatus,
  reportExpiredClaims,
  type RunStatusReporter,
  currentIso,
  recordOperationalLog,
  type ScmPublicationAdapter,
  ReviewJob,
  type CancelRunnerJob,
  type ReviewApproval,
  type ReviewDeliveryRecord,
} from '@compte-rendu/scm';
import {
  resetPreviousReviewVerdicts,
  ReviewResetFailed,
  type ReviewCompletionStateStore,
} from './review-publication';
import type { ReviewLifecycleStore } from './review-lifecycle-store';

export type ReviewAdmissionStore = ReviewCompletionStateStore;

class SchedulingFailed extends Schema.TaggedError<SchedulingFailed>()('SchedulingFailed', {
  message: Schema.String,
}) {}

export interface AdmissionDependencies {
  readonly publication: ScmPublicationAdapter;
  readonly stateStore: ReviewCompletionStateStore;
  readonly cancelRunnerJob?: CancelRunnerJob;
  readonly log?: OperationalLog;
  readonly status: RunStatusReporter;
}

export const claimAndSchedule = (
  dependencies: AdmissionDependencies,
  deliveryId: string,
  job: ReviewJob,
  approval?: ReviewApproval,
) =>
  Effect.gen(function* () {
    const { publication, stateStore, cancelRunnerJob, log, status } = dependencies;
    const occurredAt = yield* currentIso;
    const validatedJob = yield* Schema.decodeUnknownEffect(ReviewJob)(job).pipe(
      Effect.mapError(() => new SchedulingFailed({ message: 'Review job is invalid' })),
    );
    const claim = yield* Effect.tryPromise({
      try: () =>
        stateStore.claimReview({
          deliveryId,
          job: validatedJob,
          occurredAt,
          approval,
          onExpiredClaims: reportExpiredClaims(status, stateStore),
        }),
      catch: () => new SchedulingFailed({ message: 'Review state could not be claimed' }),
    }).pipe(
      Effect.catchTag('SchedulingFailed', (error) =>
        Effect.gen(function* () {
          yield* recordOperationalLog(log, {
            phase: 'core',
            outcome: 'retryable',
            deliveryId,
            reason: 'state_failure',
          });
          return yield* Effect.fail(error);
        }),
      ),
    );

    if (claim.kind !== 'claimed') {
      if (status.setup && claim.runId !== undefined && claim.checkSetupStatus === 'pending') {
        yield* status.setup(claim.runId, job);
      }
      return {
        disposition: claim.disposition,
        ...(claim.blockingCleanupStatus === undefined
          ? {}
          : { blockingCleanupStatus: claim.blockingCleanupStatus }),
      };
    }
    const admission =
      claim.blockingCleanupStatus === undefined
        ? {}
        : { blockingCleanupStatus: claim.blockingCleanupStatus };

    if (claim.supersededRunIds !== undefined) {
      for (const supersededRunId of claim.supersededRunIds) {
        yield* reportTerminalStatus(status, stateStore, supersededRunId);
      }
    }

    if (status.setup) yield* status.setup(claim.runId, job);

    // Eager cleanup is retried by the claim path. A late failure here must not
    // overwrite a run whose Runner already confirmed the reset and started.
    yield* resetPreviousReviewVerdicts(publication, stateStore, claim.runId, job).pipe(
      Effect.catch((error) =>
        recordOperationalLog(log, {
          phase: 'core',
          outcome: 'retryable',
          deliveryId,
          reason: 'review_reset_failed',
          ...(error instanceof ReviewResetFailed && error.operation !== undefined
            ? { operation: error.operation }
            : {}),
          ...(error instanceof ReviewResetFailed && error.status !== undefined
            ? { status: error.status }
            : {}),
        }),
      ),
    );

    if (claim.activeRunnerJob !== undefined) {
      if (cancelRunnerJob === undefined) {
        return { disposition: 'scheduled' as const, ...admission };
      }
      const superseded = yield* Effect.tryPromise({
        try: () =>
          stateStore.markRunSuperseded({ runId: claim.activeRunnerJob!.runId, occurredAt }),
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      if (!superseded) return { disposition: 'scheduled' as const, ...admission };
      yield* reportTerminalStatus(status, stateStore, claim.activeRunnerJob.runId);
      const canceled = yield* Effect.tryPromise({
        try: () => cancelRunnerJob(claim.activeRunnerJob!.jobId, claim.activeRunnerJob!.claimedAt),
        catch: () => undefined,
      }).pipe(
        Effect.map((ack) => ack !== 'pending'),
        Effect.catch(() => Effect.succeed(false)),
      );
      if (!canceled) return { disposition: 'scheduled' as const, ...admission };
      const cleared = yield* Effect.tryPromise({
        try: () =>
          stateStore.clearRunnerJob({
            runId: claim.activeRunnerJob!.runId,
            jobId: claim.activeRunnerJob!.jobId,
          }),
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      if (!cleared) return { disposition: 'scheduled' as const, ...admission };
    }

    yield* recordOperationalLog(log, {
      phase: 'core',
      outcome: 'scheduled',
      deliveryId,
      runId: claim.runId,
    });
    return { disposition: 'scheduled' as const, ...admission };
  });

export const recordDelivery = (stateStore: ReviewLifecycleStore, input: ReviewDeliveryRecord) => {
  return Effect.tryPromise({
    try: () => stateStore.recordDelivery(input),
    catch: () => new SchedulingFailed({ message: 'Review outcome could not be recorded' }),
  });
};

export function createAdmissionPorts(deps: Omit<AdmissionDependencies, 'publication' | 'status'>) {
  return {
    claimAndSchedule: (
      adapter: Pick<AdmissionDependencies, 'publication' | 'status'>,
      deliveryId: string,
      job: ReviewJob,
      approval?: ReviewApproval,
    ) =>
      claimAndSchedule(
        { ...deps, publication: adapter.publication, status: adapter.status },
        deliveryId,
        job,
        approval,
      ),
    recordDelivery: (input: ReviewDeliveryRecord) => recordDelivery(deps.stateStore, input),
  };
}
