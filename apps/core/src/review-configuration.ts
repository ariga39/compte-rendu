import { Effect, Option, Schema } from 'effect';
import {
  ArchitectRoundThreshold,
  DEFAULT_ARCHITECT_ROUND_THRESHOLD,
  FrozenRouteEffort,
  ReviewModelSelection,
  readBoundedRequestBody,
  verifyBearerToken,
  type RouteEffortOption,
} from '@compte-rendu/contracts';
import type { CoreWorkerEnv } from './core-worker';
import type { D1DatabaseLike } from './review-state-store';

interface ConfigurationRow {
  readonly revision: number;
  readonly selection: string | null;
  readonly effort_snapshot?: string | null;
  readonly runner_concurrency?: number | null;
  readonly architect_round_threshold?: number | null;
}

interface ConcurrencyRow {
  readonly runner_concurrency: number | null;
}

const response = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { 'cache-control': 'no-store' } });

type CatalogReader = {
  catalog(): Promise<{
    readonly routes: readonly string[];
    readonly efforts?: Readonly<Record<string, readonly RouteEffortOption[]>>;
  }>;
};

const configuredRoutes = (selection: ReviewModelSelection): string[] => [
  ...new Set([...selection.reviewers, selection.synthesis]),
];

// A single reviewer returns directly and never calls the synthesis route, so
// only multi-reviewer jobs freeze or grant the synthesis route.
const executionRoutes = (selection: ReviewModelSelection): string[] =>
  selection.reviewers.length > 1 ? configuredRoutes(selection) : [selection.reviewers[0]!];

// Matches the predecessor TOML contract: any positive safe integer. Hardware
// safety remains an operator sizing decision, not a product-enforced cap.
const DesiredRunnerConcurrency = Schema.Int.check(Schema.isGreaterThan(0));

const ConfigurationInput = Schema.fromJsonString(
  Schema.Struct({
    revision: Schema.Natural,
    // Omitted preserves the installed selection and effort snapshot. This is
    // how a concurrency-only change avoids relay and effort re-resolution.
    selection: Schema.optional(Schema.NullOr(ReviewModelSelection)),
    // Omitted preserves the stored override. Explicit null clears it so each
    // Runner returns to its RUNNER_CONCURRENCY startup fallback.
    concurrency: Schema.optional(Schema.NullOr(DesiredRunnerConcurrency)),
    // Omitted preserves the stored threshold.
    architectRoundThreshold: Schema.optional(ArchitectRoundThreshold),
  }),
);

export type DesiredRunnerConcurrencyState =
  | { readonly kind: 'value'; readonly value: number }
  | { readonly kind: 'default' }
  | { readonly kind: 'unavailable' };

/**
 * Reads the deployment's desired Runner concurrency without claiming work.
 * A successful NULL read is an explicit default; a failed read is unavailable
 * so a Runner does not mistake a transient D1 problem for an operator clear.
 */
export const readDesiredRunnerConcurrency = async (
  database: D1DatabaseLike,
): Promise<DesiredRunnerConcurrencyState> => {
  try {
    const row = await database
      .prepare('SELECT runner_concurrency FROM review_configuration WHERE id = 1')
      .first<ConcurrencyRow>();
    if (row === null) return { kind: 'unavailable' };
    if (row.runner_concurrency == null) return { kind: 'default' };
    const decoded = Schema.decodeUnknownOption(DesiredRunnerConcurrency)(row.runner_concurrency);
    return Option.isSome(decoded)
      ? { kind: 'value', value: decoded.value }
      : { kind: 'unavailable' };
  } catch {
    return { kind: 'unavailable' };
  }
};

const concurrencyOf = (row: ConfigurationRow): number | null => row.runner_concurrency ?? null;

const thresholdOf = (row: ConfigurationRow): number =>
  row.architect_round_threshold ?? DEFAULT_ARCHITECT_ROUND_THRESHOLD;

const buildSnapshot = (input: {
  readonly selection: ReviewModelSelection;
  readonly catalog: {
    readonly routes: readonly string[];
    readonly efforts?: Readonly<Record<string, readonly RouteEffortOption[]>>;
  };
}): readonly FrozenRouteEffort[] | undefined => {
  const routes = executionRoutes(input.selection);
  const configured = configuredRoutes(input.selection);
  const requested = input.selection.efforts ?? {};
  if (Object.keys(requested).some((route) => !configured.includes(route))) return undefined;
  const allowed = new Set(input.catalog.routes);
  if (routes.some((route) => !allowed.has(route))) return undefined;
  const snapshot: FrozenRouteEffort[] = [];
  for (const routeId of routes) {
    const name = requested[routeId];
    if (name === undefined) continue;
    const option = input.catalog.efforts?.[routeId]?.find((entry) => entry.name === name);
    if (option === undefined) return undefined;
    snapshot.push({ routeId, name, controls: option.controls });
  }
  return snapshot;
};

const readConfiguration = async (database: D1DatabaseLike) =>
  database
    .prepare(
      `SELECT revision, selection, effort_snapshot, runner_concurrency, architect_round_threshold
       FROM review_configuration WHERE id = 1`,
    )
    .first<ConfigurationRow>();

const decodeStoredSelection = (raw: string | null): ReviewModelSelection | null | undefined => {
  if (raw === null) return null;
  const decoded = Schema.decodeUnknownOption(Schema.fromJsonString(ReviewModelSelection), {
    onExcessProperty: 'error',
  })(raw);
  return Option.isSome(decoded) ? decoded.value : undefined;
};

export const refreshReviewCatalog = (
  database: D1DatabaseLike,
  relay: CoreWorkerEnv['INFERENCE_RELAY'],
  scheduledTime: number,
) =>
  Effect.gen(function* () {
    if (!relay) return;
    yield* Effect.tryPromise(() => relay.refreshCatalog(scheduledTime));
    const row = yield* Effect.tryPromise(() => readConfiguration(database));
    if (!row) return;
    const selection = decodeStoredSelection(row.selection);
    if (!selection) return;
    const catalog = yield* Effect.tryPromise(() => relay.catalog({ includeAliases: true }));
    const at = new Date(scheduledTime).toISOString();
    if (
      catalog.lastSuccessAt !== at ||
      catalog.lastAttemptAt !== at ||
      catalog.lastRefreshError !== null
    )
      return;

    const available = new Set(catalog.routes);
    const reviewers = selection.reviewers.filter((route) => available.has(route));
    const first = reviewers[0];
    if (!first) return;
    const synthesis = available.has(selection.synthesis) ? selection.synthesis : first;
    if (reviewers.length === selection.reviewers.length && synthesis === selection.synthesis)
      return;
    const next = { reviewers, synthesis };
    const routes = executionRoutes(next);
    const efforts = Object.fromEntries(
      Object.entries(selection.efforts ?? {}).filter(([id]) => available.has(id)),
    );
    const snapshot = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Array(FrozenRouteEffort)),
    )(row.effort_snapshot ?? '[]');
    yield* Effect.tryPromise(() =>
      database
        .prepare(
          `UPDATE review_configuration SET revision = revision + 1, selection = ?, effort_snapshot = ?
           WHERE id = 1 AND revision = ?`,
        )
        .bind(
          JSON.stringify(Object.keys(efforts).length ? { ...next, efforts } : next),
          JSON.stringify(snapshot.filter(({ routeId }) => routes.includes(routeId))),
          row.revision,
        )
        .run(),
    );
  });

export const handleReviewConfiguration = (
  request: Request,
  database: D1DatabaseLike,
  operatorToken: string | undefined,
  relay?: CatalogReader,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    const authorized = yield* Effect.promise(() =>
      verifyBearerToken(request.headers.get('authorization'), operatorToken),
    );
    if (!authorized) return response({ error: 'unauthorized' }, 401);
    return yield* applyReviewConfiguration(request, database, relay);
  });

export const applyReviewConfiguration = (
  request: Request,
  database: D1DatabaseLike,
  relay?: CatalogReader,
): Effect.Effect<Response> =>
  Effect.gen(function* () {
    if (request.method === 'GET') {
      const row = yield* Effect.tryPromise(() => readConfiguration(database));
      if (row === null) return response({ error: 'configuration unavailable' }, 503);
      const selection = decodeStoredSelection(row.selection);
      if (selection === undefined) return response({ error: 'configuration unavailable' }, 503);
      return response({
        revision: row.revision,
        selection,
        concurrency: concurrencyOf(row),
        architectRoundThreshold: thresholdOf(row),
      });
    }
    if (request.method !== 'PUT') return response({ error: 'method not allowed' }, 405);
    const body = yield* Effect.tryPromise(() => readBoundedRequestBody(request, 16 * 1024));
    if (body.kind === 'too-large') return response({ error: 'configuration too large' }, 413);
    const configuration = Schema.decodeUnknownOption(ConfigurationInput, {
      onExcessProperty: 'error',
    })(body.text);
    if (Option.isNone(configuration)) return response({ error: 'invalid configuration' }, 400);
    const selectionInput = configuration.value.selection;
    const concurrency = configuration.value.concurrency;
    const architectRoundThreshold = configuration.value.architectRoundThreshold;
    if (
      selectionInput === undefined &&
      concurrency === undefined &&
      architectRoundThreshold === undefined
    )
      return response({ error: 'invalid configuration' }, 400);
    let snapshot: readonly FrozenRouteEffort[] | null = null;
    if (selectionInput !== undefined && selectionInput !== null) {
      if (!relay) return response({ error: 'catalog unavailable' }, 503);
      const catalog = yield* Effect.tryPromise(() => relay.catalog());
      const built = buildSnapshot({ selection: selectionInput, catalog });
      if (built === undefined) return response({ error: 'model effort unavailable' }, 400);
      snapshot = built;
    }
    const selectionProvided = selectionInput === undefined ? 0 : 1;
    const selectionValue =
      selectionInput === undefined || selectionInput === null
        ? null
        : JSON.stringify(selectionInput);
    const concurrencyProvided = concurrency === undefined ? 0 : 1;
    const thresholdProvided = architectRoundThreshold === undefined ? 0 : 1;
    // One revision CAS for every combination. Omitted columns are preserved in
    // place, so a threshold-only update never re-reads or rewrites the
    // selection, frozen effort snapshot or concurrency.
    const row = yield* Effect.tryPromise(() =>
      database
        .prepare(
          `UPDATE review_configuration
           SET revision = revision + 1,
               selection = CASE WHEN ? THEN ? ELSE selection END,
               effort_snapshot = CASE WHEN ? THEN ? ELSE effort_snapshot END,
               runner_concurrency = CASE WHEN ? THEN ? ELSE runner_concurrency END,
               architect_round_threshold = CASE WHEN ? THEN ? ELSE architect_round_threshold END
           WHERE id = 1 AND revision = ?
           RETURNING revision, selection, runner_concurrency, architect_round_threshold`,
        )
        .bind(
          selectionProvided,
          selectionValue,
          selectionProvided,
          snapshot === null ? null : JSON.stringify(snapshot),
          concurrencyProvided,
          concurrency === undefined ? null : concurrency,
          thresholdProvided,
          architectRoundThreshold === undefined ? null : architectRoundThreshold,
          configuration.value.revision,
        )
        .first<ConfigurationRow>(),
    );
    if (row === null)
      return response({ error: 'configuration changed; reload before saving' }, 409);
    const storedSelection = decodeStoredSelection(row.selection);
    if (storedSelection === undefined) return response({ error: 'configuration unavailable' }, 503);
    return response({
      revision: row.revision,
      selection: storedSelection,
      concurrency: concurrencyOf(row),
      architectRoundThreshold: thresholdOf(row),
    });
  }).pipe(
    Effect.catch(() => Effect.succeed(response({ error: 'configuration unavailable' }, 503))),
  );
