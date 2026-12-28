import {
  CommitSha,
  REVIEW_ATTEMPT_BUDGET_MS,
  StructuredReviewResult,
  type ArchitectAdvice,
  type OperationalLog,
  type OperationalLogEvent,
  type PublicTaskFailure,
  type ReviewDecision,
  ReviewResetOperation,
} from '@compte-rendu/contracts';
import { Effect, Option, Schema } from 'effect';
import type { CancellationStore } from './cancellation-store';
import type { CheckRunStore } from './check-run-store';
import {
  currentIso,
  recordOperationalLog,
  ReviewResetError,
  type ScmPublicationAdapter,
  type ReviewPublicationCreateResult,
  type ReviewPublicationPayload,
  reportTerminalStatus,
  type RunStatusReporter,
  type ReviewJob,
  type ReviewOutcome,
  formatReviewPublicationMarker,
  formatReviewPublicationPayload,
} from '@compte-rendu/scm';
import type { ReviewLifecycleStore } from './review-lifecycle-store';

export type ReviewCompletionStateStore = ReviewLifecycleStore & CheckRunStore & CancellationStore;

export class ReviewResetFailed extends Schema.TaggedError<ReviewResetFailed>()(
  'ReviewResetFailed',
  {
    operation: Schema.optional(ReviewResetOperation),
    status: Schema.optional(Schema.Int),
  },
) {}

export const resetPreviousReviewVerdicts = Effect.fn('resetPreviousReviewVerdicts')(function* (
  publisher: ScmPublicationAdapter,
  stateStore: ReviewCompletionStateStore,
  runId: string,
  job: ReviewJob,
) {
  if (publisher.resetPreviousVerdicts === undefined) return;
  return yield* Effect.tryPromise({
    try: async () => {
      const previousRunIds = await stateStore.listPriorReviewRunIds(runId);
      if (previousRunIds.length === 0) return;
      return await publisher.resetPreviousVerdicts!({
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        installationId: job.installationId,
        headSha: job.headSha,
        previousRunIds,
      });
    },
    catch: (error) =>
      new ReviewResetFailed(
        error instanceof ReviewResetError
          ? {
              operation: error.operation,
              ...(error.status === undefined ? {} : { status: error.status }),
            }
          : {},
      ),
  }).pipe(Effect.retry({ times: 1 }));
});

const ReviewPublicationTarget = Schema.Struct({
  headSha: CommitSha,
  state: Schema.optional(Schema.Literals(['open', 'closed'])),
});

const ReviewPublicationCreateResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('created'), review: Schema.Unknown }),
  Schema.Struct({ kind: Schema.Literal('stale'), currentHeadSha: CommitSha }),
]);

type ReviewPublicationTarget = typeof ReviewPublicationTarget.Type;

export type ClaimHeadStatus = 'current' | 'stale' | 'unavailable';

export const claimHeadStatus = Effect.fn('claimHeadStatus')(function* (
  publisher: ScmPublicationAdapter,
  job: ReviewJob,
) {
  return yield* Effect.tryPromise({
    try: async () => {
      const value = await publisher.loadReviewTarget({
        repositoryId: job.repositoryId,
        pullRequestNumber: job.pullRequestNumber,
        installationId: job.installationId,
      });
      const target = Schema.decodeUnknownOption(ReviewPublicationTarget)(value);
      if (Option.isNone(target)) return 'unavailable' as const;
      return target.value.headSha === job.headSha ? ('current' as const) : ('stale' as const);
    },
    catch: () => 'unavailable' as const,
  }).pipe(Effect.catch(() => Effect.succeed('unavailable' as const)));
});

export const notifySuperseded = (publisher: ScmPublicationAdapter, outcome: ReviewOutcome) =>
  publisher.notifySuperseded
    ? Effect.tryPromise(() => publisher.notifySuperseded!(outcome)).pipe(Effect.ignore)
    : Effect.void;
type PublicationTerminal =
  | { readonly outcome: 'published' }
  | { readonly outcome: 'superseded' }
  | {
      readonly outcome: 'failed';
      readonly reason: Extract<
        OperationalLogEvent,
        { readonly phase: 'publication'; readonly outcome: 'failed' }
      >['reason'];
    };

const recordPublicationTerminal = (
  log: OperationalLog | undefined,
  runId: string,
  terminal: PublicationTerminal,
) =>
  terminal.outcome === 'failed'
    ? recordOperationalLog(log, {
        phase: 'publication',
        outcome: 'failed',
        runId,
        reason: terminal.reason,
      })
    : recordOperationalLog(log, { phase: 'publication', outcome: terminal.outcome, runId });

/**
 * The Architect's rationale is the final suffix before exactly one trailing
 * newline. Recover it from the already-published Markdown using the small
 * trusted length in the callback; an unusable range leaves the primary review
 * untouched and records no attribution.
 */
export const recoverArchitectAdvice = (
  output: StructuredReviewResult,
): ArchitectAdvice | undefined => {
  const attribution = output.architect;
  if (attribution === undefined) return undefined;
  const { adviceLength, disposition } = attribution;
  const { markdown } = output;
  if (adviceLength <= 0 || !markdown.endsWith('\n') || adviceLength + 1 > markdown.length)
    return undefined;
  const advice = markdown.slice(markdown.length - adviceLength - 1, markdown.length - 1);
  return advice.trim().length === 0 ? undefined : { disposition, advice };
};

export const completeReviewEffect = Effect.fn('completeReview')(function* (
  input: { runId: string; output: unknown; reconcileClaimedAt?: string },
  publisher: ScmPublicationAdapter,
  stateStore: ReviewCompletionStateStore,
  log: OperationalLog | undefined,
  status: RunStatusReporter,
) {
  let occurredAt = yield* currentIso;
  let decision: ReviewDecision | undefined;
  let architect: ArchitectAdvice | undefined;
  const completeRun = Effect.fn('completeRun')(function* () {
    const completedAt = yield* currentIso;
    return yield* Effect.tryPromise({
      try: () =>
        stateStore.completeRunPublication({
          runId: input.runId,
          occurredAt: completedAt,
          decision,
          architect,
        }),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
  });
  const outcome = yield* Effect.tryPromise({
    try: () => stateStore.getRunOutcome(input.runId),
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));

  if (outcome === undefined) {
    yield* recordPublicationTerminal(log, input.runId, {
      outcome: 'failed',
      reason: 'completion_failed',
    });
    return 'failed' as const;
  }
  if (
    input.reconcileClaimedAt !== undefined &&
    (outcome.status !== 'scheduled' || outcome.publicationClaimedAt !== input.reconcileClaimedAt)
  )
    return 'ignored' as const;
  if (outcome.status === 'cancelled') return 'cancelled' as const;
  const claimFailureNotification = Effect.fn('claimFailureNotification')(function* () {
    return yield* Effect.tryPromise({
      try: () => stateStore.claimRunPublication({ runId: input.runId, occurredAt }),
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
  });
  const publishFailureNotification = Effect.fn('publishFailureNotification')(function* (
    claimed: boolean,
  ) {
    if (claimed) yield* reportTerminalStatus(status, stateStore, input.runId);
    if (!publisher.notifyFailure) return;
    const created = yield* Effect.tryPromise(() =>
      publisher.notifyFailure!({ outcome, runId: input.runId, claimed, notifyRequester: true }),
    ).pipe(Effect.isSuccess);
    if (claimed && !created) {
      yield* Effect.tryPromise({
        try: () => stateStore.releaseRunPublicationClaim({ runId: input.runId, occurredAt }),
        catch: () => false,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
    }
  });
  if (outcome.status === 'completed') {
    yield* recordPublicationTerminal(log, input.runId, { outcome: 'published' });
    return 'completed' as const;
  }
  if (outcome.status === 'superseded') {
    yield* notifySuperseded(publisher, outcome);
    yield* reportTerminalStatus(status, stateStore, input.runId);
    yield* recordPublicationTerminal(log, input.runId, { outcome: 'superseded' });
    return 'ignored' as const;
  }
  if (outcome.status === 'failed') {
    const notificationClaimed = yield* claimFailureNotification();
    yield* publishFailureNotification(notificationClaimed);
    yield* recordPublicationTerminal(log, input.runId, {
      outcome: 'failed',
      reason: 'completion_failed',
    });
    return 'failed' as const;
  }
  if (outcome.status !== 'scheduled') {
    yield* recordPublicationTerminal(log, input.runId, {
      outcome: 'failed',
      reason: 'completion_failed',
    });
    return 'failed' as const;
  }

  let ownsPublication = false;

  const latestOutcome = Effect.tryPromise({
    try: () => stateStore.getRunOutcome(input.runId),
    catch: () => undefined,
  }).pipe(Effect.catch(() => Effect.succeed(undefined)));
  const cancellationWon = latestOutcome.pipe(
    Effect.map((latest) => latest?.status === 'cancelled'),
  );
  const markCompletionFailed = Effect.fn('markCompletionFailed')(function* (
    reason: PublicTaskFailure['reason'] = 'completion_failed',
  ) {
    if (yield* cancellationWon) return { result: 'cancelled' as const, settled: false };
    const failedAt = yield* currentIso;
    // Without a real publishing claim, first write the failed terminal state
    // while preserving any concurrent publisher. A failed terminal write must
    // not leave a failure-notification claim behind for the retry to trip over.
    // A true publishing owner already holds the claim and keeps the original
    // finalization path.
    const statusWriteSucceeded = yield* Effect.tryPromise({
      try: () =>
        stateStore.markSchedulingFailed({
          runId: input.runId,
          occurredAt: failedAt,
          failure: {
            phase: reason === 'invalid_output' ? 'output_validation' : 'publication',
            reason,
          },
          ...(ownsPublication ? {} : { requireUnpublished: true }),
        }),
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    // Cancellation or a concurrent publisher can win before the status CAS.
    // The durable outcome is the winner; only a failed winner may emit failure
    // feedback, a failure Check or comment, or failed telemetry.
    const settled = yield* latestOutcome;
    // A failed post-write read must not hide failure feedback once this attempt
    // wrote the failed status.
    const fallbackFailed = settled === undefined && statusWriteSucceeded;
    if (settled?.status !== 'failed' && !fallbackFailed) {
      return {
        result: settled?.status === 'cancelled' ? ('cancelled' as const) : ('failed' as const),
        settled: false,
      };
    }
    // Take notification ownership only after the failed state is durable.
    const notificationClaimed = ownsPublication || (yield* claimFailureNotification());

    yield* publishFailureNotification(notificationClaimed);
    return { result: 'failed' as const, settled: true };
  });

  const completionFailed = Effect.fn('completionFailed')(function* (
    reason: Extract<PublicationTerminal, { outcome: 'failed' }>['reason'],
  ) {
    const { result, settled } = yield* markCompletionFailed(reason);
    if (result === 'cancelled') return 'cancelled' as const;
    if (settled) yield* recordPublicationTerminal(log, input.runId, { outcome: 'failed', reason });
    return 'failed' as const;
  });

  const decodedOutput = yield* Schema.decodeUnknownEffect(StructuredReviewResult)(
    input.output,
  ).pipe(Effect.catch(() => Effect.succeed(undefined)));
  if (decodedOutput === undefined) {
    return yield* completionFailed('invalid_output');
  }

  decision = decodedOutput.decision;
  architect = recoverArchitectAdvice(decodedOutput);

  if (outcome.baseSha === null || outcome.headSha === null) {
    return yield* completionFailed('publication_uncertain');
  }

  if (outcome.publicationClaimedAt === undefined) {
    const target = yield* Effect.tryPromise({
      try: () =>
        publisher.loadReviewTarget({
          repositoryId: outcome.repositoryId,
          pullRequestNumber: outcome.pullRequestNumber,
          installationId: outcome.installationId,
        }),
      catch: () => undefined,
    }).pipe(
      Effect.flatMap((value) =>
        value === undefined
          ? Effect.succeed(undefined)
          : Schema.decodeUnknownEffect(ReviewPublicationTarget)(value).pipe(
              Effect.catch(() => Effect.succeed(undefined)),
            ),
      ),
      Effect.catch(() => Effect.succeed(undefined)),
    );

    if (target !== undefined && (target.state === 'closed' || target.headSha !== outcome.headSha)) {
      const supersededAt = yield* currentIso;
      const superseded = yield* Effect.tryPromise({
        try: () =>
          stateStore.markRunSuperseded({
            runId: input.runId,
            occurredAt: supersededAt,
          }),
        catch: () => undefined,
      }).pipe(Effect.catch(() => Effect.succeed(false)));
      if (!superseded) {
        if (yield* cancellationWon) return 'cancelled' as const;
        yield* recordPublicationTerminal(log, input.runId, {
          outcome: 'failed',
          reason: 'completion_failed',
        });
        return 'failed' as const;
      }
      yield* notifySuperseded(publisher, outcome);
      yield* reportTerminalStatus(status, stateStore, input.runId);
      yield* recordPublicationTerminal(log, input.runId, { outcome: 'superseded' });
      return 'ignored' as const;
    }

    if (target === undefined) {
      return yield* completionFailed('publication_uncertain');
    }
  }

  const payload: ReviewPublicationPayload = formatReviewPublicationPayload({
    runId: input.runId,
    headSha: outcome.headSha,
    markdown: decodedOutput.markdown,
    decision: decodedOutput.decision,
  });

  const marker = formatReviewPublicationMarker(input.runId);
  const lookupMarker = () =>
    Effect.tryPromise({
      try: () =>
        publisher.findReviewByMarker({
          repositoryId: outcome.repositoryId,
          pullRequestNumber: outcome.pullRequestNumber,
          installationId: outcome.installationId,
          marker,
          expected: { headSha: outcome.headSha!, event: payload.event },
        }),
      catch: () => undefined,
    }).pipe(
      Effect.map((review) => ({ ok: true as const, review })),
      Effect.catch(() => Effect.succeed({ ok: false as const })),
    );

  const markerLookup = yield* lookupMarker();
  if (!markerLookup.ok) {
    if (outcome.publicationClaimedAt !== undefined) return 'ignored' as const;
    return yield* completionFailed('marker_lookup_failed');
  }

  if (markerLookup.review !== undefined) {
    const completed = yield* completeRun();
    if (!completed) {
      return yield* completionFailed('completion_failed');
    }
    yield* recordPublicationTerminal(log, input.runId, { outcome: 'published' });
    return 'completed' as const;
  }

  if (outcome.publicationClaimedAt !== undefined) {
    // A successful marker lookup found no matching post. The prior Worker may
    // still be publishing. Never issue another POST for this run.
    const reconciledAt = yield* currentIso;
    const age = Date.parse(reconciledAt) - Date.parse(outcome.publicationClaimedAt);
    if (age >= REVIEW_ATTEMPT_BUDGET_MS) {
      const failed = yield* Effect.tryPromise(() =>
        stateStore.markSchedulingFailed({
          runId: input.runId,
          occurredAt: reconciledAt,
          failure: { phase: 'publication', reason: 'publication_uncertain' },
        }),
      );
      if (failed) {
        yield* reportTerminalStatus(status, stateStore, input.runId);
        yield* recordPublicationTerminal(log, input.runId, {
          outcome: 'failed',
          reason: 'publication_uncertain',
        });
        return 'failed' as const;
      }
    }
    return 'ignored' as const;
  }
  {
    occurredAt = yield* currentIso;
    const publicationClaimed = yield* Effect.tryPromise({
      try: () =>
        stateStore.claimRunPublication({
          runId: input.runId,
          occurredAt,
          publishing: true,
        }),
      catch: () => false,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    if (!publicationClaimed) {
      const latest = yield* Effect.tryPromise(() => stateStore.getRunOutcome(input.runId)).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      );
      return latest?.status === 'cancelled' ? ('cancelled' as const) : ('completed' as const);
    }
    ownsPublication = true;
  }

  const publication = yield* Effect.tryPromise({
    try: () =>
      publisher.createReview({
        repositoryId: outcome.repositoryId,
        pullRequestNumber: outcome.pullRequestNumber,
        installationId: outcome.installationId,
        payload,
      }),
    catch: () => undefined,
  }).pipe(
    Effect.flatMap((value) =>
      Schema.decodeUnknownEffect(ReviewPublicationCreateResult)(value).pipe(
        Effect.catch(() => Effect.succeed(undefined)),
      ),
    ),
    Effect.catch(() => Effect.succeed(false)),
  );
  if (typeof publication === 'object' && publication !== null && publication.kind === 'stale') {
    const supersededAt = yield* currentIso;
    const superseded = yield* Effect.tryPromise({
      try: () =>
        stateStore.markRunSuperseded({
          runId: input.runId,
          occurredAt: supersededAt,
        }),
      catch: () => undefined,
    }).pipe(Effect.catch(() => Effect.succeed(false)));
    if (!superseded) {
      if (yield* cancellationWon) return 'cancelled' as const;
      yield* recordPublicationTerminal(log, input.runId, {
        outcome: 'failed',
        reason: 'completion_failed',
      });
      return 'failed' as const;
    }
    yield* notifySuperseded(publisher, outcome);
    yield* reportTerminalStatus(status, stateStore, input.runId);
    yield* recordPublicationTerminal(log, input.runId, { outcome: 'superseded' });
    return 'ignored' as const;
  }
  if (publication === false || publication === undefined) {
    const recoveredLookup = yield* lookupMarker();
    if (recoveredLookup.ok && recoveredLookup.review !== undefined) {
      const completed = yield* completeRun();
      if (!completed) {
        return yield* completionFailed('completion_failed');
      }
      yield* recordPublicationTerminal(log, input.runId, { outcome: 'published' });
      return 'completed' as const;
    }
    return yield* completionFailed(
      recoveredLookup.ok ? 'publication_uncertain' : 'marker_lookup_failed',
    );
  }
  const completed = yield* completeRun();
  if (!completed) {
    return yield* completionFailed('completion_failed');
  }
  yield* recordPublicationTerminal(log, input.runId, { outcome: 'published' });
  return 'completed' as const;
});
