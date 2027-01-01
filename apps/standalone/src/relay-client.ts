import type { Schema } from 'effect';
import {
  readBoundedBody,
  RUNNER_LLM_CONTROL_TIMEOUT_MS,
  RUNNER_LLM_ISSUE_TIMEOUT_MS,
} from '../../../packages/contracts/src/index';
import type { CoreWorkerEnv } from '../../core/src/core-worker';
import {
  CatalogControlInput,
  CatalogResult,
  decodeControlInput,
  decodeControlResult,
  EffortDetailsControlInput,
  EffortDetailsResult,
  IssueGrantResult,
  ISSUE_CONTROL_SCHEMA,
  RELAY_CONTROL_PATHS,
  RefreshCatalogControlInput,
  RevokeGrantResult,
  REVOKE_CONTROL_SCHEMA,
  UsageControlInput,
  UsageResult,
  type RelayControlMethod,
} from './relay-protocol';

export const RELAY_CATALOG_REFRESH_TIMEOUT_MS = 120_000;
const CONTROL_RESPONSE_LIMIT = 64 * 1024;
const CATALOG_RESPONSE_LIMIT = 8 * 1024 * 1024;
const ISSUE_RESPONSE_LIMIT = 4 * 1024 * 1024;
const EFFORT_RESPONSE_LIMIT = 256 * 1024;

export interface RelayClientOptions {
  readonly fetch?: typeof fetch;
  readonly timeoutMs?: number;
}

const normalizeControlUrl = (input: string): string => {
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    throw new Error('Relay control URL must be an absolute HTTP URL');
  }
  if (
    (url.protocol !== 'http:' && url.protocol !== 'https:') ||
    url.username !== '' ||
    url.password !== '' ||
    url.pathname !== '/' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  )
    throw new Error('Relay control URL must be an HTTP origin without credentials or path');
  return url.origin;
};

const controlTimeout = (method: RelayControlMethod): number => {
  switch (method) {
    case 'issueV2':
      return RUNNER_LLM_ISSUE_TIMEOUT_MS;
    case 'refreshCatalog':
      return RELAY_CATALOG_REFRESH_TIMEOUT_MS;
    default:
      return RUNNER_LLM_CONTROL_TIMEOUT_MS;
  }
};

const responseLimit = (method: RelayControlMethod): number => {
  switch (method) {
    case 'catalog':
      return CATALOG_RESPONSE_LIMIT;
    case 'issueV2':
      return ISSUE_RESPONSE_LIMIT;
    case 'effortDetails':
      return EFFORT_RESPONSE_LIMIT;
    default:
      return CONTROL_RESPONSE_LIMIT;
  }
};

export const createRelayClient = (
  url: string,
  token: string,
  options: RelayClientOptions = {},
): NonNullable<CoreWorkerEnv['INFERENCE_RELAY']> => {
  const origin = normalizeControlUrl(url);
  if (token.length === 0 || /[\r\n]/.test(token))
    throw new Error('Relay control token is required');
  if (options.timeoutMs !== undefined && !(options.timeoutMs > 0))
    throw new Error('Relay control timeout must be positive');

  const post = async (
    method: RelayControlMethod,
    payload: unknown,
    expectedStatus: number,
  ): Promise<string | null> => {
    const request = options.fetch ?? globalThis.fetch;
    const timeout = options.timeoutMs ?? controlTimeout(method);
    const response = await request(`${origin}${RELAY_CONTROL_PATHS[method]}`, {
      method: 'POST',
      headers: {
        authorization: `Bearer ${token}`,
        'content-type': 'application/json',
        accept: 'application/json',
      },
      body: JSON.stringify(payload),
      redirect: 'manual',
      signal: AbortSignal.timeout(timeout),
    });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error('Relay control redirect rejected');
    }
    if (response.status !== expectedStatus) {
      await response.body?.cancel().catch(() => undefined);
      throw new Error(`Relay control request failed with status ${response.status}`);
    }
    if (expectedStatus === 204) {
      await response.body?.cancel().catch(() => undefined);
      return null;
    }
    const body = await readBoundedBody(response.body, responseLimit(method));
    if (body.kind === 'too-large') throw new Error('Relay control response was too large');
    return body.text;
  };

  const parse = <S extends Schema.ConstraintDecoder<unknown>>(
    schema: S,
    text: string | null,
  ): S['Type'] => {
    if (text === null) throw new Error('Relay control response was missing');
    let parsed: unknown;
    try {
      parsed = JSON.parse(text) as unknown;
    } catch {
      throw new Error('Relay control response was invalid');
    }
    const decoded = decodeControlResult(schema, parsed);
    if (!decoded.ok) throw new Error('Relay control response was invalid');
    return decoded.value;
  };

  const decodeInput = <S extends Schema.ConstraintDecoder<unknown>>(
    schema: S,
    value: unknown,
  ): S['Type'] => {
    const decoded = decodeControlInput(schema, value);
    if (decoded === null) throw new Error('Relay control request was invalid');
    return decoded;
  };

  return {
    catalog: async (input) => {
      const payload = decodeInput(CatalogControlInput, input ?? {});
      const text = await post('catalog', payload, 200);
      return parse(CatalogResult, text);
    },
    refreshCatalog: async (scheduledTime) => {
      const payload = decodeInput(RefreshCatalogControlInput, { scheduledTime });
      await post('refreshCatalog', payload, 204);
    },
    issueV2: async (input) => {
      const payload = decodeInput(ISSUE_CONTROL_SCHEMA, input);
      const text = await post('issueV2', payload, 200);
      return parse(IssueGrantResult, text);
    },
    revoke: async (input) => {
      const payload = decodeInput(REVOKE_CONTROL_SCHEMA, input);
      const text = await post('revoke', payload, 200);
      return parse(RevokeGrantResult, text);
    },
    usage: async (input) => {
      const payload = decodeInput(UsageControlInput, input);
      const text = await post('usage', payload, 200);
      return parse(UsageResult, text);
    },
    effortDetails: async (input) => {
      const payload = decodeInput(EffortDetailsControlInput, input);
      const text = await post('effortDetails', payload, 200);
      return parse(EffortDetailsResult, text);
    },
  };
};
