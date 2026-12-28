import { type RunnerJobInput, RepositoryName, CommitSha } from '@compte-rendu/contracts';
import { Schema } from 'effect';
import type { ScmPublicationAdapter } from '@compte-rendu/scm';

const Repository = Schema.Struct({
  id: Schema.Int,
  full_name: RepositoryName,
  html_url: Schema.NonEmptyString,
});
const User = Schema.Struct({ login: Schema.NonEmptyString });
const BotUser = Schema.Struct({ id: Schema.Int, ...User.fields });
const Branch = Schema.Struct({ sha: CommitSha, ref: Schema.optional(Schema.NonEmptyString) });
const Pull = Schema.Struct({
  number: Schema.Int,
  state: Schema.Literals(['open', 'closed']),
  merged: Schema.optional(Schema.Boolean),
  base: Branch,
  head: Branch,
});
const TargetBranch = Schema.Struct({ ...Branch.fields, repo_id: Schema.Int });
const Target = Schema.Struct({
  ...Pull.fields,
  draft: Schema.Boolean,
  base: TargetBranch,
  head: TargetBranch,
});
const Snapshot = Schema.Struct({
  ...Pull.fields,
  title: Schema.String,
  body: Schema.String,
  user: User,
});
const Commit = Schema.Struct({ sha: CommitSha, commit: Schema.Struct({ message: Schema.String }) });
const Comment = Schema.Struct({
  id: Schema.Int,
  body: Schema.String,
  user: User,
  created_at: Schema.optional(Schema.String),
});
const Review = Schema.Struct({
  ...Comment.fields,
  state: Schema.NonEmptyString,
  commit_id: Schema.optional(Schema.String),
  body: Schema.NullOr(Schema.String),
  user: Schema.NullOr(User),
});
const InlineComment = Schema.StructWithRest(
  Schema.Struct({ ...Comment.fields, path: Schema.String }),
  [Schema.Record(Schema.String, Schema.Unknown)],
);

const events = {
  APPROVE: 'APPROVED',
  COMMENT: 'COMMENT',
  REQUEST_CHANGES: 'REQUEST_CHANGES',
} as const;
const repoPath = (name: string) => 'repos/' + name.split('/').map(encodeURIComponent).join('/');

export function createGiteaClient(
  base: string | undefined,
  token: string | undefined,
  transport: Pick<typeof globalThis, 'fetch'> = globalThis,
  signal?: AbortSignal,
) {
  const request = async (path: string, body?: unknown) => {
    if (!base || !token) throw new Error('Gitea configuration is missing');
    const response = await transport.fetch(base + '/api/v1/' + path, {
      headers: { authorization: 'token ' + token, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { method: 'POST', body: JSON.stringify(body) }),
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      if (response.body !== null) void response.body.cancel().catch(() => undefined);
      if (response.status === 404 && body === undefined) return undefined;
      throw new Error('Gitea request failed');
    }
    return response;
  };

  const loadRepositoryById = async (repositoryId: number) => {
    const response = await request(`repositories/${repositoryId}`);
    if (!response) return undefined;
    const repo = Schema.decodeUnknownSync(Repository)(await response.json());
    if (repo.id !== repositoryId) throw new Error('Unexpected Gitea repository');
    return repo;
  };
  const loadPullRequest = async (repositoryId: number, number: number) => {
    const repo = await loadRepositoryById(repositoryId);
    if (!repo) return undefined;
    const response = await request(`${repoPath(repo.full_name)}/pulls/${number}`);
    if (!response) return undefined;
    const pull = Schema.decodeUnknownSync(Target)(await response.json());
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
  async function read(path: string) {
    const response = await request(path);
    if (!response) throw new Error('Gitea resource unavailable');
    return response;
  }
  async function* paginate<A>(path: string, item: Schema.Codec<A>) {
    const decode = Schema.decodeUnknownSync(Schema.Array(item));
    let seen = 0;
    for (let page = 1; page <= 100; page++) {
      const response = await read(path + '?limit=50&page=' + page);
      const rows = decode(await response.json());
      if (!rows.length) return;
      yield* rows;
      seen += rows.length;
      const link = response.headers.get('link');
      const count = response.headers.get('x-total-count');
      if (link !== null) {
        if (!link.includes('rel="next"')) return;
      } else if (count !== null && /^\d+$/.test(count) && Number.isSafeInteger(Number(count))) {
        if (seen >= Number(count)) return;
      } else if (rows.length < 50) return;
    }
    throw new Error('Gitea pagination limit reached');
  }
  async function loadPullRequestSnapshot(input: RunnerJobInput) {
    const repo = repoPath(input.repositoryName);
    const path = repo + '/pulls/' + input.pullRequestNumber;
    async function current() {
      const pr = Schema.decodeUnknownSync(Snapshot)(await (await read(path)).json());
      if (
        pr.state !== 'open' ||
        pr.merged ||
        pr.number !== input.pullRequestNumber ||
        pr.base.sha !== input.baseSha ||
        pr.head.sha !== input.headSha
      )
        throw new Error('Gitea revision changed');
      return pr;
    }
    const pullRequest = await current();
    const commits = [];
    for await (const commit of paginate(path + '/commits', Commit)) commits.push(commit);
    const comments = [];
    for await (const comment of paginate(
      repo + '/issues/' + input.pullRequestNumber + '/comments',
      Comment,
    ))
      comments.push(comment);
    const reviews = [];
    for await (const review of paginate(path + '/reviews', Review)) {
      if (review.state === 'PENDING') continue;
      const response = await read(path + '/reviews/' + review.id + '/comments');
      reviews.push({
        ...review,
        comments: Schema.decodeUnknownSync(Schema.Array(InlineComment))(await response.json()),
      });
    }
    await current();
    return { pullRequest, commits, comments, reviews };
  }
  const publication: ScmPublicationAdapter = {
    loadReviewTarget: ({ repositoryId, pullRequestNumber }) =>
      loadPullRequest(repositoryId, pullRequestNumber),
    async findReviewByMarker({ repositoryId, pullRequestNumber, marker, expected }) {
      const repo = await loadRepositoryById(repositoryId);
      if (!repo) throw new Error('Gitea repository unavailable');
      let bot: typeof BotUser.Type | undefined;
      const path = `${repoPath(repo.full_name)}/pulls/${pullRequestNumber}/reviews`;
      for await (const review of paginate(path, Review)) {
        if (
          !review.user ||
          review.commit_id !== expected.headSha ||
          review.state !== events[expected.event] ||
          !review.body?.includes(marker)
        )
          continue;
        bot ??= Schema.decodeUnknownSync(BotUser)(await (await read('user')).json());
        if (review.user.login === bot.login) return review;
      }
    },
    async createReview({ repositoryId, pullRequestNumber, payload }) {
      const target = await loadPullRequest(repositoryId, pullRequestNumber);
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
  async function createCommitStatus(
    name: string,
    sha: string,
    body: {
      state: 'pending' | 'success' | 'failure' | 'error';
      description: string;
      context: string;
      target_url?: string;
    },
  ) {
    const response = await request(`${repoPath(name)}/statuses/${sha}`, body);
    await response?.body?.cancel();
  }
  return {
    loadRepositoryById,
    loadPullRequest,
    loadPullRequestSnapshot,
    ...publication,
    createCommitStatus,
  };
}
