import { createAdmissionPorts } from './review-admission';
import { claimHeadStatus, resetPreviousReviewVerdicts } from './review-publication';
import { createCloudflareOperationalLog, DEFAULT_REVIEW_NAME } from '@compte-rendu/contracts';
import { createGitHubCoreScm } from '@compte-rendu/scm-github';
import { createGiteaCoreScm } from '@compte-rendu/scm-gitea';
import type { ReviewCheckSetupDefer } from '@compte-rendu/scm';
import { createD1ReviewStateStore } from './review-state-store';
import { createRunnerJobClient } from './runner-job-client';
import { scmPlatform, type CoreWorkerDependencies, type CoreWorkerEnv } from './core-worker';

/**
 * Builds the Core ports that are shared by the Worker API and the typed
 * application edge. Construction only binds configuration; no GitHub or D1
 * work starts until a port is actually called.
 */
export const createCoreInfrastructure = (
  env: CoreWorkerEnv,
  dependencies: CoreWorkerDependencies = {},
  deferCheckSetup?: ReviewCheckSetupDefer,
) => {
  const stateStore =
    dependencies.stateStore ??
    createD1ReviewStateStore(
      // Ingress can reject a delivery before any D1 binding is needed.
      {
        prepare: (query) => env.REVIEW_DB.prepare(query),
        batch: (statements) => env.REVIEW_DB.batch(statements),
      },
      env.INFERENCE_RELAY ? env.RELAY_DEFAULT_MODEL_ROUTE : undefined,
    );
  const log = dependencies.log ?? createCloudflareOperationalLog();
  const runner =
    env.RUNNER === undefined || env.RUNNER_AUTH_TOKEN === undefined
      ? undefined
      : createRunnerJobClient({ binding: env.RUNNER, authToken: env.RUNNER_AUTH_TOKEN });

  const host = {
    stateStore,
    log,
    ...(runner === undefined ? {} : { cancelRunnerJob: runner.cancelJob }),
    ...(deferCheckSetup === undefined ? {} : { deferCheckSetup }),
  };
  const ports = { ...host, ...createAdmissionPorts(host) };
  const reviewName = env.GITHUB_CHECK_NAME?.trim() || DEFAULT_REVIEW_NAME;
  const scm =
    scmPlatform(env) === 'gitea'
      ? createGiteaCoreScm(env, ports, reviewName)
      : createGitHubCoreScm(
          env,
          {
            ...ports,
            claimHeadStatus,
            resetPreviousReviewVerdicts: (adapter, runId, job) =>
              resetPreviousReviewVerdicts(adapter, stateStore, runId, job),
          },
          dependencies,
        );

  return { scm, stateStore, log, runner, reviewName } as const;
};
