import { building } from '$app/environment';
import { env, waitUntil } from 'cloudflare:workers';
import type { Handle, HandleFetch } from '@sveltejs/kit/hooks';
import { createApplication } from '#lib/server/application.ts';

export const handle: Handle = async ({ event, resolve }) => {
  if (building) return resolve(event);
  const response = await createApplication(env).handle(event.request, { waitUntil });
  if (response) return response;
  const resolved = await resolve(event);
  resolved.headers.set('cache-control', 'no-store');
  return resolved;
};

export const handleFetch: HandleFetch = ({ event, request, fetch }) => {
  const assertion = event.request.headers.get('Cf-Access-Jwt-Assertion');
  if (assertion && new URL(request.url).origin === event.url.origin)
    request.headers.set('Cf-Access-Jwt-Assertion', assertion);
  return fetch(request);
};
