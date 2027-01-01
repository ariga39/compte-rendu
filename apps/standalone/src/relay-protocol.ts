import { Option, Schema } from 'effect';
import {
  EffortJobDetail,
  ModelRouteDescriptor,
  ModelRouteId,
  ModelUsageSummary,
  RouteEffortOption,
} from '../../../packages/contracts/src/index';
import { IssueGrantInput, RevokeGrantInput } from '../../inference-worker/src/grants';

export const RELAY_CONTROL_PATHS = {
  catalog: '/catalog',
  refreshCatalog: '/refresh-catalog',
  issueV2: '/issue-v2',
  revoke: '/revoke',
  usage: '/usage',
  effortDetails: '/effort-details',
} as const;

export type RelayControlMethod = keyof typeof RELAY_CONTROL_PATHS;

export interface ParsedRelayControlUrl {
  readonly origin: string;
  readonly protocol: 'http:' | 'https:';
  readonly host: string;
  readonly port: number;
}

const CONTROL_URL = /^(https?):\/\/((?:\d{1,3}\.){3}\d{1,3})(?::(\d{1,5}))?\/?$/i;
const CONTROL_URL_ERROR =
  'RELAY_CONTROL_URL must be a canonical private IPv4 literal without credentials or path';

const isPrivateIpv4Literal = (host: string): boolean => {
  const parts = host.split('.');
  if (parts.length !== 4) return false;
  const octets: number[] = [];
  for (const part of parts) {
    if (part.length === 0 || part.length > 3) return false;
    if (part.length > 1 && part.startsWith('0')) return false;
    const value = Number(part);
    if (!Number.isInteger(value) || value < 0 || value > 255) return false;
    octets.push(value);
  }
  const [first, second] = octets;
  if (first === undefined || second === undefined) return false;
  return (
    first === 10 ||
    (first === 172 && second >= 16 && second <= 31) ||
    (first === 192 && second === 168) ||
    first === 127
  );
};

export const parseRelayControlUrl = (value: string): ParsedRelayControlUrl => {
  if (typeof value !== 'string' || value.length === 0 || value.trim() !== value)
    throw new Error(CONTROL_URL_ERROR);
  const match = CONTROL_URL.exec(value);
  if (match === null) throw new Error(CONTROL_URL_ERROR);
  const [, scheme, host, portText] = match;
  if (scheme === undefined || host === undefined) throw new Error(CONTROL_URL_ERROR);
  if (!isPrivateIpv4Literal(host)) throw new Error(CONTROL_URL_ERROR);
  if (portText !== undefined && portText.length > 1 && portText.startsWith('0'))
    throw new Error(CONTROL_URL_ERROR);
  const protocol: 'http:' | 'https:' = scheme.toLowerCase() === 'https' ? 'https:' : 'http:';
  const port = portText === undefined ? (protocol === 'https:' ? 443 : 80) : Number(portText);
  if (!Number.isInteger(port) || port < 0 || port > 65_535) throw new Error(CONTROL_URL_ERROR);
  let origin: string;
  try {
    origin = new URL(`${protocol}//${host}:${port}`).origin;
  } catch {
    throw new Error(CONTROL_URL_ERROR);
  }
  return { origin, protocol, host, port };
};

export const CatalogControlInput = Schema.Struct({
  includeAliases: Schema.optionalKey(Schema.Boolean),
  includeModels: Schema.optionalKey(Schema.Boolean),
  models: Schema.optionalKey(Schema.Boolean),
});
export type CatalogControlInput = typeof CatalogControlInput.Type;

export const RefreshCatalogControlInput = Schema.Struct({
  scheduledTime: Schema.Natural,
});
export type RefreshCatalogControlInput = typeof RefreshCatalogControlInput.Type;

export const UsageControlInput = Schema.Struct({
  jobId: Schema.NonEmptyString,
});
export type UsageControlInput = typeof UsageControlInput.Type;

export const EffortDetailsControlInput = Schema.Struct({
  jobId: Schema.NonEmptyString,
  cursor: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(512))),
  route: Schema.optionalKey(ModelRouteId),
});
export type EffortDetailsControlInput = typeof EffortDetailsControlInput.Type;

const IssuedGrantResult = Schema.Struct({
  kind: Schema.Literal('issued'),
  token: Schema.NonEmptyString,
  expiresAt: Schema.NonEmptyString,
  descriptors: Schema.Array(ModelRouteDescriptor),
});
export const IssueGrantResult = Schema.Union([
  IssuedGrantResult,
  Schema.Struct({ kind: Schema.Literal('duplicate') }),
  Schema.Struct({ kind: Schema.Literal('deadline-exceeded') }),
  Schema.Struct({ kind: Schema.Literal('invalid') }),
]);
export type IssueGrantResult = typeof IssueGrantResult.Type;

export const RevokeGrantResult = Schema.Union([
  Schema.Struct({ kind: Schema.Literal('revoked') }),
  Schema.Struct({ kind: Schema.Literal('invalid') }),
]);
export type RevokeGrantResult = typeof RevokeGrantResult.Type;

const CatalogSnapshot = Schema.Struct({
  routes: Schema.Array(ModelRouteId),
  efforts: Schema.Record(ModelRouteId, Schema.Array(RouteEffortOption)),
  models: Schema.optionalKey(
    Schema.Record(ModelRouteId, Schema.Record(Schema.String, Schema.Unknown)),
  ),
  lastAttemptAt: Schema.NullOr(Schema.NonEmptyString),
  lastSuccessAt: Schema.NullOr(Schema.NonEmptyString),
  rejected: Schema.Natural,
  lastRefreshError: Schema.NullOr(Schema.String),
});
export type CatalogSnapshot = typeof CatalogSnapshot.Type;

export const CatalogResult = CatalogSnapshot;
export const UsageResult = Schema.NullOr(ModelUsageSummary);
export const EffortDetailsResult = Schema.NullOr(EffortJobDetail);

export const decodeControlInput = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
): S['Type'] | null => {
  const decoded = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' })(value);
  return Option.isSome(decoded) ? decoded.value : null;
};

export const decodeControlResult = <S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: unknown,
): { readonly ok: true; readonly value: S['Type'] } | { readonly ok: false } => {
  const decoded = Schema.decodeUnknownOption(schema, { onExcessProperty: 'error' })(value);
  return Option.isSome(decoded) ? { ok: true, value: decoded.value } : { ok: false };
};

export const ISSUE_CONTROL_SCHEMA = IssueGrantInput;
export const REVOKE_CONTROL_SCHEMA = RevokeGrantInput;
