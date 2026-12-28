import type { OperationalLog } from '@compte-rendu/contracts';
import type { RunnerJobBinding } from './runner-job-client';
import type { GitHubDependencies, GitHubEnv } from '@compte-rendu/scm-github';
import type { GiteaEnv } from '@compte-rendu/scm-gitea';
import type { ReviewPublicationStateStore, D1DatabaseLike } from './review-state-store';
import type { RelayCatalogSnapshot } from '../../inference-worker/src/catalog';
import type { RelayControl } from './runner-llm-control';

export interface CoreEnv {
  readonly RUNNER: RunnerJobBinding;
  readonly RUNNER_AUTH_TOKEN: string;
}

export interface CoreWorkerEnv extends Partial<CoreEnv>, GitHubEnv, GiteaEnv {
  readonly REVIEW_DB: D1DatabaseLike;
  readonly INFERENCE_RELAY?: RelayControl & {
    catalog(input?: {
      readonly includeAliases?: boolean;
      readonly includeModels?: boolean;
      readonly models?: boolean;
    }): Promise<RelayCatalogSnapshot>;
    refreshCatalog(scheduledTime: number): Promise<void>;
  };
  readonly SCM_PLATFORM?: 'github' | 'gitea';
  readonly REVIEW_CONFIGURATION_TOKEN?: string;
  readonly RELAY_DEFAULT_MODEL_ROUTE?: string;
  readonly EVIDENCE_BUCKET?: R2BucketLike;
  readonly [key: string]: unknown;
}

export interface R2BucketLike {
  readonly get?: (
    key: string,
  ) => Promise<{ size: number; arrayBuffer(): Promise<ArrayBuffer> } | null>;
  readonly put: (
    key: string,
    value: ArrayBuffer | string,
    options?: { readonly onlyIf?: { readonly etagDoesNotMatch?: string } },
  ) => Promise<unknown>;
}

export interface CoreWorkerDependencies extends GitHubDependencies {
  readonly stateStore?: ReviewPublicationStateStore;
  readonly log?: OperationalLog;
}

export function scmPlatform(env: CoreWorkerEnv) {
  if (!('SCM_PLATFORM' in env)) return 'github';
  return env.SCM_PLATFORM ?? 'github';
}
