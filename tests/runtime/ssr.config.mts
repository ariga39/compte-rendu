import { generateKeyPairSync, sign } from 'node:crypto';
import { cloudflareTest, readD1Migrations } from '@cloudflare/vitest-pool-workers';
import { mkdir, writeFile } from 'node:fs/promises';
import { defineConfig } from 'vitest/config';
const migrations = await readD1Migrations('apps/core/migrations');
await mkdir('tests/runtime/.generated', { recursive: true });
await writeFile(
  'tests/runtime/.generated/migrations.mjs',
  `export default ${JSON.stringify(migrations)};\n`,
);
const relayWorker = {
  name: 'settings-test-relay',
  modules: true,
  compatibilityDate: '2026-08-22',
  script: `import { WorkerEntrypoint } from 'cloudflare:workers';
            export default class extends WorkerEntrypoint { catalog() { return { routes: ['review/a'] }; } }`,
};
const github = {
  plugins: [
    cloudflareTest({
      wrangler: { configPath: 'tests/runtime/application.wrangler.jsonc' },
      miniflare: {
        bindings: {
          DASHBOARD_ORIGIN: 'https://reviews.test',
          DASHBOARD_MODEL_EDITOR_IDS: '[42]',
          DASHBOARD_GITHUB_CLIENT_ID: 'test-client',
          DASHBOARD_GITHUB_CLIENT_SECRET: 'test-secret',
        },
        serviceBindings: { INFERENCE_RELAY: { name: 'settings-test-relay' } },
        workers: [relayWorker],
        outboundService(request) {
          if (
            request.url === 'https://github.com/login/oauth/access_token' &&
            request.method === 'POST'
          )
            return Response.json({
              access_token: 'ghu_test',
              token_type: 'bearer',
              scope: '',
              expires_in: 28800,
            });
          if (
            request.url === 'https://api.github.com/user' &&
            request.headers.get('authorization') === 'Bearer ghu_test'
          )
            return Response.json({ id: 42 });
          return new Response(null, { status: 404 });
        },
      },
    }),
  ],
  test: {
    name: 'github',
    include: ['tests/runtime/ssr.test.ts'],
    setupFiles: ['tests/runtime/setup.ts'],
  },
};
const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const encode = (data: unknown) => Buffer.from(JSON.stringify(data)).toString('base64url');
const issuer = 'https://team.cloudflareaccess.com';
const tokenFor = (overrides: Record<string, unknown> = {}) => {
  const claims =
    encode({ alg: 'RS256', kid: 'test' }) +
    '.' +
    encode({
      iss: issuer,
      aud: 'reviews',
      email: 'reader@example.test',
      exp: Math.floor(Date.now() / 1000) + 600,
      ...overrides,
    });
  return claims + '.' + sign('sha256', Buffer.from(claims), privateKey).toString('base64url');
};
const token = tokenFor();
const gitea = {
  plugins: [
    cloudflareTest({
      wrangler: { configPath: 'tests/runtime/application.wrangler.jsonc' },
      miniflare: {
        bindings: {
          SCM_PLATFORM: 'gitea',
          GITEA_BASE_URL: 'https://internal.test',
          DASHBOARD_ORIGIN: 'https://reviews.test',
          CLOUDFLARE_ACCESS_TEAM_DOMAIN: issuer,
          CLOUDFLARE_ACCESS_AUD: 'reviews',
          TEST_ASSERTION: token,
          TEST_ASSERTION_WRONG_AUDIENCE: tokenFor({ aud: 'other-app' }),
        },
        serviceBindings: { INFERENCE_RELAY: { name: 'settings-test-relay' } },
        workers: [relayWorker],
        outboundService(request) {
          if (request.url === issuer + '/cdn-cgi/access/certs')
            return Response.json({
              keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'test' }],
            });
          return new Response(null, { status: 404 });
        },
      },
    }),
  ],
  test: {
    name: 'gitea',
    include: ['tests/runtime/gitea-ssr.test.ts'],
    setupFiles: ['tests/runtime/setup.ts'],
  },
};
export default defineConfig({ test: { projects: [github, gitea] } });
