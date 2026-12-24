import { describe, expect, it } from 'vitest';
import { verifyBearerToken } from '../packages/contracts/src';
import { createApplication } from '../apps/dashboard/src/lib/server/application';
import { createRunner } from './support/runner-harness';
import { SqliteD1Database } from './support/d1-database';

describe('verifyBearerToken', () => {
  it('accepts an exact Bearer token match', async () => {
    await expect(verifyBearerToken('Bearer secret-token-123', 'secret-token-123')).resolves.toBe(
      true,
    );
  });

  it('rejects prefix, suffix, and length mismatches', async () => {
    const secret = 'secret-token-123';
    await expect(verifyBearerToken('Bearer Xecret-token-123', secret)).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer secret-token-12X', secret)).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer secret-token-12', secret)).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer secret-token-1234', secret)).resolves.toBe(false);
  });

  it('rejects missing or malformed Authorization headers', async () => {
    const secret = 'secret-token-123';
    await expect(verifyBearerToken(null, secret)).resolves.toBe(false);
    await expect(verifyBearerToken(undefined, secret)).resolves.toBe(false);
    await expect(verifyBearerToken('', secret)).resolves.toBe(false);
    await expect(verifyBearerToken(secret, secret)).resolves.toBe(false);
    await expect(verifyBearerToken(`Basic ${secret}`, secret)).resolves.toBe(false);
    await expect(verifyBearerToken(`bearer ${secret}`, secret)).resolves.toBe(false);
    await expect(verifyBearerToken(`Bearer  ${secret}`, secret)).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer ', secret)).resolves.toBe(false);
  });

  it('rejects missing, empty, or whitespace-only expected secrets', async () => {
    await expect(verifyBearerToken('Bearer ', undefined)).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer ', '')).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer    ', '   ')).resolves.toBe(false);
    await expect(verifyBearerToken('Bearer \t\n', '\t\n')).resolves.toBe(false);
  });
});

describe('blank and whitespace-only Bearer secrets fail closed across endpoints', () => {
  it('returns 401 on dashboard and core Bearer endpoints when secrets are empty or whitespace-only', async () => {
    for (const blankSecret of ['', '   ', '\t\n']) {
      const database = new SqliteD1Database();
      const application = createApplication({
        REVIEW_DB: database,
        GITHUB_APP_ID: '1',
        GITHUB_APP_PRIVATE_KEY: 'test-private-key',
        WEBHOOK_SECRET: 'test-webhook-secret',
        ALLOWED_INSTALLATION_IDS: '[7]',
        RUNNER_CALLBACK_TOKEN: blankSecret,
        REVIEW_CONFIGURATION_TOKEN: blankSecret,
      });
      try {
        const headers = { authorization: `Bearer ${blankSecret}` };
        const claimHead = await application.fetch(
          new Request('https://reviews.test/runner-claim', { method: 'HEAD', headers }),
        );
        expect(claimHead.status).toBe(401);

        const catalog = await application.fetch(
          new Request('https://reviews.test/api/review-configuration/catalog', {
            method: 'GET',
            headers,
          }),
        );
        expect(catalog.status).toBe(401);

        const config = await application.fetch(
          new Request('https://reviews.test/api/review-configuration', { method: 'GET', headers }),
        );
        expect(config.status).toBe(401);

        const llmUsage = await application.fetch(
          new Request('https://reviews.test/runner-llm/usage', {
            method: 'POST',
            headers,
            body: JSON.stringify({ jobId: 'job-1' }),
          }),
        );
        expect(llmUsage.status).toBe(401);
      } finally {
        database.close();
      }
    }
  });

  it('returns 401 on Runner maintenance endpoints when authToken is empty or whitespace-only', async () => {
    for (const blankSecret of ['', '   ', '\t\n']) {
      const runner = createRunner({ authToken: blankSecret });
      try {
        const response = await runner.handle(
          new Request('http://runner/maintenance', {
            method: 'GET',
            headers: { authorization: `Bearer ${blankSecret}` },
          }),
        );
        expect(response.status).toBe(401);
      } finally {
        await runner.close();
      }
    }
  });
});
