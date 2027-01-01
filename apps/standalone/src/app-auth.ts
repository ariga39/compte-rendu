import { scrypt as nodeScrypt, timingSafeEqual } from 'node:crypto';
import type { ReaderCredential } from './app-config';

const SCRYPT_KEY_BYTES = 64;
const DUMMY_SALT = Buffer.alloc(16);
const BASE64 = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

export interface BasicCredentials {
  readonly login: string;
  readonly password: string;
}

export interface AuthRateLimitDecision {
  readonly allowed: boolean;
  readonly retryAfterSeconds: number;
}

export interface AuthRateLimiter {
  check(key: string): AuthRateLimitDecision;
  recordFailure(key: string): void;
  reset(key: string): void;
}

export interface RequestRateLimiterOptions {
  readonly maxRequests?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

export interface RequestRateLimiter {
  consume(key: string): { allowed: boolean; retryAfterSeconds: number };
}

export const createRequestRateLimiter = (
  options: RequestRateLimiterOptions = {},
): RequestRateLimiter => {
  const maxRequests = options.maxRequests ?? 30;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(maxRequests) || maxRequests <= 0) {
    throw new Error('Request rate limit must be a positive integer');
  }
  if (!(windowMs > 0)) throw new Error('Request rate limit window must be positive');
  const windows = new Map<string, { count: number; resetAt: number }>();
  return {
    consume(key) {
      const at = now();
      const entry = windows.get(key);
      if (entry === undefined || at >= entry.resetAt) {
        windows.set(key, { count: 1, resetAt: at + windowMs });
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (entry.count >= maxRequests) {
        return {
          allowed: false,
          retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)),
        };
      }
      entry.count += 1;
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
};

export interface AuthRateLimiterOptions {
  readonly maxFailures?: number;
  readonly windowMs?: number;
  readonly now?: () => number;
}

export const createAuthRateLimiter = (options: AuthRateLimiterOptions = {}): AuthRateLimiter => {
  const maxFailures = options.maxFailures ?? 10;
  const windowMs = options.windowMs ?? 60_000;
  const now = options.now ?? Date.now;
  if (!Number.isSafeInteger(maxFailures) || maxFailures <= 0) {
    throw new Error('Auth rate limit must be a positive integer');
  }
  if (!(windowMs > 0)) throw new Error('Auth rate limit window must be positive');
  const failures = new Map<string, { count: number; resetAt: number }>();

  const active = (key: string, at: number) => {
    const entry = failures.get(key);
    if (entry === undefined) return undefined;
    if (at >= entry.resetAt) {
      failures.delete(key);
      return undefined;
    }
    return entry;
  };

  return {
    check(key) {
      const at = now();
      const entry = active(key, at);
      if (entry === undefined || entry.count < maxFailures) {
        return { allowed: true, retryAfterSeconds: 0 };
      }
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)),
      };
    },
    recordFailure(key) {
      const at = now();
      const entry = active(key, at);
      if (entry === undefined) {
        failures.set(key, { count: 1, resetAt: at + windowMs });
      } else {
        entry.count += 1;
      }
      if (failures.size > 4096) {
        for (const [candidate, value] of failures) {
          if (at >= value.resetAt) failures.delete(candidate);
        }
      }
    },
    reset(key) {
      failures.delete(key);
    },
  };
};

export const parseBasicCredentials = (
  authorization: string | null | undefined,
): BasicCredentials | undefined => {
  if (typeof authorization !== 'string') return undefined;
  const match = /^Basic +([^\s]+)$/i.exec(authorization.trim());
  if (!match) return undefined;
  const encoded = match[1]!;
  if (encoded.length === 0 || encoded.length % 4 !== 0 || !BASE64.test(encoded)) return undefined;
  const decoded = Buffer.from(encoded, 'base64');
  if (decoded.toString('base64') !== encoded) return undefined;
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(decoded);
  } catch {
    return undefined;
  }
  const separator = text.indexOf(':');
  if (separator <= 0) return undefined;
  return { login: text.slice(0, separator), password: text.slice(separator + 1) };
};

const derive = (password: string, salt: Buffer): Promise<Buffer> =>
  new Promise((resolve, reject) => {
    nodeScrypt(password, salt, SCRYPT_KEY_BYTES, (error, key) => {
      if (error !== null) {
        reject(error);
        return;
      }
      resolve(key);
    });
  });

export const verifyBasicCredentials = async (
  readers: ReadonlyMap<string, ReaderCredential>,
  credentials: BasicCredentials,
): Promise<boolean> => {
  const reader = readers.get(credentials.login);
  const salt = reader?.salt ?? DUMMY_SALT;
  let derived: Buffer;
  try {
    derived = await derive(credentials.password, salt);
  } catch {
    return false;
  }
  if (reader === undefined || derived.length !== reader.hash.length) return false;
  return timingSafeEqual(derived, reader.hash);
};

export const authenticateBasic = async (
  authorization: string | null | undefined,
  readers: ReadonlyMap<string, ReaderCredential>,
): Promise<string | undefined> => {
  const credentials = parseBasicCredentials(authorization);
  if (credentials === undefined) return undefined;
  return (await verifyBasicCredentials(readers, credentials)) ? credentials.login : undefined;
};
