import { Option, Schema } from 'effect';
import {
  effortControlsProfile,
  RouteEfforts,
  type ModelProfile,
  type ModelRouteLimit,
  type RouteEffortOption,
} from '@compte-rendu/contracts';
import {
  CatalogModelId,
  MAX_CATALOG_MODELS,
  MAX_CATALOG_PAGES,
  CATALOG_TIMEOUT_MS,
  PUBLIC_USER_AGENT,
  readModelCatalogPage,
} from './model-catalog-wire';
import type { D1DatabaseLike } from './grants';
import { gatewayHeaders, gatewayUrl, type GatewayConfig } from './gateway';
import {
  sourceDefaultProfile,
  sourceProfiles,
  type RelayCatalogSource as Source,
} from './catalog-config';

const validId = Schema.is(CatalogModelId);

const effortsMatchProfile = (
  efforts: readonly RouteEffortOption[],
  profile: ModelProfile,
): boolean => efforts.every((option) => effortControlsProfile(option.controls) === profile);

const normalizedLimit = (limit: ModelRouteLimit): ModelRouteLimit => ({
  ...(limit.context === undefined ? {} : { context: limit.context }),
  ...(limit.output === undefined ? {} : { output: limit.output }),
});
export interface RelayCatalogSnapshot {
  readonly routes: readonly string[];
  readonly efforts: Readonly<Record<string, readonly RouteEffortOption[]>>;
  /** Opt-in detail read: the complete upstream record for each visible route. */
  readonly models?: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
  readonly lastAttemptAt: string | null;
  readonly lastSuccessAt: string | null;
  readonly rejected: number;
  readonly lastRefreshError: string | null;
}

interface RouteModel {
  readonly model: string;
  readonly profile: ModelProfile;
  readonly limit: ModelRouteLimit | null;
  readonly efforts: readonly RouteEffortOption[];
  /** Complete upstream entry, retained for the client-facing model boundary. */
  readonly metadata: Readonly<Record<string, unknown>> | null;
}

interface CatalogRead {
  readonly models: Record<string, RouteModel>;
  readonly rejected: number;
}

const readSource = async (
  source: Extract<Source, { prefix: string }>,
  gateway: GatewayConfig | null,
): Promise<CatalogRead> => {
  const headers: Record<string, string> = { accept: 'application/json' };
  let url: string;
  if ('discovery' in source) {
    if (gateway === null) throw new Error('Gateway unavailable');
    url = gatewayUrl(gateway, source.providerSlug, '/models');
    Object.assign(headers, gatewayHeaders(gateway, source.credentialAlias));
  } else {
    const target = new URL(source.url);
    if (
      target.protocol !== 'https:' ||
      target.username ||
      target.password ||
      target.search ||
      target.hash
    )
      throw new Error('invalid public catalog');
    url = target.href;
    headers['user-agent'] = PUBLIC_USER_AGENT;
  }

  const strip = 'discovery' in source ? source.stripModelPrefix : undefined;
  const models: Record<string, RouteModel> = {};
  const allowedProfiles = sourceProfiles(source);
  const preferredProfile = sourceDefaultProfile(source);
  // Legacy sources default to Chat.
  const qualified =
    source.profiles !== undefined || source.profile !== undefined || preferredProfile !== 'chat';
  let rejected = 0;
  const visited = new Set([url]);
  const signal = AbortSignal.timeout(CATALOG_TIMEOUT_MS);
  for (let page = 0; page < MAX_CATALOG_PAGES; page += 1) {
    const response = await fetch(url, { headers, redirect: 'manual', signal });
    const result = await readModelCatalogPage(response, url);
    rejected += result.rejected;
    const overrides = source.models;
    for (const entry of result.models) {
      const model = strip && entry.id.startsWith(strip) ? entry.id.slice(strip.length) : entry.id;
      const routeId = source.prefix + model;
      if (!validId(entry.id) || !validId(model) || !validId(routeId)) {
        rejected += 1;
        continue;
      }
      // An explicit no-tools capability always wins, including over an
      // operator default. Review profiles require local tools.
      if (entry.toolsSupported === false) continue;
      // An ID-only listing establishes visibility only. When an explicit
      // allowlist is configured, it is the trusted review-capability source:
      // discovered IDs not named there stay invisible.
      const override = overrides?.[routeId];
      if (overrides !== undefined && override === undefined) continue;
      const profile =
        override !== undefined
          ? override.profile
          : !qualified
            ? // Unqualified legacy sources keep their historical chat
              // default for every reviewable entry.
              'chat'
            : entry.profiles === null
              ? // An ID-only listing cannot verify a non-chat operation.
                // Qualified sources may still expose a chat default, but
                // Responses requires an explicit `models` override.
                preferredProfile === 'chat'
                ? 'chat'
                : undefined
              : (() => {
                  const supported = allowedProfiles.filter((candidate) =>
                    entry.profiles!.includes(candidate),
                  );
                  if (supported.length === 0) return undefined;
                  if (entry.recommended !== null && supported.includes(entry.recommended))
                    return entry.recommended;
                  if (supported.includes(preferredProfile)) return preferredProfile;
                  return supported[0];
                })();
      // A well-formed model that offers none of the configured protocols is
      // omitted rather than failing the source snapshot.
      if (profile === undefined) continue;
      const efforts = source.efforts?.[routeId] ?? [];
      // Declared controls must match the route's effective protocol.
      // Otherwise the source refresh fails instead of silently dropping the menu.
      if (!effortsMatchProfile(efforts, profile)) {
        rejected += 1;
        continue;
      }
      const limit = override?.limit ?? entry.limit;
      models[routeId] = {
        model,
        profile,
        limit,
        efforts,
        metadata: entry.metadata,
      };
    }
    if (result.next === null) return { models, rejected };
    if (visited.has(result.next)) throw new Error('catalog continuation loop');
    visited.add(result.next);
    url = result.next;
  }
  throw new Error('catalog pagination limit');
};

interface CandidateSource {
  key: string;
  provider: string;
  credential: string;
  aliases?: Record<string, string>;
  load(): Promise<CatalogRead>;
}

const sameRouteModel = (left: RouteModel, right: RouteModel): boolean =>
  left.model === right.model &&
  left.profile === right.profile &&
  JSON.stringify(left.efforts) === JSON.stringify(right.efforts);

function candidateSources(sources: readonly Source[], gateway: GatewayConfig | null) {
  const groups = new Map<string, CandidateSource>();
  const aliases = new Map<
    string,
    {
      readonly provider: string;
      readonly credential: string;
      readonly models: Record<string, string>;
      readonly resolved: Record<string, RouteModel>;
      invalid: boolean;
    }
  >();
  for (const source of sources) {
    const provider = source.providerSlug;
    const credential = source.credentialAlias;
    if (source.aliases && Object.keys(source.aliases).length) {
      const key = JSON.stringify(['aliases', provider, credential]);
      const group = aliases.get(key) ?? {
        provider,
        credential,
        models: {},
        resolved: {},
        invalid: false,
      };
      const overrides = source.models;
      for (const [id, model] of Object.entries(source.aliases)) {
        group.models[id] = model;
        const override = overrides?.[id];
        if (overrides !== undefined && override === undefined) continue;
        const resolved: RouteModel = {
          model,
          profile: override?.profile ?? sourceDefaultProfile(source),
          limit: override?.limit ?? null,
          efforts: source.efforts?.[id] ?? [],
          metadata: null,
        };
        if (!effortsMatchProfile(resolved.efforts, resolved.profile)) {
          group.invalid = true;
          continue;
        }
        const existing = group.resolved[id];
        if (existing !== undefined && !sameRouteModel(existing, resolved)) {
          // Two producing sources disagree about the same route's model or
          // profile. Fail this source refresh rather than letting
          // configuration order decide which descriptor wins.
          group.invalid = true;
          continue;
        }
        group.resolved[id] = resolved;
      }
      aliases.set(key, group);
      if (!groups.has(key)) {
        groups.set(key, {
          key,
          provider,
          credential,
          aliases: group.models,
          load: async () => {
            if (group.invalid) return { models: {}, rejected: 1 };
            return { models: { ...group.resolved }, rejected: 0 };
          },
        });
      }
    }
    if (!('prefix' in source)) continue;
    const key = JSON.stringify([
      provider,
      credential,
      source.prefix,
      'url' in source ? source.url : 'gateway',
    ]);
    groups.set(key, {
      key,
      provider,
      credential,
      async load() {
        return readSource(source, gateway);
      },
    });
  }
  return [...groups.values()];
}

// Both the picker and the budget count the same set, preferring discovered IDs
// when an alias refers to the same upstream model, credential and profile. The
// mutable limit and effort menu are deliberately excluded: changing either must
// not change alias visibility.
const active = `SELECT m.key AS id, m.value AS model, s.provider, s.credential,
  coalesce((SELECT p.value FROM json_each(s.route_profiles) p WHERE p.key=m.key), 'chat') AS profile,
  s.is_alias
  FROM catalog_sources s JOIN json_each(?) cfg ON cfg.key=s.source_key, json_each(s.models) m
  WHERE (s.is_alias=0 OR EXISTS (SELECT 1 FROM json_each(cfg.value) a WHERE a.key=m.key AND a.value=m.value))`;
const activeProfilesSql = "('chat', 'responses')";
// A historical route that no longer has an active profile is a permanent
// tombstone: it keeps its identity, stays hidden, and is never reused by a
// discovery candidate.
const eligible = `SELECT DISTINCT v.id FROM (
  SELECT c.id, c.is_alias, MIN(c.is_alias) OVER (PARTITION BY c.provider, c.credential, c.model, c.profile) AS preferred
  FROM candidates c
  WHERE NOT EXISTS (SELECT 1 FROM catalog_routes r
    WHERE r.route_id = c.id AND r.profile NOT IN ${activeProfilesSql})
) v`;
const visible = `${eligible} WHERE v.is_alias = v.preferred`;

// Every statement in the D1 batch observes this watermark. Advance it last so
// a slow fetch from an older cron invocation cannot undo a newer snapshot.
const fresh = '(SELECT last_attempt IS NULL OR last_attempt < ? FROM catalog_refresh WHERE id=1)';

export function createRelayCatalog(
  db: D1DatabaseLike,
  sources: readonly Source[],
  gateway?: GatewayConfig | null,
) {
  const groups = candidateSources(sources, gateway ?? null);
  const configured = JSON.stringify(
    Object.fromEntries(groups.map((group) => [group.key, group.aliases ?? null])),
  );
  return {
    async refresh(at: number) {
      const statements = [
        db
          .prepare(`DELETE FROM catalog_sources WHERE source_key NOT IN
        (SELECT key FROM json_each(?)) AND ${fresh}`)
          .bind(configured, at),
      ];
      for (const group of groups) {
        let models: Record<string, RouteModel> = {};
        let rejected = 0;
        let error: string | null = null;
        try {
          const result = await group.load();
          models = result.models;
          rejected =
            result.rejected +
            Object.entries(models).filter(([id, route]) => !validId(id) || !validId(route.model))
              .length;
          if (rejected) error = 'refresh failed';
        } catch {
          error = 'refresh failed';
        }
        const proposedModels = JSON.stringify(
          error
            ? {}
            : Object.fromEntries(Object.entries(models).map(([id, route]) => [id, route.model])),
        );
        const proposedProfiles = JSON.stringify(
          error
            ? {}
            : Object.fromEntries(Object.entries(models).map(([id, route]) => [id, route.profile])),
        );
        const proposedLimits = JSON.stringify(
          error
            ? {}
            : Object.fromEntries(
                Object.entries(models).flatMap(([id, route]) =>
                  route.limit === null ? [] : [[id, normalizedLimit(route.limit)]],
                ),
              ),
        );
        const proposedEfforts = JSON.stringify(
          error
            ? {}
            : Object.fromEntries(
                Object.entries(models).flatMap(([id, route]) =>
                  route.efforts.length === 0 ? [] : [[id, route.efforts]],
                ),
              ),
        );
        const proposedMetadata = JSON.stringify(
          error
            ? {}
            : Object.fromEntries(
                Object.entries(models).flatMap(([id, route]) =>
                  route.metadata === null ? [] : [[id, route.metadata]],
                ),
              ),
        );
        const { key, provider, credential } = group;
        const alias = Number(group.aliases !== undefined);
        statements.push(
          db
            .prepare(`WITH candidates AS (
              ${active} AND s.source_key <> ?
              UNION ALL SELECT m.key, m.value, ?, ?, coalesce(p.value,'chat'), ?
                FROM json_each(?) m LEFT JOIN json_each(?) p ON p.key=m.key
            )
            INSERT INTO catalog_sources(source_key, provider, credential, is_alias, rejected, error)
            SELECT ?, ?, ?, ?, ?, CASE
              WHEN ? IS NOT NULL THEN ?
              WHEN EXISTS (SELECT 1 FROM json_each(?) m
                LEFT JOIN json_each(?) p ON p.key=m.key
                JOIN catalog_routes r ON r.route_id=m.key AND r.profile IN ${activeProfilesSql}
                WHERE r.upstream_model IS NOT m.value
                  OR r.provider_slug IS NOT ?
                  OR r.credential_alias IS NOT ?
                  OR r.profile IS NOT coalesce(p.value,'chat'))
                THEN 'route mapping conflict'
              WHEN (SELECT COUNT(*) FROM (${visible})) > ? THEN 'catalog limit reached'
            END WHERE ${fresh}
            ON CONFLICT(source_key) DO UPDATE SET rejected=excluded.rejected,error=excluded.error`)
            .bind(
              configured,
              key,
              provider,
              credential,
              alias,
              proposedModels,
              proposedProfiles,
              key,
              provider,
              credential,
              alias,
              rejected,
              error,
              error,
              proposedModels,
              proposedProfiles,
              provider,
              credential,
              MAX_CATALOG_MODELS,
              at,
            ),
          db
            .prepare(
              `UPDATE catalog_sources SET models=?, route_profiles=?, route_limits=? WHERE source_key=? AND error IS NULL AND ${fresh}`,
            )
            .bind(proposedModels, proposedProfiles, proposedLimits, key, at),
          // Route identity stays immutable; the model description, limits and
          // effort menu are ordinary refreshable metadata. The INSERT's own
          // source/fresh guard covers both first insertion and refresh.
          db
            .prepare(`INSERT INTO catalog_routes(route_id, upstream_model, provider_slug, credential_alias, profile, limit_json, efforts_json, metadata_json)
            SELECT m.key, m.value, s.provider, s.credential,
              coalesce((SELECT p.value FROM json_each(s.route_profiles) p WHERE p.key=m.key), 'chat'),
              (SELECT l.value FROM json_each(s.route_limits) l WHERE l.key=m.key),
              coalesce((SELECT e.value FROM json_each(?) e WHERE e.key=m.key), '[]'),
              (SELECT x.value FROM json_each(?) x WHERE x.key=m.key)
            FROM catalog_sources s,json_each(s.models) m
            WHERE s.source_key=? AND s.error IS NULL AND ${fresh}
            ON CONFLICT(route_id) DO UPDATE SET
              limit_json = excluded.limit_json,
              metadata_json = coalesce(excluded.metadata_json, catalog_routes.metadata_json),
              efforts_json = excluded.efforts_json`)
            .bind(proposedEfforts, proposedMetadata, key, at),
        );
      }
      statements.push(
        db
          .prepare(`UPDATE catalog_refresh SET last_attempt=?,
        rejected=coalesce((SELECT sum(rejected) FROM catalog_sources),0),
        error=(SELECT error FROM catalog_sources WHERE error IS NOT NULL ORDER BY source_key LIMIT 1),
        last_complete=CASE WHEN NOT EXISTS(SELECT 1 FROM catalog_sources WHERE error IS NOT NULL) THEN ? ELSE last_complete END
        WHERE id=1 AND ${fresh}`)
          .bind(at, at, at),
      );
      await db.batch(statements);
    },
    async get(
      options: {
        readonly includeAliases?: boolean;
        readonly includeModels?: boolean;
        readonly models?: boolean;
      } = {},
    ): Promise<RelayCatalogSnapshot> {
      const includeModels = options.includeModels ?? options.models ?? false;
      const membership = options.includeAliases ? eligible : visible;
      const meta = await db
        .prepare(`WITH candidates AS (${active})
        SELECT (SELECT json_group_array(id) FROM (${membership} ORDER BY id)) AS routes,
          (SELECT json_group_object(v.id, json(coalesce(r.efforts_json, '[]')))
            FROM (${membership}) v LEFT JOIN catalog_routes r ON r.route_id = v.id
            WHERE coalesce(r.efforts_json, '[]') <> '[]') AS efforts,
          EXISTS (SELECT 1 FROM catalog_sources JOIN json_each(?) cfg ON cfg.key=source_key) AS initialized,
          last_attempt,last_complete,rejected,error FROM catalog_refresh WHERE id=1`)
        .bind(configured, configured)
        .first<{
          routes: string;
          efforts: string | null;
          initialized: number;
          last_attempt: number | null;
          last_complete: number | null;
          rejected: number;
          error: string | null;
        }>();
      if (!meta) throw new Error('catalog unavailable');
      if (!meta.initialized)
        return {
          routes: [],
          efforts: {},
          ...(includeModels ? { models: {} } : {}),
          lastAttemptAt: null,
          lastSuccessAt: null,
          rejected: 0,
          lastRefreshError: null,
        };
      const decodeEfforts = Schema.decodeUnknownOption(Schema.fromJsonString(RouteEfforts));
      const decodedEfforts = decodeEfforts(meta.efforts ?? '{}');
      const routes = Schema.decodeUnknownSync(Schema.fromJsonString(Schema.Array(Schema.String)))(
        meta.routes,
      );
      let models: Record<string, Readonly<Record<string, unknown>>> | undefined;
      if (includeModels) {
        const rows = await db
          .prepare(`WITH candidates AS (${active})
          SELECT v.id AS routeId, r.metadata_json AS metadataJson
          FROM (${membership}) v JOIN catalog_routes r ON r.route_id = v.id
          WHERE r.metadata_json IS NOT NULL`)
          .bind(configured)
          .all<{ readonly routeId: string; readonly metadataJson: string }>();
        models = {};
        for (const row of rows.results) {
          try {
            const parsed: unknown = JSON.parse(row.metadataJson);
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed))
              models[row.routeId] = parsed as Readonly<Record<string, unknown>>;
          } catch {
            // A malformed retained record is not a catalog-authorization gate.
          }
        }
      }
      return {
        routes,
        efforts: Option.isSome(decodedEfforts) ? decodedEfforts.value : {},
        ...(models === undefined ? {} : { models }),
        lastAttemptAt:
          meta.last_attempt === null ? null : new Date(meta.last_attempt).toISOString(),
        lastSuccessAt:
          meta.last_complete === null ? null : new Date(meta.last_complete).toISOString(),
        rejected: meta.rejected,
        lastRefreshError: meta.error,
      };
    },
  };
}
