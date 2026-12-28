import type { WebhookIngressEnv } from '../../ingress/src/index';
import type { GitHubAdapter } from './github-adapter-contract';
import type { CoreWorkerDependencies } from './core-worker';
import type { ReviewJob } from './review-records';
import type { ReviewResetFailed } from './review-publication';
import type { Effect } from 'effect';
import type { RefreshSummary } from './dashboard';
import type { AdmissionDependencies } from './review-admission';
import type { D1ReviewStateStore } from './review-state-store';

export type ScmPorts = Omit<AdmissionDependencies, 'github'> & {
  readonly stateStore: D1ReviewStateStore;
};

export interface CoreScmAdapter {
  readonly publication: GitHubAdapter;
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
