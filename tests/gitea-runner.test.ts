import { execFileSync } from 'node:child_process';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdir, mkdtemp, rm, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, onTestFinished, vi } from 'vitest';
import { runProcess } from '../apps/runner/src/runner';
import { createRunner, waitForTerminal } from './support/runner-harness';

afterEach(() => {
  vi.unstubAllEnvs();
});

const token = 'test-read-only';
async function forge(micro = false) {
  const root = await mkdtemp(join(tmpdir(), 'gitea-runner-'));
  const repo = join(root, 'team/project.git');
  await mkdir(repo, { recursive: true });
  const git = (...args: string[]) =>
    execFileSync(
      'git',
      ['-C', repo, '-c', 'user.name=test', '-c', 'user.email=test@example.org', ...args],
      { encoding: 'utf8' },
    ).trim();
  git('init', '-q', '-b', 'main');
  const commit = (message: string) => {
    git('commit', '-q', '--allow-empty', '-m', message);
    return git('rev-parse', 'HEAD');
  };
  const baseSha = commit('base'),
    headSha = commit('head');
  git('branch', 'base', baseSha);
  const state = { api: 'ok', access: 'ok', redirected: false, packs: 0 };
  const server = createServer(async (req, res) => {
    const url = new URL(req.url!, 'http://local');
    const prefix = '/forge/api/v1/repos/team/project/';
    if (url.pathname.startsWith(prefix)) {
      if (req.headers.authorization !== 'token ' + token) return res.writeHead(401).end();
      const path = url.pathname.slice(prefix.length);
      if (path === 'pulls/4')
        return res.end(
          JSON.stringify({
            number: 4,
            title: 'Proposal',
            body: 'Details',
            user: { login: 'owner' },
            state: 'open',
            base: { sha: state.api === 'base drift' ? 'd'.repeat(40) : baseSha },
            head: { sha: state.api === 'drift' ? 'c'.repeat(40) : headSha },
          }),
        );
      if (state.api === 'redirect')
        return res.writeHead(302, { Location: '/redirect/comments' }).end();
      if (state.api === 'malformed page') return res.end('[{}]');
      if (state.api === 'error') return res.writeHead(503).end();
      if (path === 'pulls/4/reviews/51/comments') {
        if (url.search) return res.writeHead(400).end();
        return res.end(
          JSON.stringify(
            Array.from({ length: 50 }, (_, i) => ({
              id: i + 1,
              user: { login: 'reader' },
              body: 'inline ' + (i + 1),
              path: 'src/index.ts',
            })),
          ),
        );
      }
      const page = Number(url.searchParams.get('page'));
      if (!['pulls/4/commits', 'issues/4/comments', 'pulls/4/reviews'].includes(path))
        return res.end('[]');
      const reviews = path === 'pulls/4/reviews';
      if (reviews) {
        if (page > 2) return res.writeHead(400).end();
        res.setHeader('X-Total-Count', '60');
      } else if (page === 1) res.setHeader('Link', '<next>; rel="next"');
      if (path === 'issues/4/comments' && page === 2)
        state.api = state.api === 'change' ? 'drift' : state.api;
      return res.end(
        JSON.stringify(
          Array.from({ length: reviews || page === 1 ? 30 : 1 }, (_, i) => ({
            id: (page - 1) * 30 + i + 1,
            sha: headSha,
            commit: { message: 'commit ' + page },
            user: { login: 'reader' },
            body: path + ' ' + page,
            ...(reviews && i === 0 ? { body: null, user: null } : {}),
            state: 'COMMENT',
          })),
        ),
      );
    }
    if (url.pathname.startsWith('/redirect')) state.redirected = true;
    if (!url.pathname.startsWith('/forge/team/project.git/')) return res.writeHead(404).end();
    if (state.access === 'redirect')
      return res.writeHead(302, { Location: '/redirect/info/refs' }).end();
    if (
      state.access === 'revoked' ||
      req.headers.authorization !== 'Basic ' + Buffer.from('reader:' + token).toString('base64')
    )
      return res.writeHead(401, { 'www-authenticate': 'Basic realm="git"' }).end();
    const body = [];
    for await (const chunk of req) body.push(chunk);
    if (req.method === 'POST') state.packs++;
    const data = execFileSync('git', ['http-backend'], {
      input: Buffer.concat(body),
      env: {
        ...process.env,
        GIT_PROJECT_ROOT: root,
        GIT_HTTP_EXPORT_ALL: '1',
        PATH_INFO: url.pathname.slice(6),
        QUERY_STRING: url.search.slice(1),
        REQUEST_METHOD: req.method,
        CONTENT_TYPE: req.headers['content-type'],
      },
    });
    const split = data.indexOf('\r\n\r\n');
    res
      .writeHead(200, {
        'content-type': data.toString('ascii', 0, split).match(/Content-Type: (.+)/i)![1],
      })
      .end(data.subarray(split + 4));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  onTestFinished(async () => {
    server.close();
    await rm(root, { recursive: true, force: true });
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('Missing address');
  vi.stubEnv('GITEA_BASE_URL', 'http://127.0.0.1:' + address.port + '/forge/');
  vi.stubEnv('GITEA_READ_USERNAME', 'reader');
  vi.stubEnv('GITEA_READ_TOKEN', token);
  const observed = {
    args: [] as readonly string[],
    env: {} as NodeJS.ProcessEnv,
    config: '',
    commands: [] as string[],
  };
  if (micro) {
    vi.stubEnv('RUNNER_SANDBOX_RUNTIME', 'microsandbox');
    vi.stubEnv('MSB_HOME', root);
    vi.stubEnv('MICROSANDBOX_IMAGE', 'fixture');
    await mkdir(join(root, 'db'));
    await writeFile(join(root, 'db', 'msb.db'), '');
  }
  const snapshots: string[] = [];
  const launches: string[] = [];
  const runner = createRunner({
    authToken: 'test-runner',
    evidenceRoot: join(root, 'evidence'),
    process: async (command, args, options) => {
      if (command === 'git') return runProcess(command, args, options);
      if (micro) {
        if (args[0] === 'create') {
          observed.args = args;
          observed.env = options?.env ?? {};
          const config = args.find((arg) => arg.startsWith('XDG_CONFIG_HOME='))!.split('=')[1]!;
          observed.config = await readFile(join(config, 'opencode', 'opencode.json'), 'utf8');
        }
        if (args[0] === 'exec')
          observed.commands.push(args.slice(args.indexOf('--') + 1).join(' '));
        if (args[0] === 'inspect')
          return {
            exitCode: 1,
            stderr: 'error: sandbox not found: ' + args.at(-1),
            stdout: '',
            timedOut: false,
            truncated: false,
          };
        return {
          exitCode: args.includes('run') ? 1 : 0,
          stdout: args[0] === 'ls' ? '[]' : '',
          timedOut: false,
          truncated: false,
        };
      }
      if (args[0] === 'create') {
        observed.args = args;
        const checkout = args.at(-3)!.replace(/:ro$/, '');
        const context = args.at(-1)!.replace(/:ro$/, '');
        launches.push(
          execFileSync('git', ['-C', checkout, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).trim(),
        );
        snapshots.push(await readFile(join(context, 'pull-request.json'), 'utf8'));
      }
      return {
        exitCode: args[0] === 'create' ? 1 : 0,
        stdout: '',
        timedOut: false,
        truncated: false,
      };
    },
  });
  const review = async () => {
    const id = crypto.randomUUID();
    runner.enqueue({
      id,
      runId: id,
      attempt: 1,
      scm: 'gitea',
      repositoryName: 'team/project',
      pullRequestNumber: 4,
      baseSha,
      headSha,
    });
    return waitForTerminal(runner, id);
  };
  return { observed, snapshots, state, review, launches, headSha };
}

it('checks private Git access even on a warm cache and refuses redirects', async () => {
  const { state, review, launches, headSha } = await forge();
  await review();
  await review();
  expect(launches).toEqual([headSha, headSha]);
  expect(state.packs).toBe(1);
  for (const access of ['revoked', 'redirect']) {
    state.access = access;
    expect(await review()).toMatchObject({ status: 'failed', failure: { reason: 'checkout' } });
  }
  expect(state.redirected).toBe(false);
  expect(launches).toHaveLength(2);
});

it('follows Link and X-Total-Count on capped pages and reads inline comments unpaginated', async () => {
  const { snapshots, review, observed } = await forge();
  await review();
  expect(observed.args.at(-1)).toMatch(/\/context:ro$/);
  expect(snapshots).toHaveLength(1);
  const snapshot = JSON.parse(snapshots[0]!);
  expect(snapshot.pullRequest.title).toBe('Proposal');
  expect(snapshot.commits[30].commit.message).toBe('commit 2');
  expect(snapshot.comments[30].body).toBe('issues/4/comments 2');
  expect(snapshot.reviews).toHaveLength(60);
  expect(snapshot.reviews[0]).toMatchObject({ body: null, user: null });
  expect(snapshot.reviews[50].comments).toHaveLength(50);
  expect(snapshot.reviews[50].comments[49].body).toBe('inline 50');
  expect(snapshots[0]).not.toContain(token);
});

it.each(['base drift', 'drift', 'change', 'error', 'redirect', 'malformed page'])(
  'blocks Sandbox launch on Gitea %s',
  async (api) => {
    const { state, review, launches } = await forge();
    state.api = api;
    expect(await review()).toMatchObject({ status: 'failed', failure: { reason: 'checkout' } });
    expect(launches).toEqual([]);
    expect(state.redirected).toBe(false);
  },
);

it('gives the Gitea agent only local context, Git and inference access', async () => {
  const { observed, review } = await forge(true);
  await review();
  const { args, commands, config, env } = observed;
  expect(args[args.indexOf('--net-rule') + 1]).toBe('allow@inference.example:tcp:443');
  expect(args).toContain('deny');
  expect(args.join(' ')).not.toContain('GH_TOKEN');
  expect(env).not.toHaveProperty('GH_TOKEN');
  expect(env.OPENCODE_API_KEY).toBeTruthy();
  expect(JSON.stringify(env)).not.toContain(token);
  const context = args.find((arg) => arg.includes('/context:'))?.split(':')[0];
  expect(context).toBeTruthy();
  expect(args).toContain(context + ':' + context + ':ro,uid=1000,gid=1000');
  expect(commands.some((cmd) => cmd.startsWith('gh '))).toBe(false);
  const prompt = commands.find((cmd) => cmd.startsWith('opencode run'));
  expect(prompt).toContain(context + '/pull-request.json');
  expect(prompt).toContain('git diff');
  expect(prompt).not.toContain('gh api');
  expect(config).toContain('git diff *');
  expect(config).not.toContain('gh pr view');
  expect(config).not.toContain(token);
});

it('uses the ordered private inference LAN policy on the Gitea microsandbox path', async () => {
  const caRoot = await mkdtemp(join(tmpdir(), 'gitea-runner-ca-'));
  onTestFinished(() => rm(caRoot, { recursive: true, force: true }));
  const caFile = join(caRoot, 'inference-ca.pem');
  await writeFile(caFile, 'fixture-ca');
  vi.stubEnv('MICROSANDBOX_INFERENCE_PRIVATE_IPV4', '10.20.30.40');
  vi.stubEnv('MICROSANDBOX_INFERENCE_CA_FILE', caFile);
  const { observed, review } = await forge(true);
  await review();
  const { args, env } = observed;
  const rules = args.flatMap((value, index) => (value === '--net-rule' ? [args[index + 1]!] : []));
  expect(args[args.indexOf('--deployment-profile') + 1]).toBe('single-tenant');
  expect(args[args.indexOf('--security') + 1]).toBe('restricted');
  expect(args.includes('--no-dns-rebind-protection')).toBe(false);
  expect(args[args.indexOf('--max-tcp-connections') + 1]).toBe('1024');
  expect(args[args.indexOf('--max-udp-connections') + 1]).toBe('1024');
  expect(args[args.indexOf('--max-duration') + 1]).toBe('2h');
  expect(args[args.indexOf('--net-default') + 1]).toBe('deny');
  expect(rules).toEqual([
    'allow@inference.example:tcp:443',
    'deny@10.20.30.40:tcp:1-65535',
    'allow@10.20.30.40:tcp',
  ]);
  expect(args).toContain('--tls-intercept');
  expect(args[args.indexOf('--tls-upstream-ca-cert-for') + 1]).toBe(`inference.example=${caFile}`);
  expect(args.join(' ')).not.toContain('allow@dns');
  expect(args.filter((value) => value === '--secret')).toHaveLength(1);
  expect(args.join(' ')).not.toContain('GH_TOKEN');
  expect(env.OPENCODE_API_KEY).toBeTruthy();
  expect(env).not.toHaveProperty('GITEA_BASE_URL');
  expect(env).not.toHaveProperty('GITEA_READ_USERNAME');
  expect(env).not.toHaveProperty('GITEA_READ_TOKEN');
  expect(env).not.toHaveProperty('MICROSANDBOX_INFERENCE_PRIVATE_IPV4');
  expect(JSON.stringify(env)).not.toContain(token);
});

it('fails Gitea execution without host credentials', async () => {
  vi.stubEnv('GITEA_BASE_URL', undefined);
  vi.stubEnv('GITEA_READ_USERNAME', undefined);
  vi.stubEnv('GITEA_READ_TOKEN', undefined);
  const runner = createRunner({
    authToken: 'test-runner',
    process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
  });
  const id = crypto.randomUUID();
  runner.enqueue({
    id,
    runId: id,
    attempt: 1,
    scm: 'gitea',
    repositoryName: 'team/project',
    pullRequestNumber: 4,
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
  });
  expect(await waitForTerminal(runner, id)).toMatchObject({
    status: 'failed',
    failure: { reason: 'configuration' },
  });
});

it.each([
  undefined,
  'http://gitea.internal',
  'file:///tmp/git',
  'https://reader@host',
  'https://host?next=',
  'https:host',
])('rejects incomplete or invalid Gitea origin %s', (base) => {
  vi.stubEnv('GITEA_BASE_URL', base);
  vi.stubEnv('GITEA_READ_USERNAME', 'reader');
  vi.stubEnv('GITEA_READ_TOKEN', token);
  expect(() => createRunner()).toThrow(/Gitea|GITEA/);
});

it.each([
  'https://gitea.internal',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'http://[::1]:3000',
])('accepts HTTPS or loopback Gitea origin %s', (base) => {
  vi.stubEnv('GITEA_BASE_URL', base);
  vi.stubEnv('GITEA_READ_USERNAME', 'reader');
  vi.stubEnv('GITEA_READ_TOKEN', token);
  expect(() =>
    createRunner({
      process: async () => ({ exitCode: 0, stdout: '', timedOut: false, truncated: false }),
    }),
  ).not.toThrow();
});
