import { GitHubSha } from '@compte-rendu/contracts';
import { Schema } from 'effect';
import type { CoreWorkerEnv } from './core-worker';

const Repository = Schema.Struct({
  id: Schema.Int,
  full_name: Schema.String.check(Schema.isPattern(/^[^/]+\/[^/]+$/)),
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

export const createGiteaAdapter = (env: CoreWorkerEnv) => {
  const read = async (path: string) => {
    const token = env.GITEA_BOT_TOKEN?.trim();
    const base = env.GITEA_BASE_URL?.trim().replace(/\/+$/, '');
    if (!base || !token) throw new Error('Gitea configuration is missing');
    const response = await (env.GITEA ?? globalThis).fetch(base + '/api/v1/' + path, {
      headers: { authorization: 'token ' + token },
      redirect: 'error',
    });
    if (!response.ok) {
      if (response.body !== null) void response.body.cancel().catch(() => undefined);
      if (response.status === 404) return undefined;
      throw new Error('Gitea read failed');
    }
    return response.json();
  };

  return {
    async getPullRequest(repositoryId: number, number: number) {
      const repository = await read(`repositories/${repositoryId}`);
      if (repository === undefined) return undefined;
      const repo = Schema.decodeUnknownSync(Repository)(repository);
      if (repo.id !== repositoryId) throw new Error('Unexpected Gitea repository');
      const path = repo.full_name.split('/').map(encodeURIComponent).join('/');
      const data = await read(`repos/${path}/pulls/${number}`);
      if (data === undefined) return undefined;
      const pull = Schema.decodeUnknownSync(Pull)(data);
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
    },
  };
};
