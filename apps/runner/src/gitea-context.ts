import { GitHubSha, type RunnerJobInput } from '@compte-rendu/contracts';
import { Schema } from 'effect';
import { mkdir, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

export interface GiteaReadConfig {
  readonly baseUrl: string;
  readonly username: string;
  readonly token: string;
}

export function giteaReadConfig(): GiteaReadConfig | undefined {
  const {
    GITEA_BASE_URL: base,
    GITEA_READ_USERNAME: username,
    GITEA_READ_TOKEN: token,
  } = process.env;
  if (base === undefined && username === undefined && token === undefined) return;
  if (!base || !username || !token || /[:\s]/.test(username) || /\s/.test(token))
    throw new Error('Invalid Gitea read configuration');
  const url = URL.parse(base);
  if (!url || !/^https?:\/\/[^/]/.test(base) || url.username || url.password || /[?#]/.test(base))
    throw new Error('Invalid GITEA_BASE_URL');
  if (url.protocol === 'http:' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname))
    throw new Error('GITEA_BASE_URL requires HTTPS outside loopback');
  return { baseUrl: url.href.replace(/\/+$/, ''), username, token };
}

const User = Schema.Struct({ login: Schema.NonEmptyString });
const Branch = Schema.Struct({ sha: GitHubSha, ref: Schema.optional(Schema.String) });
const Pull = Schema.Struct({
  number: Schema.Int,
  title: Schema.String,
  body: Schema.String,
  user: User,
  state: Schema.Literal('open'),
  merged: Schema.optional(Schema.Literal(false)),
  base: Branch,
  head: Branch,
});
const Commit = Schema.Struct({ sha: GitHubSha, commit: Schema.Struct({ message: Schema.String }) });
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
});
const Inline = Schema.StructWithRest(Schema.Struct({ ...Comment.fields, path: Schema.String }), [
  Schema.Record(Schema.String, Schema.Unknown),
]);

export async function snapshotGitea(
  config: GiteaReadConfig,
  input: RunnerJobInput,
  root: string,
  signal: AbortSignal,
) {
  const api = config.baseUrl + '/api/v1/repos/' + input.repositoryName + '/';
  const pull = 'pulls/' + input.pullRequestNumber;
  async function read(path: string) {
    const response = await fetch(api + path, {
      headers: { authorization: 'token ' + config.token },
      redirect: 'error',
      signal,
    });
    if (!response.ok) {
      await response.body?.cancel();
      throw new Error('Gitea context unavailable');
    }
    return { data: await response.json(), headers: response.headers };
  }
  async function current() {
    const pr = Schema.decodeUnknownSync(Pull)((await read(pull)).data);
    if (
      pr.number !== input.pullRequestNumber ||
      pr.base.sha !== input.baseSha ||
      pr.head.sha !== input.headSha
    )
      throw new Error('Gitea revision changed');
    return pr;
  }
  async function pages<A>(path: string, item: Schema.Codec<A>) {
    const decode = Schema.decodeUnknownSync(Schema.Array(item));
    const values: A[] = [];
    for (let page = 1; page <= 100; page++) {
      const { data, headers } = await read(path + '?limit=50&page=' + page);
      const rows = decode(data);
      if (rows.length === 0) return values;
      values.push(...rows);
      const link = headers.get('link');
      const totalCount = headers.get('x-total-count');
      if (link !== null) {
        if (!link.includes('rel="next"')) return values;
      } else if (totalCount !== null) {
        if (values.length >= Number(totalCount)) return values;
      } else if (rows.length < 50) return values;
    }
    throw new Error('Gitea context exceeded 100 pages');
  }
  const pullRequest = await current();
  const commits = await pages(pull + '/commits', Commit);
  const comments = await pages('issues/' + input.pullRequestNumber + '/comments', Comment);
  const reviews = [];
  for (const review of await pages(pull + '/reviews', Review)) {
    if (review.state === 'PENDING') continue;
    const { data } = await read(pull + '/reviews/' + review.id + '/comments');
    reviews.push({ ...review, comments: Schema.decodeUnknownSync(Schema.Array(Inline))(data) });
  }
  await current();
  const contextRoot = join(root, 'context');
  await mkdir(contextRoot);
  const snapshot = JSON.stringify({ pullRequest, commits, comments, reviews }, null, 2);
  if (snapshot.includes(config.token)) throw new Error('Credential in Gitea context');
  await writeFile(join(contextRoot, 'pull-request.json'), snapshot, { mode: 0o444 });
  return contextRoot;
}
