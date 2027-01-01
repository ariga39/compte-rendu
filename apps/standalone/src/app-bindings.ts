import { request as httpsRequest } from 'node:https';
import { isIP } from 'node:net';
import { Readable } from 'node:stream';

export interface FixedHttpsBinding {
  fetch(input: RequestInfo | URL, init?: RequestInit): Promise<Response>;
}

export interface RunnerJobBinding {
  fetch(request: Request): Response | Promise<Response>;
}

export interface GiteaBindingOptions {
  readonly ca?: string | Buffer;
}

export interface RunnerBindingOptions {
  readonly ca: string;
  readonly cert: string;
  readonly key: string;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const requestHeaders = (request: Request): Record<string, string> => {
  const headers: Record<string, string> = {};
  request.headers.forEach((value, name) => {
    const lower = name.toLowerCase();
    if (lower === 'host' || HOP_BY_HOP.has(lower)) return;
    headers[lower] = value;
  });
  return headers;
};

const responseHeaders = (rawHeaders: readonly string[]): Headers => {
  const headers = new Headers();
  for (let index = 0; index < rawHeaders.length; index += 2) {
    const name = rawHeaders[index]!;
    const value = rawHeaders[index + 1]!;
    const lower = name.toLowerCase();
    if (HOP_BY_HOP.has(lower) || lower === 'content-length') continue;
    try {
      headers.append(name, value);
    } catch {
      // Ignore headers the Fetch implementation refuses to represent.
    }
  }
  return headers;
};

const sendFixedHttps =
  (tls: { ca?: string | Buffer; cert?: string; key?: string; servername?: string }) =>
  (request: Request, target: URL): Promise<Response> =>
    new Promise<Response>((resolve, reject) => {
      if (request.signal.aborted) {
        reject(request.signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      let settled = false;
      let outgoing: ReturnType<typeof httpsRequest> | undefined;
      let incoming: import('node:http').IncomingMessage | undefined;
      let cleanup = () => {
        request.signal.removeEventListener('abort', onAbort);
      };
      const fail = (error: Error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      };
      const destroyAll = (reason: unknown) => {
        outgoing?.destroy(reason instanceof Error ? reason : undefined);
        incoming?.destroy(reason instanceof Error ? reason : undefined);
      };
      const onAbort = () => {
        const reason = request.signal.reason ?? new DOMException('Aborted', 'AbortError');
        if (!settled) {
          fail(reason instanceof Error ? reason : new Error('Fixed HTTPS binding request aborted'));
        }
        destroyAll(reason);
      };
      outgoing = httpsRequest(
        {
          hostname: target.hostname,
          port: target.port || 443,
          path: target.pathname + target.search,
          method: request.method,
          headers: requestHeaders(request),
          ...(tls.ca === undefined ? {} : { ca: tls.ca }),
          ...(tls.cert === undefined ? {} : { cert: tls.cert }),
          ...(tls.key === undefined ? {} : { key: tls.key }),
          ...(tls.servername === undefined ? {} : { servername: tls.servername }),
          rejectUnauthorized: true,
        },
        (response) => {
          incoming = response;
          if (settled) {
            response.destroy();
            return;
          }
          settled = true;
          const status = response.statusCode;
          if (status === undefined) {
            cleanup();
            response.resume();
            reject(new Error('Fixed HTTPS binding returned no status'));
            return;
          }
          const headers = responseHeaders(response.rawHeaders);
          const hasNoBody = request.method === 'HEAD' || status === 204 || status === 304;
          response.once('close', () => {
            cleanup();
          });
          if (hasNoBody) {
            response.resume();
            try {
              resolve(new Response(null, { status, headers }));
            } catch {
              response.destroy();
              reject(new Error('Fixed HTTPS binding response was invalid'));
            }
            return;
          }
          let ended = false;
          const body = new ReadableStream<Uint8Array>({
            start(controller) {
              const onData = (chunk: Buffer | string) => {
                if (ended) return;
                const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
                controller.enqueue(
                  new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength),
                );
                if (controller.desiredSize !== null && controller.desiredSize <= 0) {
                  response.pause();
                }
              };
              const onEnd = () => {
                if (ended) return;
                ended = true;
                response.off('data', onData);
                response.off('error', onError);
                cleanup();
                controller.close();
              };
              const onError = (error: Error) => {
                if (ended) return;
                ended = true;
                response.off('data', onData);
                response.off('error', onError);
                cleanup();
                controller.error(error);
              };
              response.on('data', onData);
              response.on('end', onEnd);
              response.on('error', onError);
              response.on('aborted', () =>
                onError(new Error('Fixed HTTPS binding response aborted')),
              );
            },
            pull() {
              response.resume();
            },
            cancel() {
              ended = true;
              cleanup();
              response.destroy();
            },
          });
          try {
            resolve(new Response(body, { status, headers }));
          } catch {
            cleanup();
            response.destroy();
            reject(new Error('Fixed HTTPS binding response was invalid'));
          }
        },
      );
      request.signal.addEventListener('abort', onAbort, { once: true });
      outgoing.on('error', () => {
        if (!settled) fail(new Error('Fixed HTTPS binding request failed'));
        else incoming?.destroy();
      });
      if (request.body === null) {
        outgoing.end();
        return;
      }
      const body = Readable.fromWeb(
        request.body as unknown as Parameters<typeof Readable.fromWeb>[0],
      );
      body.on('error', () => {
        const error = new Error('Fixed HTTPS binding request body failed');
        if (!settled) fail(error);
        destroyAll(error);
      });
      body.pipe(outgoing);
    });

const parseFixedOrigin = (origin: string, name: string): URL => {
  let url: URL;
  try {
    url = new URL(origin);
  } catch {
    throw new Error(`${name} must be an HTTPS origin`);
  }
  if (
    url.protocol !== 'https:' ||
    url.username !== '' ||
    url.password !== '' ||
    url.search !== '' ||
    url.hash !== '' ||
    url.hostname === ''
  ) {
    throw new Error(`${name} must be an HTTPS origin`);
  }
  return url;
};

export const createGiteaBinding = (
  baseUrl: string,
  options: GiteaBindingOptions = {},
): FixedHttpsBinding => {
  const fixed = parseFixedOrigin(baseUrl, 'Gitea base URL');
  const basePath = fixed.pathname.replace(/\/+$/, '');
  const send = sendFixedHttps({
    ...(options.ca === undefined ? {} : { ca: options.ca }),
    ...(isIP(fixed.hostname) === 0 ? { servername: fixed.hostname } : {}),
  });
  return {
    async fetch(input, init) {
      const request = new Request(input, init);
      const target = new URL(request.url);
      if (
        target.origin !== fixed.origin ||
        target.username !== '' ||
        target.password !== '' ||
        (basePath !== '' &&
          target.pathname !== basePath &&
          !target.pathname.startsWith(basePath + '/'))
      ) {
        throw new Error('Gitea binding request is outside the fixed HTTPS origin');
      }
      return send(request, target);
    },
  };
};

const RUNNER_JOB_URL = /^http:\/\/runner\.internal\/jobs\/([A-Za-z0-9._~-]+)$/;

export const createRunnerBinding = (
  runnerOrigin: string,
  options: RunnerBindingOptions,
): RunnerJobBinding => {
  const fixed = parseFixedOrigin(runnerOrigin, 'Runner origin');
  if (fixed.pathname !== '/' || fixed.hostname === '') {
    throw new Error('Runner origin must be an HTTPS origin without a path');
  }
  const send = sendFixedHttps({
    ca: options.ca,
    cert: options.cert,
    key: options.key,
    ...(isIP(fixed.hostname) === 0 ? { servername: fixed.hostname } : {}),
  });
  return {
    async fetch(request) {
      const match = request.method === 'DELETE' ? RUNNER_JOB_URL.exec(request.url) : null;
      const jobId = match?.[1];
      if (jobId === undefined || jobId === '.' || jobId === '..') {
        throw new Error('Runner binding only accepts logical job deletion requests');
      }
      const target = new URL(`/jobs/${jobId}`, fixed.origin);
      return send(request, target);
    },
  };
};
