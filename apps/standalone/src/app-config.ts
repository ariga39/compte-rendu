import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { canonicalDashboardOrigin } from '../../../packages/contracts/src/dashboard-origin';
import { parseRelayControlUrl } from './relay-protocol';

export interface ReaderCredential {
  readonly salt: Buffer;
  readonly hash: Buffer;
}

export interface StandaloneSecrets {
  readonly giteaBotToken: string;
  readonly webhookSecret: string;
  readonly runnerCallbackToken: string;
  readonly runnerAuthToken: string;
  readonly relayControlToken: string;
  readonly readers: ReadonlyMap<string, ReaderCredential>;
  readonly tlsCert: string;
  readonly tlsKey: string;
  readonly runnerCa: string;
  readonly runnerClientCert: string;
  readonly runnerClientKey: string;
}

export interface StandaloneConfig {
  readonly giteaBaseUrl: string;
  readonly giteaPublicUrl?: string;
  readonly giteaAllowedRepositoryIds: string;
  readonly dashboardOrigin: string;
  readonly relayDefaultModelRoute: string;
  readonly runnerOrigin: string;
  readonly relayControlUrl: string;
  readonly dataRoot: string;
  readonly databasePath: string;
  readonly evidencePath: string;
  readonly secrets: StandaloneSecrets;
}

export interface StandaloneConfigOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly secretsRoot?: string;
  readonly dataRoot?: string;
}

export const DEFAULT_RELAY_CONTROL_URL = 'http://172.29.51.3:8080';
export const DEFAULT_DATA_ROOT = '/data';
export const DEFAULT_SECRETS_ROOT = '/run/secrets';
const SCRYPT_HASH_BYTES = 64;
const HEX = /^[0-9a-f]+$/i;

const readSecret = (secretsRoot: string, name: string): string => {
  let value: string;
  try {
    value = readFileSync(join(secretsRoot, name), 'utf8').trim();
  } catch {
    throw new Error(`Missing standalone secret: ${name}`);
  }
  if (value.length === 0) throw new Error(`Empty standalone secret: ${name}`);
  return value;
};

const hexBytes = (value: string, name: string): Buffer => {
  if (value.length === 0 || value.length % 2 !== 0 || !HEX.test(value)) {
    throw new Error(`Invalid ${name} hex value`);
  }
  return Buffer.from(value, 'hex');
};

export const parseStandaloneReaders = (value: string): ReadonlyMap<string, ReaderCredential> => {
  let parsed: unknown;
  try {
    parsed = JSON.parse(value) as unknown;
  } catch {
    throw new Error('READERS must be a JSON object');
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('READERS must be a JSON object');
  }
  const readers = new Map<string, ReaderCredential>();
  const validLogin = (login: string) => {
    if (login.length === 0 || login.length > 128 || login.includes(':') || /\s/.test(login)) {
      return false;
    }
    for (const character of login) {
      const code = character.charCodeAt(0);
      if (code <= 0x1f || code === 0x7f) return false;
    }
    return true;
  };
  for (const [login, encoded] of Object.entries(parsed)) {
    if (!validLogin(login)) {
      throw new Error('READERS contains an invalid login');
    }
    if (typeof encoded !== 'string') throw new Error('READERS contains an invalid credential');
    const parts = encoded.split(':');
    if (parts.length !== 2) throw new Error('READERS contains an invalid credential');
    const salt = hexBytes(parts[0]!, 'READERS salt');
    const hash = hexBytes(parts[1]!, 'READERS hash');
    if (salt.length === 0 || hash.length !== SCRYPT_HASH_BYTES) {
      throw new Error('READERS hash must be a 64-byte scrypt digest');
    }
    readers.set(login, { salt, hash });
  }
  if (readers.size === 0) throw new Error('READERS must contain at least one reader');
  return readers;
};

const requireSetting = (env: NodeJS.ProcessEnv, name: string): string => {
  const value = env[name]?.trim();
  if (!value) throw new Error(`Missing standalone setting: ${name}`);
  return value;
};

const parseGiteaBaseUrl = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('GITEA_BASE_URL must be a valid HTTPS URL');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  ) {
    throw new Error('GITEA_BASE_URL must be a valid HTTPS URL');
  }
  return url.href;
};

const optionalSiteUrl = (env: NodeJS.ProcessEnv, name: string): string | undefined => {
  const value = env[name]?.trim();
  if (!value) return undefined;
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${name} must be an HTTP(S) URL`);
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(`${name} must be an HTTP(S) URL`);
  }
  return value;
};

const parseAllowedRepositoryIds = (env: NodeJS.ProcessEnv): string => {
  const raw = requireSetting(env, 'GITEA_ALLOWED_REPOSITORY_IDS');
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw) as unknown;
  } catch {
    throw new Error('GITEA_ALLOWED_REPOSITORY_IDS must be a non-empty JSON array');
  }
  if (
    !Array.isArray(parsed) ||
    parsed.length === 0 ||
    parsed.some((value) => !Number.isSafeInteger(value) || (value as number) <= 0)
  ) {
    throw new Error('GITEA_ALLOWED_REPOSITORY_IDS must be a non-empty JSON array');
  }
  return JSON.stringify(parsed);
};

const parseRunnerOrigin = (value: string): string => {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error('RUNNER_ORIGIN must be an HTTPS origin');
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  ) {
    throw new Error('RUNNER_ORIGIN must be an HTTPS origin');
  }
  return url.origin;
};

const parseRelayControlOrigin = (value: string): string => {
  const parsed = parseRelayControlUrl(value);
  if (parsed.protocol !== 'http:') {
    throw new Error('RELAY_CONTROL_URL must use HTTP on the private control listener');
  }
  return parsed.origin;
};

export const loadStandaloneConfig = (options: StandaloneConfigOptions = {}): StandaloneConfig => {
  const env = options.env ?? process.env;
  const secretsRoot = options.secretsRoot ?? DEFAULT_SECRETS_ROOT;
  const dataRoot = options.dataRoot ?? DEFAULT_DATA_ROOT;

  const giteaBaseUrl = parseGiteaBaseUrl(requireSetting(env, 'GITEA_BASE_URL'));
  const giteaPublicUrl = optionalSiteUrl(env, 'GITEA_PUBLIC_URL');
  const giteaAllowedRepositoryIds = parseAllowedRepositoryIds(env);
  const dashboardOrigin = canonicalDashboardOrigin(requireSetting(env, 'DASHBOARD_ORIGIN'));
  if (!dashboardOrigin) throw new Error('DASHBOARD_ORIGIN must be an HTTPS origin');
  const relayDefaultModelRoute = requireSetting(env, 'RELAY_DEFAULT_MODEL_ROUTE');
  if (/[\r\n]/.test(relayDefaultModelRoute)) {
    throw new Error('RELAY_DEFAULT_MODEL_ROUTE is invalid');
  }
  const runnerOrigin = parseRunnerOrigin(requireSetting(env, 'RUNNER_ORIGIN'));
  const relayControlUrl = parseRelayControlOrigin(
    env.RELAY_CONTROL_URL === undefined ? DEFAULT_RELAY_CONTROL_URL : env.RELAY_CONTROL_URL,
  );

  const readers = parseStandaloneReaders(readSecret(secretsRoot, 'READERS'));
  const secrets: StandaloneSecrets = {
    giteaBotToken: readSecret(secretsRoot, 'GITEA_BOT_TOKEN'),
    webhookSecret: readSecret(secretsRoot, 'WEBHOOK_SECRET'),
    runnerCallbackToken: readSecret(secretsRoot, 'RUNNER_CALLBACK_TOKEN'),
    runnerAuthToken: readSecret(secretsRoot, 'RUNNER_AUTH_TOKEN'),
    relayControlToken: readSecret(secretsRoot, 'RELAY_CONTROL_TOKEN'),
    readers,
    tlsCert: readSecret(secretsRoot, 'tls.crt'),
    tlsKey: readSecret(secretsRoot, 'tls.key'),
    runnerCa: readSecret(secretsRoot, 'runner-ca.crt'),
    runnerClientCert: readSecret(secretsRoot, 'runner-client.crt'),
    runnerClientKey: readSecret(secretsRoot, 'runner-client.key'),
  };

  return {
    giteaBaseUrl,
    ...(giteaPublicUrl === undefined ? {} : { giteaPublicUrl }),
    giteaAllowedRepositoryIds,
    dashboardOrigin,
    relayDefaultModelRoute,
    runnerOrigin,
    relayControlUrl,
    dataRoot,
    databasePath: join(dataRoot, 'state.sqlite'),
    evidencePath: join(dataRoot, 'evidence'),
    secrets,
  };
};
