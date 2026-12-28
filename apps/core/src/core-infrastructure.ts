import { createCloudflareOperationalLog } from '@compte-rendu/contracts';
import { createGitHubScm } from './github-scm';
import { createGiteaScm } from './gitea-scm';
import type { ReviewCheckSetupDefer } from './review-records';
import { createD1ReviewStateStore } from './review-state-store';
import { createRunnerJobClient } from './runner-job-client';
import type { CoreWorkerDependencies, CoreWorkerEnv } from './core-worker';

export function scmPlatform(env: CoreWorkerEnv) {
  if (!('SCM_PLATFORM' in env)) return 'github';
  const platform = env.SCM_PLATFORM ?? 'github';
  if (platform !== 'github' && platform !== 'gitea') throw new Error('Invalid SCM_PLATFORM');
  return platform;
}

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

  const ports = {
    stateStore,
    log,
    ...(runner === undefined ? {} : { cancelRunnerJob: runner.cancelJob }),
    ...(deferCheckSetup === undefined ? {} : { deferCheckSetup }),
  };
  const scm =
    scmPlatform(env) === 'gitea'
      ? createGiteaScm(env, ports)
      : createGitHubScm(env, ports, dependencies);

  return { scm, stateStore, log, runner } as const;
};
