import type { Handle, HandleFetch } from '@sveltejs/kit/hooks';

type InternalRead = (request: Request) => Promise<Response>;
type ReadContext = { getStore(): InternalRead | undefined };

const contextSymbol = Symbol.for('compte-rendu.context');

const readFromContext = (): InternalRead | undefined => {
  const context = (globalThis as unknown as Record<PropertyKey, unknown>)[contextSymbol] as
    | ReadContext
    | undefined;
  const read = context?.getStore?.();
  return typeof read === 'function' ? read : undefined;
};

const internalReadRequest = (url: URL, request: Request): Request =>
  new Request(url, {
    method: 'GET',
    headers: { accept: request.headers.get('accept') ?? 'application/json' },
  });

export const handle: Handle = async ({ event, resolve }) => {
  const response = await resolve(event);
  response.headers.set('cache-control', 'no-store');
  return response;
};

export const handleFetch: HandleFetch = ({ event, request, fetch }) => {
  const url = new URL(request.url);
  if (
    request.method === 'GET' &&
    url.origin === event.url.origin &&
    url.pathname.startsWith('/api/')
  ) {
    const read = readFromContext();
    if (!read) {
      return new Response(null, {
        status: 503,
        headers: { 'cache-control': 'no-store' },
      });
    }
    return read(internalReadRequest(url, request));
  }
  return fetch(request);
};
