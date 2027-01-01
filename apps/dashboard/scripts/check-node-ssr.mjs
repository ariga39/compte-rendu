import assert from 'node:assert/strict';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawnSync } from 'node:child_process';
import { once } from 'node:events';
import { createServer, get } from 'node:http';
import { fileURLToPath } from 'node:url';

const repositoryRoot = fileURLToPath(new URL('../../..', import.meta.url));
const commitSha = '0123456789abcdef0123456789abcdef01234567';

const build = spawnSync('corepack', ['pnpm', '--filter', '@compte-rendu/dashboard', 'build:node'], {
  cwd: repositoryRoot,
  encoding: 'utf8',
  env: { ...process.env, COMMIT_SHA: commitSha },
});
if (build.status !== 0) {
  process.stderr.write(build.stdout ?? '');
  process.stderr.write(build.stderr ?? '');
  throw new Error(`build:node failed with status ${build.status}`);
}

const { handler } = await import(new URL('../build/handler.js', import.meta.url));

const generatedAt = '2026-01-01T00:00:00.000Z';
const task = {
  runId: 'run-1',
  status: 'scheduled',
  dispatch: 'queued',
  stage: null,
  processing: null,
  decision: null,
  architectDisposition: null,
  identity: {
    kind: 'private',
    repositoryFullName: 'team/private-project',
    pullRequestNumber: 4,
    pullRequestUrl: 'https://forge.test/team/private-project/pulls/4',
    baseRef: 'main',
    headRef: 'private-feature',
    baseSha: 'a'.repeat(40),
    headSha: 'b'.repeat(40),
  },
  receivedAt: generatedAt,
  claimedAt: null,
  terminalAt: null,
  executionStartedAt: null,
  submissionCompletedAt: null,
  cleanupCompletedAt: null,
  resultReceivedAt: null,
  publicationStartedAt: null,
  lastProgressAt: null,
  queueWaitMs: null,
  totalDurationMs: null,
  cleanup: 'unknown',
  failure: null,
};

const seen = [];
const read = async (request) => {
  assert.equal(request.method, 'GET');
  const url = new URL(request.url);
  assert.equal(url.origin, 'https://reviews.test');
  for (const name of ['cookie', 'authorization', 'cf-access-jwt-assertion']) {
    assert.equal(request.headers.get(name), null, `forwarded ${name}`);
  }
  seen.push(url.pathname);
  if (url.pathname === '/api/dashboard-config')
    return Response.json({ name: 'Synthetic Review', readOnly: true });
  if (url.pathname === '/api/dashboard')
    return Response.json({
      generatedAt,
      counts: { queued: 1, claimed: 0, publishedLast24h: 0, failedLast24h: 0, cancelledLast24h: 0 },
      cleanupAttention: 0,
      tasks: [task],
      nextCursor: null,
    });
  if (url.pathname === '/api/jobs/run-1')
    return Response.json({
      generatedAt,
      task,
      architectAdvice: null,
      milestones: [],
      processingMilestones: [],
    });
  return new Response(null, { status: 404 });
};

const storage = new AsyncLocalStorage();
globalThis[Symbol.for('compte-rendu.context')] = storage;
const server = createServer((req, res) =>
  storage.run(read, () =>
    handler(req, res, () => {
      res.statusCode = 404;
      res.end();
    }),
  ),
);
server.listen(0, '127.0.0.1');
await once(server, 'listening');
const { port } = server.address();

const request = (path) =>
  new Promise((resolveRequest, rejectRequest) => {
    const req = get(
      {
        host: '127.0.0.1',
        port,
        path,
        headers: {
          host: 'reviews.test',
          cookie: 'CF_Authorization=secret-cookie',
          authorization: 'Bearer secret-token',
          'cf-access-jwt-assertion': 'secret-jwt',
          accept: 'text/html',
        },
      },
      (res) => {
        const chunks = [];
        res.on('data', (chunk) => chunks.push(chunk));
        res.on('end', () =>
          resolveRequest({
            status: res.statusCode,
            headers: res.headers,
            body: Buffer.concat(chunks).toString('utf8'),
          }),
        );
      },
    );
    req.on('error', rejectRequest);
  });

try {
  const overview = await request('/');
  assert.equal(overview.status, 200);
  assert.equal(overview.headers['cache-control'], 'no-store');
  assert.match(overview.body, /Synthetic Review/);
  assert.match(overview.body, /team\/private-project/);
  assert.match(overview.body, /private-feature/);
  assert.match(overview.body, new RegExp(commitSha));
  assert.doesNotMatch(overview.body, /secret-cookie|secret-token|secret-jwt/);
  assert.deepEqual(new Set(seen), new Set(['/api/dashboard', '/api/dashboard-config']));

  const detail = await request('/jobs/run-1');
  assert.equal(detail.status, 200);
  assert.equal(detail.headers['cache-control'], 'no-store');
  assert.match(detail.body, /team\/private-project/);
  assert.match(detail.body, /private-feature/);
  assert.doesNotMatch(detail.body, /secret-cookie|secret-token|secret-jwt/);
  assert.ok(seen.includes('/api/jobs/run-1'));

  const assetHref = overview.body.match(/href="([^"]+\/_app\/immutable\/[^"]+\.css)"/)?.[1];
  assert.ok(assetHref, 'expected an immutable CSS asset link');
  const asset = await request(new URL(assetHref, 'https://reviews.test/').pathname);
  assert.equal(asset.status, 200);
  assert.match(String(asset.headers['cache-control']), /immutable/);

  delete globalThis[Symbol.for('compte-rendu.context')];
  const unavailable = await request('/');
  assert.equal(unavailable.status, 503);
  assert.equal(unavailable.headers['cache-control'], 'no-store');
  assert.doesNotMatch(unavailable.body, /team\/private-project/);

  console.log('Dashboard Node SSR check passed');
} finally {
  server.close();
}
