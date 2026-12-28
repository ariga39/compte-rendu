import { canonicalDashboardOrigin, DEFAULT_REVIEW_NAME } from '@compte-rendu/contracts';
import { createGiteaClient } from './client';
import { handleGiteaWebhookEffect, type GiteaWebhookEnv } from './webhook';
import type {
  AdmissionPorts,
  CoreScmAdapter,
  RunStatusReporter,
  ReviewOutcome,
} from '@compte-rendu/scm';
import { Effect } from 'effect';

export interface GiteaEnv extends Partial<GiteaWebhookEnv> {
  GITEA_PUBLIC_URL?: string;
  GITEA_BASE_URL?: string;
  GITEA_BOT_TOKEN?: string;
  GITEA?: Pick<typeof globalThis, 'fetch'>;
  DASHBOARD_ORIGIN?: string;
}

interface Ports extends AdmissionPorts {
  stateStore: { isLatestRunAttempt(runId: string, outcome: ReviewOutcome): Promise<boolean> };
}

export function createGiteaCoreScm(env: GiteaEnv, ports: Ports, checkName = DEFAULT_REVIEW_NAME) {
  const base = env.GITEA_BASE_URL?.trim().replace(/\/+$/, '');
  const dashboardBase = env.GITEA_PUBLIC_URL?.trim().replace(/\/+$/, '') || base;
  const client = createGiteaClient(base, env.GITEA_BOT_TOKEN?.trim(), env.GITEA);
  const origin = canonicalDashboardOrigin(env.DASHBOARD_ORIGIN);
  if (env.DASHBOARD_ORIGIN?.trim() && !origin)
    throw new Error('DASHBOARD_ORIGIN must be an HTTPS origin');

  const verdicts = {
    approve: { state: 'success', description: 'Review approved' },
    comment: { state: 'success', description: 'Advice submitted without approval' },
    request_changes: { state: 'failure', description: 'Changes requested' },
  } as const;
  const report: RunStatusReporter['report'] = async (runId, outcome) => {
    if (!outcome.headSha) return false;
    const repo = await client.loadRepositoryById(outcome.repositoryId);
    if (!repo || !(await ports.stateStore.isLatestRunAttempt(runId, outcome))) return false;
    await client.createCommitStatus(repo.full_name, outcome.headSha, {
      ...(outcome.status === 'completed' && outcome.decision
        ? verdicts[outcome.decision]
        : outcome.status === 'scheduled'
          ? { state: 'pending', description: 'Review in progress' }
          : { state: 'error', description: 'Review ' + outcome.status }),
      context: `${checkName}/pr-${outcome.pullRequestNumber}`,
      ...(origin ? { target_url: `${origin}/jobs/${encodeURIComponent(runId)}` } : {}),
    });

    return true;
  };
  const adapter = { publication: client, status: { report } };
  const submit = Effect.fn('admitGiteaReview')(
    function* (intent: { deliveryId: string; repositoryId: number; pullRequestNumber: number }) {
      const { deliveryId, repositoryId, pullRequestNumber } = intent;
      const facts = yield* Effect.tryPromise(() =>
        client.loadPullRequest(repositoryId, pullRequestNumber),
      );
      if (
        !facts ||
        facts.state !== 'open' ||
        facts.draft ||
        facts.baseRepositoryId !== repositoryId ||
        facts.headRepositoryId !== repositoryId
      )
        return 'ignored' as const;
      const claim = yield* ports.claimAndSchedule(adapter, deliveryId, {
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
    ...adapter,
    dashboardReadOnly: true,
    projectTaskIdentity(row) {
      if (!row.repositoryFullName || !dashboardBase || !/^https?:\/\//i.test(dashboardBase))
        return { kind: 'anonymous' };
      return {
        kind: 'private',
        pullRequestUrl: `${dashboardBase}/${row.repositoryFullName}/pulls/${row.pullRequestNumber}`,
        repositoryFullName: row.repositoryFullName,
        pullRequestNumber: row.pullRequestNumber,
        baseRef: row.baseRef,
        headRef: row.headRef,
        baseSha: row.baseSha,
        headSha: row.headSha,
      };
    },
    handleWebhook: (request) => handleGiteaWebhookEffect(request, env, submit),
    prepareRunnerClaim: Effect.fn('Gitea.prepareRunnerClaim')(function* ({ job }) {
      const target = yield* Effect.tryPromise(() =>
        client.loadPullRequest(job.repositoryId, job.pullRequestNumber),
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
