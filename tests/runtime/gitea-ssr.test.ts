/// <reference types="@cloudflare/vitest-pool-workers/types" />
import { expect, it } from 'vitest';
import { env, SELF } from 'cloudflare:test';
import { createD1ReviewStateStore } from '../../apps/core/src/review-state-store';

it('gates the built Worker and renders a read-only private job via authenticated internal fetch', async () => {
  const store = createD1ReviewStateStore(env.REVIEW_DB);
  const run = await store.claimReview({
    deliveryId: 'private',
    occurredAt: new Date().toISOString(),
    job: {
      installationId: 1,
      repositoryId: 7,
      repositoryFullName: 'team/project',
      pullRequestNumber: 4,
      trigger: 'automatic',
      repositoryVisibility: 'private',
      baseSha: 'a'.repeat(40),
      headSha: 'b'.repeat(40),
      headRef: 'private-feature',
    },
  });
  if (run.kind !== 'claimed') throw new Error('Expected admission');
  const job = '/jobs/' + run.runId;
  for (const path of ['/', '/history', '/help', '/settings', job]) {
    const response = await SELF.fetch('https://reviews.test' + path);
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  }
  const token = String(env.TEST_ASSERTION);
  for (const headers of [
    new Headers({ 'Cf-Access-Jwt-Assertion': token }),
    new Headers({ cookie: 'CF_Authorization=' + token }),
  ]) {
    const response = await SELF.fetch('https://reviews.test' + job, { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    const html = await response.text();
    expect(html).toContain('https://internal.test/team/project/pulls/4');
    expect(html).toContain('private-feature');
    expect(html).not.toContain('Sign in with GitHub');
    expect(html).not.toContain('Open pull request on GitHub');
    expect(html).not.toContain(token);
  }
});

it('describes private access and deployment defaults without GitHub prompts', async () => {
  for (const path of ['/help', '/settings']) {
    const response = await SELF.fetch('https://reviews.test' + path, {
      headers: { 'Cf-Access-Jwt-Assertion': String(env.TEST_ASSERTION) },
    });
    expect(response.status).toBe(200);
    const html = await response.text();
    expect(html).toContain('read-only');
    expect(html).not.toContain('Anyone may read them');
    expect(html).not.toContain('Sign in with GitHub');
  }
});

it('rejects forged, misconfigured and alternate-origin Access identities at the built Worker', async () => {
  const token = String(env.TEST_ASSERTION);
  const [header, payload, signature] = token.split('.');
  const replacement = signature![10] === 'A' ? 'B' : 'A';
  const tampered = [
    header,
    payload,
    signature!.slice(0, 10) + replacement + signature!.slice(11),
  ].join('.');
  const rejectedHeaders = [
    new Headers({ 'Cf-Access-Jwt-Assertion': 'forged' }),
    new Headers({ 'Cf-Access-Jwt-Assertion': tampered }),
    new Headers({ cookie: 'CF_Authorization=' + tampered }),
    new Headers({ 'Cf-Access-Authenticated-User-Email': 'reader@example.test' }),
    new Headers({ 'Cf-Access-Jwt-Assertion': String(env.TEST_ASSERTION_WRONG_AUDIENCE) }),
  ];
  for (const headers of rejectedHeaders) {
    const response = await SELF.fetch('https://reviews.test/api/session', { headers });
    expect(response.status).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  }
  for (const origin of ['https://preview.workers.dev', 'http://reviews.test']) {
    const response = await SELF.fetch(origin + '/api/session', {
      headers: { 'Cf-Access-Jwt-Assertion': token },
    });
    expect(response.status, origin).toBe(401);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.text()).toBe('');
  }
  for (const headers of [
    new Headers({ 'Cf-Access-Jwt-Assertion': token }),
    new Headers({ cookie: 'CF_Authorization=' + token }),
  ]) {
    const response = await SELF.fetch('https://reviews.test/api/session', { headers });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({
      signedIn: true,
      account: { login: 'reader@example.test' },
      operator: false,
    });
  }
});

it('authenticates Gitea machine routes independently of browser Access identity', async () => {
  const token = String(env.TEST_ASSERTION);
  const bearer = 'Bearer ' + String(env.RUNNER_CALLBACK_TOKEN);
  const machineCalls: readonly [string, string][] = [
    ['/runner-claim', 'POST'],
    ['/runner-claim', 'HEAD'],
    ['/runner-callback', 'POST'],
    ['/runner-progress', 'POST'],
    ['/runner-evidence', 'POST'],
    ['/runner-llm/issue-v2', 'POST'],
    ['/runner-llm/usage', 'POST'],
    ['/runner-llm/revoke', 'POST'],
  ];
  for (const headers of [undefined, { 'Cf-Access-Jwt-Assertion': token }]) {
    for (const [path, method] of machineCalls) {
      const response = await SELF.fetch('https://reviews.test' + path, {
        method,
        headers: { ...headers, 'content-type': 'application/json' },
        ...(method === 'POST' ? { body: '{}' } : {}),
      });
      expect(response.status, `${method} ${path}`).toBe(401);
      expect(response.headers.get('location'), `${method} ${path}`).toBeNull();
      expect(await response.text(), `${method} ${path}`).toBe('');
    }
  }
  for (const headers of [
    { cookie: 'CF_Authorization=' + token },
    { 'Cf-Access-Authenticated-User-Email': 'reader@example.test' },
    { authorization: 'Bearer wrong-token' },
    { 'Cf-Access-Jwt-Assertion': token, authorization: 'Bearer wrong-token' },
  ]) {
    const response = await SELF.fetch('https://reviews.test/runner-claim', {
      method: 'POST',
      headers: { ...headers, 'content-type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(401);
    expect(response.headers.get('location')).toBeNull();
    expect(await response.text()).toBe('');
  }

  const encode = (value: Uint8Array) =>
    Array.from(value, (byte) => byte.toString(16).padStart(2, '0')).join('');
  const webhookSignature = async (body: string) => {
    const key = await crypto.subtle.importKey(
      'raw',
      new TextEncoder().encode(String(env.WEBHOOK_SECRET)),
      { name: 'HMAC', hash: 'SHA-256' },
      false,
      ['sign'],
    );
    return encode(
      new Uint8Array(await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(body))),
    );
  };
  const webhookBody = '{"zen":"test"}';
  const signature = await webhookSignature(webhookBody);
  const webhook = async (headers: Record<string, string>) => {
    const response = await SELF.fetch('https://reviews.test/webhooks/gitea', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-gitea-event': 'push',
        'x-gitea-delivery': 'runtime-auth',
        ...headers,
      },
      body: webhookBody,
    });
    expect(await response.text()).toBe('');
    return response.status;
  };
  expect(await webhook({ 'Cf-Access-Jwt-Assertion': token })).toBe(400);
  expect(await webhook({ 'x-gitea-signature': '0'.repeat(64) })).toBe(400);
  expect(await webhook({ 'x-gitea-signature': signature })).toBe(204);
  expect(
    await webhook({
      'x-gitea-signature': signature,
      'Cf-Access-Jwt-Assertion': 'forged',
      cookie: 'CF_Authorization=forged',
    }),
  ).toBe(204);

  const authorized = (path: string, method: string, body?: string, headers = {}) =>
    SELF.fetch('https://reviews.test' + path, {
      method,
      headers: { authorization: bearer, 'content-type': 'application/json', ...headers },
      ...(body === undefined ? {} : { body }),
    });
  for (const headers of [{}, { 'Cf-Access-Jwt-Assertion': 'forged' }]) {
    const head = await authorized('/runner-claim', 'HEAD', undefined, headers);
    expect(head.status).toBe(204);
    expect(head.headers.get('cache-control')).toBe('no-store');
    expect(await head.text()).toBe('');
  }
  expect((await authorized('/runner-claim', 'POST', '{')).status).toBe(400);
  for (const path of ['/runner-callback', '/runner-progress', '/runner-evidence']) {
    expect((await authorized(path, 'POST', '{}')).status, path).toBe(400);
  }
  for (const path of ['/runner-llm/issue-v2', '/runner-llm/usage', '/runner-llm/revoke']) {
    expect((await authorized(path, 'POST', '{}')).status, path).toBe(400);
  }

  const readToken = await SELF.fetch('https://reviews.test/runner-read-token', {
    method: 'POST',
    headers: { authorization: bearer, 'content-type': 'application/json' },
    body: '{}',
  });
  expect(readToken.status).toBe(401);
  expect(await readToken.text()).toBe('');
  const readTokenWithAccess = await SELF.fetch('https://reviews.test/runner-read-token', {
    method: 'POST',
    headers: {
      'Cf-Access-Jwt-Assertion': token,
      authorization: bearer,
      'content-type': 'application/json',
    },
    body: '{}',
  });
  expect(readTokenWithAccess.status).toBe(404);
  expect(readTokenWithAccess.headers.get('cache-control')).toBe('no-store');
  expect(await readTokenWithAccess.text()).toBe('');
  const getClaim = await SELF.fetch('https://reviews.test/runner-claim', {
    headers: { 'Cf-Access-Jwt-Assertion': token },
  });
  expect(getClaim.status).toBe(404);
  expect(getClaim.headers.get('cache-control')).toBe('no-store');
});
