import { canonicalDashboardOrigin } from '@compte-rendu/contracts';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { noStore, readCookie } from './auth';

export interface AccessEnv {
  readonly DASHBOARD_ORIGIN?: string;
  readonly CLOUDFLARE_ACCESS_TEAM_DOMAIN?: string;
  readonly CLOUDFLARE_ACCESS_AUD?: string;
}

const deny = (status: number) =>
  new Response(null, { status, headers: { 'cache-control': 'no-store' } });

export interface AccessDependencies {
  readonly accessKey?: JWTVerifyGetKey;
}

let jwks: { issuer: string; keys: JWTVerifyGetKey } | undefined;
function accessKeys(issuer: string) {
  if (jwks?.issuer !== issuer)
    jwks = { issuer, keys: createRemoteJWKSet(new URL(issuer + '/cdn-cgi/access/certs')) };
  return jwks.keys;
}

const machinePaths = new Set([
  '/webhooks/gitea',
  '/runner-claim',
  '/runner-callback',
  '/runner-evidence',
  '/runner-progress',
  '/runner-llm/issue-v2',
  '/runner-llm/revoke',
  '/runner-llm/usage',
]);

export async function privateDashboard(
  request: Request,
  env: AccessEnv,
  dependencies: AccessDependencies,
) {
  const url = new URL(request.url);
  const path = url.pathname;
  if (path === '/runner-claim' && request.method === 'HEAD') return;
  if (request.method === 'POST' && machinePaths.has(path)) return;
  if (request.method === 'HEAD' && path.startsWith('/api/')) return deny(405);
  if (
    !['GET', 'HEAD'].includes(request.method) ||
    /^\/(auth|webhooks|runner-)/.test(path) ||
    (path.startsWith('/api/') &&
      !/^\/api\/(dashboard|dashboard-config|session|jobs(\/[^/]+)?)$/.test(path))
  )
    return deny(404);
  const origin = canonicalDashboardOrigin(env.DASHBOARD_ORIGIN);
  const domain = env.CLOUDFLARE_ACCESS_TEAM_DOMAIN?.trim().replace(/^https:\/\//i, '');
  const issuer = canonicalDashboardOrigin('https://' + domain);
  const audience = env.CLOUDFLARE_ACCESS_AUD?.trim();
  if (!origin || !issuer?.endsWith('.cloudflareaccess.com') || !audience) return deny(503);
  if (url.origin !== origin) return deny(403);
  const token =
    request.headers.get('Cf-Access-Jwt-Assertion') ?? readCookie(request, 'CF_Authorization');
  if (!token) return deny(401);
  try {
    const { payload } = await jwtVerify(token, dependencies.accessKey ?? accessKeys(issuer), {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    });
    if (path === '/api/session') {
      const login = (typeof payload.email === 'string' && payload.email) || payload.sub || 'Access';
      return noStore(200, { signedIn: true, account: { login }, operator: false });
    }
  } catch {
    return deny(401);
  }
}
