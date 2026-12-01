import type { ModelProfile } from '@compte-rendu/contracts';

const PREFIX = '/v1/routes/';

const protocolSuffixes = [
  ['/chat/completions', 'chat'],
  ['/responses', 'responses'],
] as const satisfies ReadonlyArray<readonly [string, ModelProfile]>;

export type RouteRequest = {
  readonly routeId: string;
  readonly profile: ModelProfile;
};

// Route IDs may contain `/`, so the route is the whole middle segment between
// the fixed prefix and protocol suffix. Standalone `.`/`..` segments are
// rejected when a route ID is created or selected: URL normalisation happens
// before `pathname` is available, so checking it here would miss them.
export const routeForRequest = (url: URL): RouteRequest | null => {
  const pathname = url.pathname;
  if (!pathname.startsWith(PREFIX)) return null;
  for (const [suffix, profile] of protocolSuffixes) {
    if (!pathname.endsWith(suffix)) continue;
    const routeId = pathname.slice(PREFIX.length, -suffix.length);
    if (routeId.length === 0) return null;
    return { routeId, profile };
  }
  return null;
};
