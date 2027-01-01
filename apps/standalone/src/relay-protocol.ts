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
