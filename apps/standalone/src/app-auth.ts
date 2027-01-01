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
  readonly maxKeys?: number;
  readonly now?: () => number;
}

export interface RequestRateLimiter {
  consume(key: string): { allowed: boolean; retryAfterSeconds: number };
}

const DEFAULT_MAX_TRACKED_KEYS = 4096;

interface WindowEntry {
  count: number;
  resetAt: number;
}

interface BoundedWindows {
  lookup(key: string, at: number): WindowEntry | undefined;
  create(key: string, count: number, resetAt: number, at: number): boolean;
  delete(key: string): void;
  hasCapacity(at: number): boolean;
  retryAfterCapacity(at: number): number;
}

const createBoundedWindows = (maxKeysInput: number | undefined): BoundedWindows => {
  const maxKeys = maxKeysInput ?? DEFAULT_MAX_TRACKED_KEYS;
  if (!Number.isSafeInteger(maxKeys) || maxKeys <= 0) {
    throw new Error('Rate limit key capacity must be a positive integer');
  }
  const entries = new Map<string, WindowEntry>();
  let nextExpiry = Number.POSITIVE_INFINITY;

  const recomputeNextExpiry = () => {
    let earliest = Number.POSITIVE_INFINITY;
    for (const entry of entries.values()) {
      if (entry.resetAt < earliest) earliest = entry.resetAt;
    }
    nextExpiry = earliest;
  };

  const pruneExpired = (at: number) => {
    for (const [key, entry] of entries) {
      if (at >= entry.resetAt) entries.delete(key);
    }
    recomputeNextExpiry();
  };

  const hasCapacity = (at: number) => {
    if (entries.size < maxKeys) return true;
    if (at >= nextExpiry) pruneExpired(at);
    return entries.size < maxKeys;
  };

  const retryAfterCapacity = (at: number) => {
    if (!Number.isFinite(nextExpiry)) return 1;
    return Math.max(1, Math.ceil((nextExpiry - at) / 1000));
  };

  return {
    lookup(key, at) {
      const entry = entries.get(key);
      if (entry === undefined) return undefined;
      if (at >= entry.resetAt) {
        entries.delete(key);
        if (entry.resetAt === nextExpiry) recomputeNextExpiry();
        return undefined;
      }
      return entry;
    },
    create(key, count, resetAt, at) {
      if (!hasCapacity(at)) return false;
      entries.set(key, { count, resetAt });
      if (resetAt < nextExpiry) nextExpiry = resetAt;
      return true;
    },
    delete(key) {
      const entry = entries.get(key);
      if (entry === undefined) return;
      entries.delete(key);
      if (entry.resetAt === nextExpiry) recomputeNextExpiry();
    },
    hasCapacity,
    retryAfterCapacity,
  };
};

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
  const windows = createBoundedWindows(options.maxKeys);
  return {
    consume(key) {
      const at = now();
      const entry = windows.lookup(key, at);
      if (entry !== undefined) {
        if (entry.count >= maxRequests) {
          return {
            allowed: false,
            retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)),
          };
        }
        entry.count += 1;
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (!windows.create(key, 1, at + windowMs, at)) {
        return { allowed: false, retryAfterSeconds: windows.retryAfterCapacity(at) };
      }
      return { allowed: true, retryAfterSeconds: 0 };
    },
  };
};

export interface AuthRateLimiterOptions {
  readonly maxFailures?: number;
  readonly windowMs?: number;
  readonly maxKeys?: number;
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
  const windows = createBoundedWindows(options.maxKeys);

  return {
    check(key) {
      const at = now();
      const entry = windows.lookup(key, at);
      if (entry === undefined) {
        if (!windows.hasCapacity(at)) {
          return { allowed: false, retryAfterSeconds: windows.retryAfterCapacity(at) };
        }
        return { allowed: true, retryAfterSeconds: 0 };
      }
      if (entry.count < maxFailures) return { allowed: true, retryAfterSeconds: 0 };
      return {
        allowed: false,
        retryAfterSeconds: Math.max(1, Math.ceil((entry.resetAt - at) / 1000)),
      };
    },
    recordFailure(key) {
      const at = now();
      const entry = windows.lookup(key, at);
      if (entry !== undefined) {
        entry.count += 1;
        return;
      }
      windows.create(key, 1, at + windowMs, at);
    },
    reset(key) {
      windows.delete(key);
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
