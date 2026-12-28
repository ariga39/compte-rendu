import {
  canonicalDashboardOrigin,
  DEFAULT_REVIEW_NAME,
  GiteaRepositoryName,
  GitHubSha,
} from '@compte-rendu/contracts';
import { Schema } from 'effect';
import type { ReviewPublicationAdapter } from './github-adapter-contract';
import type { ReviewLifecycleStore } from './review-lifecycle-store';
import type { RunStatusReporter } from './scm-platform';
import type { CoreWorkerEnv } from './core-worker';

const Repository = Schema.Struct({
  id: Schema.Int,
  full_name: GiteaRepositoryName,
  html_url: Schema.NonEmptyString,
});
const Branch = Schema.Struct({
  repo_id: Schema.Int,
  sha: GitHubSha,
  ref: Schema.optional(Schema.NonEmptyString),
});
const Pull = Schema.Struct({
  number: Schema.Int,
  state: Schema.Literals(['open', 'closed']),
  merged: Schema.optional(Schema.Boolean),
  draft: Schema.Boolean,
  base: Branch,
  head: Branch,
});

const Bot = Schema.Struct({ id: Schema.Int, login: Schema.NonEmptyString });
const Review = Schema.Struct({
  id: Schema.Int,
  state: Schema.NonEmptyString,
  body: Schema.NullOr(Schema.String),
  commit_id: Schema.String,
  user: Schema.NullOr(Schema.Struct({ login: Schema.NonEmptyString })),
});
const events = {
  APPROVE: 'APPROVED',
  COMMENT: 'COMMENT',
  REQUEST_CHANGES: 'REQUEST_CHANGES',
} as const;
const repoPath = (name: string) => 'repos/' + name.split('/').map(encodeURIComponent).join('/');

export const createGiteaAdapter = (
  env: CoreWorkerEnv,
  store: Pick<ReviewLifecycleStore, 'isLatestRunAttempt'>,
) => {
  const request = async (path: string, body?: unknown) => {
    const token = env.GITEA_BOT_TOKEN?.trim();
    const base = env.GITEA_BASE_URL?.trim().replace(/\/+$/, '');
    if (!base || !token) throw new Error('Gitea configuration is missing');
    const response = await (env.GITEA ?? globalThis).fetch(base + '/api/v1/' + path, {
      headers: { authorization: 'token ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error',
    });
    if (!response.ok) {
      if (response.body !== null) void response.body.cancel().catch(() => undefined);
      if (response.status === 404 && body === undefined) return undefined;
      throw new Error('Gitea request failed');
    }
    return response;
  };

  const repositoryFor = async (repositoryId: number) => {
    const response = await request(`repositories/${repositoryId}`);
    if (!response) return undefined;
    const repo = Schema.decodeUnknownSync(Repository)(await response.json());
    if (repo.id !== repositoryId) throw new Error('Unexpected Gitea repository');
    return repo;
  };
  const loadReviewTarget = async (repositoryId: number, number: number) => {
    const repo = await repositoryFor(repositoryId);
    if (!repo) return undefined;
    const response = await request(`${repoPath(repo.full_name)}/pulls/${number}`);
    if (!response) return undefined;
    const pull = Schema.decodeUnknownSync(Pull)(await response.json());
    if (pull.number !== number) throw new Error('Unexpected Gitea pull request');
    return {
      repositoryFullName: repo.full_name,
      repositoryUrl: repo.html_url,
      repositoryVisibility: 'private' as const,
      state: pull.merged ? ('closed' as const) : pull.state,
      draft: pull.draft,
      baseRepositoryId: pull.base.repo_id,
      headRepositoryId: pull.head.repo_id,
      baseSha: pull.base.sha,
      headSha: pull.head.sha,
      baseRef: pull.base.ref,
      headRef: pull.head.ref,
    };
  };
  const publication: ReviewPublicationAdapter = {
    loadReviewTarget: ({ repositoryId, pullRequestNumber }) =>
      loadReviewTarget(repositoryId, pullRequestNumber),
    async findReviewByMarker({ repositoryId, pullRequestNumber, marker, expected }) {
      const repo = await repositoryFor(repositoryId);
      if (!repo) throw new Error('Gitea repository unavailable');
      const identity = await request('user');
      const bot = Schema.decodeUnknownSync(Bot)(await identity?.json());
      const path = `${repoPath(repo.full_name)}/pulls/${pullRequestNumber}/reviews`;
      let seen = 0;
      for (let page = 1; page <= 100; page++) {
        const response = await request(`${path}?limit=50&page=${page}`);
        if (!response) throw new Error('Gitea reviews unavailable');
        const reviews = Schema.decodeUnknownSync(Schema.Array(Review))(await response.json());
        const match = reviews.find(
          (review) =>
            review.user?.login === bot.login &&
            review.commit_id === expected.headSha &&
            review.state === events[expected.event] &&
            review.body?.includes(marker),
        );
        if (match) return match;
        if (reviews.length < 50) return undefined;
        seen += reviews.length;
        const link = response.headers.get('link');
        if (
          link
            ? !link.includes('rel="next"')
            : seen >= Number(response.headers.get('x-total-count'))
        )
          return undefined;
      }
      throw new Error('Gitea review pagination limit reached');
    },
    async createReview({ repositoryId, pullRequestNumber, payload }) {
      const target = await loadReviewTarget(repositoryId, pullRequestNumber);
      if (!target) throw new Error('Gitea target unavailable');
      if (target.state !== 'open' || target.headSha !== payload.commit_id)
        return { kind: 'stale', currentHeadSha: target.headSha };
      const event = events[payload.event];
      const response = await request(
        `${repoPath(target.repositoryFullName)}/pulls/${pullRequestNumber}/reviews`,
        { ...payload, event },
      );
      const review = Schema.decodeUnknownSync(Review)(await response?.json());
      if (review.state !== event || review.commit_id !== payload.commit_id)
        throw new Error('Unexpected Gitea review');
      return { kind: 'created', review };
    },
  };
  const origin = canonicalDashboardOrigin(env.DASHBOARD_ORIGIN);
  if (env.DASHBOARD_ORIGIN?.trim() && !origin)
    throw new Error('DASHBOARD_ORIGIN must be an HTTPS origin');
  const checkName = env.GITHUB_CHECK_NAME?.trim() || DEFAULT_REVIEW_NAME;
  const verdicts = {
    approve: { state: 'success', description: 'Review approved' },
    comment: { state: 'success', description: 'Advice submitted without approval' },
    request_changes: { state: 'failure', description: 'Changes requested' },
  };
  const report: RunStatusReporter['report'] = async (runId, outcome) => {
    if (!outcome.headSha) return false;
    const repo = await repositoryFor(outcome.repositoryId);
    if (!repo || !(await store.isLatestRunAttempt(runId, outcome))) return false;
    const response = await request(`${repoPath(repo.full_name)}/statuses/${outcome.headSha}`, {
      ...(outcome.status === 'completed' && outcome.decision
        ? verdicts[outcome.decision]
        : outcome.status === 'scheduled'
          ? { state: 'pending', description: 'Review in progress' }
          : { state: 'error', description: 'Review ' + outcome.status }),
      context: `${checkName}/pr-${outcome.pullRequestNumber}`,
      ...(origin ? { target_url: `${origin}/jobs/${encodeURIComponent(runId)}` } : {}),
    });
    await response?.body?.cancel();
    return true;
  };
  return { loadReviewTarget, publication, report };
};
