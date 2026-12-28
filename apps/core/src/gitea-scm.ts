import { handleGiteaWebhookEffect } from '../../ingress/src/index';
import { createGiteaAdapter } from './gitea';
import { claimAndSchedule } from './review-admission';
import { Effect } from 'effect';
import type { CoreWorkerEnv } from './core-worker';
import type { CoreScmAdapter, ScmPorts } from './scm-platform';

export function createGiteaScm(env: CoreWorkerEnv, ports: ScmPorts) {
  const gitea = createGiteaAdapter(env, ports.stateStore);
  const dependencies = {
    ...ports,
    publication: gitea.publication,
    status: { report: gitea.report },
  };
  const submit = Effect.fn('admitGiteaReview')(
    function* (intent: { deliveryId: string; repositoryId: number; pullRequestNumber: number }) {
      const { deliveryId, repositoryId, pullRequestNumber } = intent;
      const facts = yield* Effect.tryPromise(() =>
        gitea.loadReviewTarget(repositoryId, pullRequestNumber),
      );
      if (
        !facts ||
        facts.state !== 'open' ||
        facts.draft ||
        facts.baseRepositoryId !== repositoryId ||
        facts.headRepositoryId !== repositoryId
      )
        return 'ignored' as const;
      const claim = yield* claimAndSchedule(dependencies, deliveryId, {
        // D1 keys require an installation scope even on a single Gitea instance.
        installationId: 1,
        repositoryId,
        pullRequestNumber,
        trigger: 'automatic',
        repositoryFullName: facts.repositoryFullName,
        repositoryVisibility: facts.repositoryVisibility,
        baseSha: facts.baseSha,
        headSha: facts.headSha,
        baseRef: facts.baseRef,
        headRef: facts.headRef,
      });
      return claim.disposition === 'failed' ? ('failed' as const) : ('accepted' as const);
    },
    Effect.catch(() => Effect.succeed('failed' as const)),
  );

  return {
    publication: gitea.publication,
    status: dependencies.status,
    dashboardConfig: { readOnly: true },
    projectTaskIdentity(row) {
      const base = (env.GITEA_PUBLIC_URL?.trim() || env.GITEA_BASE_URL?.trim())?.replace(
        /\/+$/,
        '',
      );
      if (!row.repositoryFullName || !base || !/^https?:\/\//i.test(base))
        return { kind: 'anonymous' };
      return {
        kind: 'private',
        repositoryFullName: row.repositoryFullName,
        pullRequestNumber: row.pullRequestNumber,
        pullRequestUrl: `${base}/${row.repositoryFullName}/pulls/${row.pullRequestNumber}`,
        baseRef: row.baseRef,
        headRef: row.headRef,
        baseSha: row.baseSha,
        headSha: row.headSha,
      };
    },
    handleWebhook: (request, path, ingress) => {
      if (path === '/webhooks/gitea') return handleGiteaWebhookEffect(request, ingress, submit);
      if (path === '/' || path === '/webhooks/github' || path.startsWith('/api/'))
        return Effect.succeed(new Response(null, { status: 404 }));
      return Effect.succeed(null);
    },
    prepareRunnerClaim: Effect.fn('Gitea.prepareRunnerClaim')(function* ({ job }) {
      const target = yield* Effect.tryPromise(() =>
        gitea.loadReviewTarget(job.repositoryId, job.pullRequestNumber),
      ).pipe(Effect.catch(() => Effect.succeed(undefined)));
      if (!target) return { kind: 'unavailable' as const };
      if (target.state !== 'open' || target.headSha !== job.headSha)
        return { kind: 'stale' as const };
      return {
        kind: 'ready' as const,
        repository: { scm: 'gitea' as const, repositoryName: target.repositoryFullName },
      };
    }),
    refreshMetadata: () =>
      Effect.succeed({
        dispatched: 0,
        failed: 0,
        skipped: 'unavailable' as const,
        dueAtStart: null,
        oldestDueAgeMs: null,
        durationMs: 0,
        budgetExhausted: false,
      }),
  } satisfies CoreScmAdapter;
}
