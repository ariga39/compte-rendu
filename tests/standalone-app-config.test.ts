import { randomBytes, scryptSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  authenticateBasic,
  createAuthRateLimiter,
  createRequestRateLimiter,
  parseBasicCredentials,
} from '../apps/standalone/src/app-auth';
import {
  loadStandaloneConfig,
  parseStandaloneReaders,
  type StandaloneConfigOptions,
} from '../apps/standalone/src/app-config';

const baseEnv = {
  GITEA_BASE_URL: 'https://forge.internal/forge/',
  GITEA_PUBLIC_URL: 'https://git.corp.example/',
  GITEA_ALLOWED_REPOSITORY_IDS: '[7]',
  DASHBOARD_ORIGIN: 'https://reviews.internal:8443/',
  RELAY_DEFAULT_MODEL_ROUTE: 'review/model',
  RUNNER_ORIGIN: 'https://runner.internal:8443/',
} satisfies NodeJS.ProcessEnv;

const reader = (login: string, password: string, salt = randomBytes(16)) => {
  const hash = scryptSync(password, salt, 64);
  return [login, salt.toString('hex') + ':' + hash.toString('hex')] as const;
};

const createFixture = (
  overrides: Partial<NodeJS.ProcessEnv> = {},
  secretOverrides: Record<string, string | null> = {},
) => {
  const root = mkdtempSync(join(tmpdir(), 'compte-rendu-standalone-config-'));
  const secretsRoot = join(root, 'secrets');
  const dataRoot = join(root, 'data');
  mkdirSync(secretsRoot, { recursive: true });
  const [login, encoded] = reader('alice', 'correct horse');
  const defaults: Record<string, string> = {
    READERS: JSON.stringify(Object.fromEntries([[login, encoded]])),
    GITEA_BOT_TOKEN: ' bot-token \n',
    WEBHOOK_SECRET: ' webhook-secret\n',
    RUNNER_CALLBACK_TOKEN: ' callback-token\n',
    RUNNER_AUTH_TOKEN: ' runner-auth\n',
    RELAY_CONTROL_TOKEN: ' relay-token\n',
    'tls.crt': ' cert-data\n',
    'tls.key': ' key-data\n',
    'runner-ca.crt': ' ca-data\n',
    'runner-client.crt': ' client-cert\n',
    'runner-client.key': ' client-key\n',
  };
  for (const [name, value] of Object.entries({ ...defaults, ...secretOverrides })) {
    if (value === null) continue;
    writeFileSync(join(secretsRoot, name), value, 'utf8');
  }
  const options: StandaloneConfigOptions = {
    env: { ...baseEnv, ...overrides },
    secretsRoot,
    dataRoot,
  };
  return { login, options, cleanup: () => rmSync(root, { recursive: true, force: true }) };
};

describe('standalone application config', () => {
  it('loads trimmed secret files, canonical origins and fixed data paths', () => {
    const { options, cleanup } = createFixture();
    try {
      const config = loadStandaloneConfig(options);
      expect(config).toMatchObject({
        giteaBaseUrl: 'https://forge.internal/forge/',
        giteaPublicUrl: 'https://git.corp.example/',
        giteaAllowedRepositoryIds: '[7]',
        dashboardOrigin: 'https://reviews.internal:8443',
        relayDefaultModelRoute: 'review/model',
        runnerOrigin: 'https://runner.internal:8443',
        relayControlUrl: 'http://172.29.51.3:8080',
        databasePath: join(options.dataRoot!, 'state.sqlite'),
        evidencePath: join(options.dataRoot!, 'evidence'),
      });
      expect(config.secrets).toMatchObject({
        giteaBotToken: 'bot-token',
        webhookSecret: 'webhook-secret',
        runnerCallbackToken: 'callback-token',
        runnerAuthToken: 'runner-auth',
        relayControlToken: 'relay-token',
        tlsCert: 'cert-data',
        tlsKey: 'key-data',
        runnerCa: 'ca-data',
        runnerClientCert: 'client-cert',
        runnerClientKey: 'client-key',
      });
      expect(config.secrets.readers.get('alice')?.hash).toHaveLength(64);
    } finally {
      cleanup();
    }
  });

  it('accepts an explicit relay control origin and rejects invalid settings or secrets', () => {
    const explicit = createFixture({ RELAY_CONTROL_URL: 'http://127.0.0.1:9999/' });
    try {
      expect(loadStandaloneConfig(explicit.options).relayControlUrl).toBe('http://127.0.0.1:9999');
    } finally {
      explicit.cleanup();
    }
    for (const overrides of [
      { GITEA_BASE_URL: 'http://forge.internal' },
      { GITEA_BASE_URL: 'https://user:pass@forge.internal' },
      { GITEA_BASE_URL: 'https://forge.internal/path?x=1' },
      { GITEA_ALLOWED_REPOSITORY_IDS: '[]' },
      { GITEA_ALLOWED_REPOSITORY_IDS: '[0]' },
      { GITEA_ALLOWED_REPOSITORY_IDS: 'bad' },
      { DASHBOARD_ORIGIN: 'http://reviews.internal' },
      { DASHBOARD_ORIGIN: 'https://reviews.internal/path' },
      { RUNNER_ORIGIN: 'http://runner.internal' },
      { RUNNER_ORIGIN: 'https://runner.internal/path' },
      { RELAY_DEFAULT_MODEL_ROUTE: ' ' },
      { RELAY_CONTROL_URL: 'http://relay.internal/path' },
    ]) {
      const { options, cleanup } = createFixture(overrides);
      try {
        expect(() => loadStandaloneConfig(options), JSON.stringify(overrides)).toThrow();
      } finally {
        cleanup();
      }
    }
    for (const secret of [
      'READERS',
      'GITEA_BOT_TOKEN',
      'WEBHOOK_SECRET',
      'tls.key',
      'runner-client.key',
    ]) {
      const { options, cleanup } = createFixture({}, { [secret]: null });
      try {
        expect(() => loadStandaloneConfig(options), secret).toThrow();
      } finally {
        cleanup();
      }
    }
    const blank = createFixture({}, { GITEA_BOT_TOKEN: '  \n' });
    try {
      expect(() => loadStandaloneConfig(blank.options)).toThrow();
    } finally {
      blank.cleanup();
    }
  });

  it('uses the shared private-IPv4 HTTP relay control parser on raw input', () => {
    for (const [value, expected] of [
      ['http://10.0.0.5:8080', 'http://10.0.0.5:8080'],
      ['http://192.168.1.2:8443/', 'http://192.168.1.2:8443'],
    ] as const) {
      const fixture = createFixture({ RELAY_CONTROL_URL: value });
      try {
        expect(loadStandaloneConfig(fixture.options).relayControlUrl).toBe(expected);
      } finally {
        fixture.cleanup();
      }
    }
    for (const value of [
      '',
      ' http://172.29.51.3:8080',
      'http://172.29.51.3:8080 ',
      'http://relay.internal:8080',
      'http://localhost:8080',
      'http://8.8.8.8:8080',
      'http://172.32.0.1:8080',
      'http://172.29.51.03:8080',
      'http://172.29.51.3:08080',
      'http://172.29.51.3:65536',
      'http://172.29.51.3:8080/path',
      'http://172.29.51.3:8080?x=1',
      'http://172.29.51.3:8080#x',
      'https://172.29.51.3:8080',
    ]) {
      const fixture = createFixture({ RELAY_CONTROL_URL: value });
      try {
        expect(() => loadStandaloneConfig(fixture.options), JSON.stringify(value)).toThrow();
      } finally {
        fixture.cleanup();
      }
    }
  });

  it('validates READERS as login to salt:64-byte-scrypt-hash JSON', () => {
    const [login, encoded] = reader('bob', 'secret');
    expect(parseStandaloneReaders(JSON.stringify({ [login]: encoded })).has('bob')).toBe(true);
    for (const invalid of [
      '',
      '[]',
      '{}',
      JSON.stringify({ bob: ':' + 'a'.repeat(128) }),
      JSON.stringify({ bob: 'zz:' + 'a'.repeat(128) }),
      JSON.stringify({ bob: 'abcd:' + 'a'.repeat(126) }),
      JSON.stringify({ bob: 'abcd:nothex' }),
      JSON.stringify({ 'bad:login': encoded }),
    ]) {
      expect(() => parseStandaloneReaders(invalid), invalid).toThrow();
    }
  });
});

describe('standalone Basic scrypt auth and rate limit', () => {
  it('authenticates valid Basic credentials and rejects malformed or wrong ones', async () => {
    const [login, encoded] = reader('alice', 'correct horse');
    const readers = parseStandaloneReaders(JSON.stringify({ [login]: encoded }));
    const header = 'Basic ' + Buffer.from('alice:correct horse').toString('base64');
    await expect(authenticateBasic(header, readers)).resolves.toBe('alice');
    await expect(
      authenticateBasic('basic ' + Buffer.from('alice:wrong').toString('base64'), readers),
    ).resolves.toBeUndefined();
    await expect(
      authenticateBasic('Basic ' + Buffer.from('bob:correct horse').toString('base64'), readers),
    ).resolves.toBeUndefined();
    for (const bad of [
      null,
      '',
      'Bearer token',
      'Basic !!!',
      'Basic ' + Buffer.from('nocolon').toString('base64'),
      'Basic ' + Buffer.from(':empty-login').toString('base64'),
    ]) {
      expect(parseBasicCredentials(bad)).toBeUndefined();
    }
  });

  it('rate limits repeated failures per client within a window and allows reset', () => {
    let now = 1_000;
    const limiter = createAuthRateLimiter({ maxFailures: 3, windowMs: 10_000, now: () => now });
    expect(limiter.check('ip')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    for (let attempt = 0; attempt < 3; attempt++) limiter.recordFailure('ip');
    expect(limiter.check('ip')).toEqual({ allowed: false, retryAfterSeconds: 10 });
    expect(limiter.check('other')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    now += 4_000;
    expect(limiter.check('ip')).toEqual({ allowed: false, retryAfterSeconds: 6 });
    limiter.reset('ip');
    expect(limiter.check('ip')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    for (let attempt = 0; attempt < 3; attempt++) limiter.recordFailure('ip');
    now += 10_000;
    expect(limiter.check('ip')).toEqual({ allowed: true, retryAfterSeconds: 0 });
  });

  it('bounds request windows, expires stale entries and keeps live known keys under churn', () => {
    let now = 0;
    const limiter = createRequestRateLimiter({
      maxRequests: 2,
      windowMs: 10_000,
      maxKeys: 2,
      now: () => now,
    });
    expect(limiter.consume('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('a')).toEqual({ allowed: false, retryAfterSeconds: 10 });
    now = 1_000;
    expect(limiter.consume('b')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    now = 2_000;
    expect(limiter.consume('c')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    for (let index = 0; index < 100; index++) {
      expect(limiter.consume('churn-' + index)).toEqual({
        allowed: false,
        retryAfterSeconds: 8,
      });
    }
    now = 5_000;
    expect(limiter.consume('a')).toEqual({ allowed: false, retryAfterSeconds: 5 });
    expect(limiter.consume('b')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('c')).toEqual({ allowed: false, retryAfterSeconds: 5 });
    now = 10_000;
    expect(limiter.consume('c')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.consume('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    now = 11_000;
    expect(limiter.consume('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
  });

  it('bounds Basic failure windows, expires stale entries and keeps live known keys under churn', () => {
    let now = 0;
    const limiter = createAuthRateLimiter({
      maxFailures: 2,
      windowMs: 10_000,
      maxKeys: 2,
      now: () => now,
    });
    expect(limiter.check('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    limiter.recordFailure('a');
    limiter.recordFailure('a');
    now = 1_000;
    expect(limiter.check('b')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    limiter.recordFailure('b');
    limiter.recordFailure('b');
    now = 2_000;
    expect(limiter.check('c')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    for (let index = 0; index < 100; index++) limiter.recordFailure('churn-' + index);
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 8 });
    expect(limiter.check('b')).toEqual({ allowed: false, retryAfterSeconds: 9 });
    now = 5_000;
    expect(limiter.check('c')).toEqual({ allowed: false, retryAfterSeconds: 5 });
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 5 });
    expect(limiter.check('b')).toEqual({ allowed: false, retryAfterSeconds: 6 });
    now = 10_000;
    expect(limiter.check('c')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    expect(limiter.check('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
    limiter.recordFailure('c');
    expect(limiter.check('a')).toEqual({ allowed: false, retryAfterSeconds: 1 });
    now = 11_000;
    expect(limiter.check('a')).toEqual({ allowed: true, retryAfterSeconds: 0 });
  });

  it('enforces a default hard bound of 4096 retained rate-limit keys', () => {
    const limiter = createRequestRateLimiter({
      maxRequests: 1,
      windowMs: 1_000,
      now: () => 0,
    });
    for (let index = 0; index < 4_096; index++) {
      expect(limiter.consume('key-' + index)).toEqual({ allowed: true, retryAfterSeconds: 0 });
    }
    expect(limiter.consume('overflow')).toEqual({ allowed: false, retryAfterSeconds: 1 });
  });
});
