import { Effect } from 'effect';
import type { RunnerJobInput, ReviewResetOperation } from '@compte-rendu/contracts';
import type { ReviewJob, ReviewOutcome, ReviewApproval, ReviewDisposition } from './review-records';
import type { ScmPublicationAdapter } from './publication';

export type RenewRunnerReadToken = (input: {
  installationId: number;
  repositoryId: number;
}) => Promise<{ readonly token: string; readonly expiresAt: string }>;
export interface AdmissionPorts {
  claimAndSchedule(
    adapter: Pick<CoreScmAdapter, 'publication' | 'status'>,
    deliveryId: string,
    job: ReviewJob,
    approval?: ReviewApproval,
  ): Effect.Effect<
    { disposition: ReviewDisposition; blockingCleanupStatus?: 'pending' | 'failed' },
    unknown
  >;
}

export interface OutcomeStore {
  getRunOutcome(runId: string): Promise<ReviewOutcome | undefined>;
}

export interface RefreshSummary {
  readonly dispatched: number;
  readonly failed: number;
  readonly skipped: 'unavailable' | 'cooldown' | '';
  readonly dueAtStart: number | null;
  readonly oldestDueAgeMs: number | null;
  readonly durationMs: number;
  readonly budgetExhausted: boolean;
}

export interface RunStatusReporter {
  setup?(runId: string, job: ReviewJob): Effect.Effect<void>;
  report(runId: string, outcome: ReviewOutcome): Promise<boolean>;
}

export interface CoreScmAdapter {
  readonly status: RunStatusReporter;
  readonly publication: ScmPublicationAdapter;
  readonly publicPullRequestUrl?: (name: string, number: number) => string;
  readonly handleWebhook: (request: Request) => Effect.Effect<Response, unknown>;
  readonly prepareRunnerClaim: (claim: {
    runId: string;
    job: ReviewJob;
    replay?: true;
  }) => Effect.Effect<
    | { kind: 'stale' }
    | { kind: 'unavailable' }
    | { kind: 'invalidConfiguration' }
    | { kind: 'resetFailed'; error: { operation?: ReviewResetOperation; status?: number } }
    | {
        kind: 'ready';
        repository: RunnerRepository;
      },
    unknown
  >;
  readonly renewRunnerReadToken?: RenewRunnerReadToken;

  readonly refreshMetadata: () => Effect.Effect<RefreshSummary, unknown>;
}

async function reportTerminal(status: RunStatusReporter, store: OutcomeStore, runId: string) {
  const outcome = await store.getRunOutcome(runId);
  if (outcome && outcome.status !== 'scheduled' && outcome.status !== 'cancelled')
    await status.report(runId, outcome);
}

export const reportTerminalStatus = (
  status: RunStatusReporter,
  store: OutcomeStore,
  runId: string,
) => Effect.tryPromise(() => reportTerminal(status, store, runId)).pipe(Effect.ignore);

export const reportExpiredClaims =
  (status: RunStatusReporter, store: OutcomeStore) => async (runIds: readonly string[]) => {
    await Promise.allSettled(runIds.map((runId) => reportTerminal(status, store, runId)));
  };
type RepositoryFields<T extends RunnerJobInput> = T extends RunnerJobInput
  ? Pick<
      T,
      | 'scm'
      | 'repositoryName'
      | 'repositoryUrl'
      | 'repositoryReadToken'
      | 'repositoryReadTokenExpiresAt'
    >
  : never;
type RunnerRepository = RepositoryFields<RunnerJobInput>;
