import { createHash, timingSafeEqual } from 'node:crypto';
import { readBoundedRequestBody } from '../../../packages/contracts/src/index';
import type { InferenceService } from '../../inference-worker/src/service';
import {
  CatalogControlInput,
  decodeControlInput,
  EffortDetailsControlInput,
  ISSUE_CONTROL_SCHEMA,
  RELAY_CONTROL_PATHS,
  RefreshCatalogControlInput,
  REVOKE_CONTROL_SCHEMA,
  UsageControlInput,
  type RelayControlMethod,
} from './relay-protocol';

const CONTROL_BODY_LIMIT = 16 * 1024;
const NO_STORE = { 'cache-control': 'no-store' } as const;

const empty = (status: number, headers: Readonly<Record<string, string>> = NO_STORE): Response =>
  new Response(null, { status, headers });

const json = (value: unknown, status = 200): Response =>
  new Response(JSON.stringify(value), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
  });

const authorized = (header: string | null, token: string): boolean => {
  const expected = createHash('sha256').update(`Bearer ${token}`, 'utf8').digest();
  const actual = createHash('sha256')
    .update(header ?? '', 'utf8')
    .digest();
  return timingSafeEqual(actual, expected);
};

type ParsedBody =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly tooLarge: boolean };

const parseJsonBody = async (request: Request): Promise<ParsedBody> => {
  const bounded = await readBoundedRequestBody(request, CONTROL_BODY_LIMIT);
  if (bounded.kind === 'too-large') return { ok: false, tooLarge: true };
  if (bounded.text.trim() === '') return { ok: true, value: {} };
  try {
    return { ok: true, value: JSON.parse(bounded.text) as unknown };
  } catch {
    return { ok: false, tooLarge: false };
  }
};

const logControlFailure = () => {
  try {
    console.warn(JSON.stringify({ level: 'warn', message: 'standalone.relay.control_failed' }));
  } catch {
    // Diagnostics never change the control response.
  }
};

export const createRelayControlHandler = (
  service: Pick<
    InferenceService,
    'catalog' | 'refreshCatalog' | 'issueV2' | 'revoke' | 'usage' | 'effortDetails'
  >,
  token: string,
): ((request: Request) => Promise<Response>) => {
  if (token.length === 0 || /[\r\n]/.test(token))
    throw new Error('Relay control token is required');

  return async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    const method = (Object.keys(RELAY_CONTROL_PATHS) as RelayControlMethod[]).find(
      (key) => RELAY_CONTROL_PATHS[key] === url.pathname,
    );
    if (method === undefined || url.search !== '' || url.hash !== '') return empty(404);
    if (request.method !== 'POST') return empty(405, { allow: 'POST', ...NO_STORE });
    if (!authorized(request.headers.get('authorization'), token)) return empty(401);

    const parsed = await parseJsonBody(request);
    if (!parsed.ok) return empty(parsed.tooLarge ? 413 : 400);
    const payload = parsed.value;

    try {
      switch (method) {
        case 'catalog': {
          const input = decodeControlInput(CatalogControlInput, payload);
          if (input === null) return empty(400);
          return json(await service.catalog(input));
        }
        case 'refreshCatalog': {
          const input = decodeControlInput(RefreshCatalogControlInput, payload);
          if (input === null) return empty(400);
          await service.refreshCatalog(input.scheduledTime);
          return empty(204);
        }
        case 'issueV2': {
          const input = decodeControlInput(ISSUE_CONTROL_SCHEMA, payload);
          if (input === null) return empty(400);
          return json(await service.issueV2(input));
        }
        case 'revoke': {
          const input = decodeControlInput(REVOKE_CONTROL_SCHEMA, payload);
          if (input === null) return empty(400);
          return json(await service.revoke(input));
        }
        case 'usage': {
          const input = decodeControlInput(UsageControlInput, payload);
          if (input === null) return empty(400);
          return json(await service.usage(input));
        }
        case 'effortDetails': {
          const input = decodeControlInput(EffortDetailsControlInput, payload);
          if (input === null) return empty(400);
          return json(await service.effortDetails(input));
        }
      }
      return empty(404);
    } catch {
      logControlFailure();
      return empty(503);
    }
  };
};
