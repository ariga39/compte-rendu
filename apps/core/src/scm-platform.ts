import type { PublicTaskIdentity } from '@compte-rendu/contracts';
import type { PublicRunRow } from './dashboard-metadata-store';
import type { WebhookIngressEnv } from '../../ingress/src/index';
import type { ReviewPublicationAdapter } from './github-adapter-contract';
import type { CoreWorkerDependencies } from './core-worker';
import type { ReviewCheckSetupDefer, ReviewJob, ReviewOutcome } from './review-records';
import type { ReviewResetFailed } from './review-publication';
import { Effect } from 'effect';
import type { RefreshSummary } from './dashboard';
import type { AdmissionDependencies } from './review-admission';
import type { D1ReviewStateStore } from './review-state-store';

export type ScmPorts = Omit<AdmissionDependencies, 'publication' | 'status'> & {
  readonly stateStore: D1ReviewStateStore;
  readonly deferCheckSetup?: ReviewCheckSetupDefer;
};

export interface RunStatusReporter {
  setup?(runId: string, job: ReviewJob): Effect.Effect<void>;
  report(runId: string, outcome: ReviewOutcome): Promise<boolean>;
}

export interface CoreScmAdapter {
  readonly dashboardConfig?: { readOnly: true };
  readonly projectTaskIdentity: (row: PublicRunRow, now: string) => PublicTaskIdentity;
  readonly status: RunStatusReporter;
  readonly publication: ReviewPublicationAdapter;
  readonly handleWebhook: (
    request: Request,
    path: string,
    env: WebhookIngressEnv,
  ) => Effect.Effect<Response | null, unknown>;
  readonly prepareRunnerClaim: (claim: {
    runId: string;
    job: ReviewJob;
    replay?: true;
  }) => Effect.Effect<
    | { kind: 'stale' }
    | { kind: 'unavailable' }
    | { kind: 'invalidConfiguration' }
    | { kind: 'resetFailed'; error: ReviewResetFailed }
    | {
        kind: 'ready';
        repository:
          | { scm: 'gitea'; repositoryName: string }
          | {
              scm?: never;
              repositoryName: string;
              repositoryUrl: string;
              repositoryReadToken: string;
              repositoryReadTokenExpiresAt: number;
            };
      },
    unknown
  >;
  readonly renewRunnerReadToken?: CoreWorkerDependencies['getReadInstallationToken'];

  readonly refreshMetadata: () => Effect.Effect<RefreshSummary, unknown>;
}

type OutcomeStore = Pick<D1ReviewStateStore, 'getRunOutcome'>;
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
