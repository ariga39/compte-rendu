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
