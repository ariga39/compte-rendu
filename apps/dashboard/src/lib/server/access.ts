import { canonicalDashboardOrigin } from '@compte-rendu/contracts';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { readCookie } from './auth';

export interface AccessEnv {
  readonly DASHBOARD_ORIGIN?: string;
  readonly CLOUDFLARE_ACCESS_TEAM_DOMAIN?: string;
  readonly CLOUDFLARE_ACCESS_AUD?: string;
}

export interface AccessDependencies {
  readonly accessKey?: JWTVerifyGetKey;
}

let jwks: { issuer: string; keys: JWTVerifyGetKey } | undefined;
function accessKeys(issuer: string) {
  if (jwks?.issuer !== issuer)
    jwks = { issuer, keys: createRemoteJWKSet(new URL(issuer + '/cdn-cgi/access/certs')) };
  return jwks.keys;
}

export async function accessLogin(
  request: Request,
  env: AccessEnv,
  dependencies: AccessDependencies,
) {
  const origin = canonicalDashboardOrigin(env.DASHBOARD_ORIGIN);
  const domain = env.CLOUDFLARE_ACCESS_TEAM_DOMAIN?.trim().replace(/^https:\/\//i, '');
  const audience = env.CLOUDFLARE_ACCESS_AUD?.trim();
  if (
    !origin ||
    new URL(request.url).origin !== origin ||
    !domain ||
    !/^[a-z0-9-]+\.cloudflareaccess\.com$/i.test(domain) ||
    !audience
  )
    return;
  const issuer = 'https://' + domain.toLowerCase();
  const token =
    request.headers.get('Cf-Access-Jwt-Assertion') ?? readCookie(request, 'CF_Authorization');
  if (!token) return;
  try {
    const { payload } = await jwtVerify(token, dependencies.accessKey ?? accessKeys(issuer), {
      issuer,
      audience,
      algorithms: ['RS256'],
      requiredClaims: ['exp'],
    });
    return (typeof payload.email === 'string' && payload.email) || payload.sub || 'Access';
  } catch {
    return;
  }
}
