import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { createServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { createSecureContext, type TLSSocket } from 'node:tls';
import {
  createApplication as defaultCreateApplication,
  runApplicationScheduled as defaultRunApplicationScheduled,
  type ApplicationDependencies,
  type ApplicationEnv,
} from '../../dashboard/src/lib/server/application';
import { canonicalDashboardOrigin } from '../../../packages/contracts/src/dashboard-origin';
import { MAX_WEBHOOK_BYTES } from '../../../packages/contracts/src/index';
import {
  authenticateBasic,
  createAuthRateLimiter,
  createRequestRateLimiter,
  type AuthRateLimiterOptions,
  type RequestRateLimiterOptions,
} from './app-auth';
import type { ReaderCredential } from './app-config';

export type InternalRead = (request: Request) => Promise<Response>;
export type DashboardHandler = (
  request: IncomingMessage,
  response: ServerResponse,
  next?: (error?: unknown) => void,
) => unknown;

export type StandaloneApplication = {
  handle(
    request: Request,
    context?: { waitUntil(task: Promise<unknown>): void },
  ): Promise<Response | null>;
};

export type ApplicationFactory = (
  env: ApplicationEnv,
  dependencies: ApplicationDependencies,
) => StandaloneApplication;

export type ScheduledTask = (
  controller: { scheduledTime: number },
  env: ApplicationEnv,
) => Promise<void>;

export interface StandaloneServerOptions {
  readonly env: ApplicationEnv;
  readonly dashboardOrigin: string;
  readonly tls: { readonly cert: string; readonly key: string };
  readonly readers: ReadonlyMap<string, ReaderCredential>;
  readonly dashboardHandler: DashboardHandler;
  readonly createApplication?: ApplicationFactory;
  readonly runScheduled?: ScheduledTask;
  readonly rateLimit?: AuthRateLimiterOptions;
  readonly webhookRateLimit?: RequestRateLimiterOptions;
  readonly logger?: (event: Record<string, unknown>) => void;
  readonly startScheduler?: boolean;
}

export interface StandaloneServer {
  readonly server: ReturnType<typeof createServer>;
  listen(options?: { readonly host?: string; readonly port?: number }): Promise<AddressInfo>;
  drain(timeoutMs?: number): Promise<{ readonly drained: boolean }>;
  scheduledNow(): Promise<void>;
}

const READ_CONTEXT_SYMBOL = Symbol.for('compte-rendu.context');
const DEFAULT_SCHEDULED_INTERVAL_MS = 60_000;
const DEFAULT_DRAIN_TIMEOUT_MS = 10_000;

const sharedReadStorage = (): AsyncLocalStorage<InternalRead> => {
  const globalRecord = globalThis as unknown as Record<PropertyKey, unknown>;
  const existing = globalRecord[READ_CONTEXT_SYMBOL];
  if (existing instanceof AsyncLocalStorage) {
    return existing as AsyncLocalStorage<InternalRead>;
  }
  const storage = new AsyncLocalStorage<InternalRead>();
  globalRecord[READ_CONTEXT_SYMBOL] = storage;
  return storage;
};

export const standaloneMachineRoutes: Readonly<Record<string, ReadonlySet<string>>> = {
  '/webhooks/gitea': new Set(['POST']),
  '/runner-claim': new Set(['POST', 'HEAD']),
  '/runner-callback': new Set(['POST']),
  '/runner-progress': new Set(['POST']),
  '/runner-evidence': new Set(['POST']),
  '/runner-llm/issue-v2': new Set(['POST']),
  '/runner-llm/usage': new Set(['POST']),
  '/runner-llm/revoke': new Set(['POST']),
};

export const isStandaloneMachineRequest = (method: string, pathname: string): boolean =>
  standaloneMachineRoutes[pathname]?.has(method.toUpperCase()) === true;

const REQUEST_HOP_BY_HOP = new Set([
  'host',
  'connection',
  'keep-alive',
  'proxy-connection',
  'transfer-encoding',
  'upgrade',
  'expect',
  'te',
  'trailer',
]);

const RESPONSE_HOP_BY_HOP = new Set([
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

interface IncomingBodyState {
  canceled: boolean;
}

const createIncomingBody = (
  request: IncomingMessage,
  state: IncomingBodyState,
): ReadableStream<Uint8Array> => {
  let closed = false;
  let controllerRef: ReadableStreamDefaultController<Uint8Array> | undefined;
  const cleanup = () => {
    request.off('readable', drain);
    request.off('end', onEnd);
    request.off('error', onError);
    request.off('aborted', onAborted);
    request.off('close', onClose);
  };
  const finish = () => {
    if (closed) return;
    closed = true;
    cleanup();
  };
  const drain = () => {
    if (closed || controllerRef === undefined) return;
    const controller = controllerRef;
    try {
      for (;;) {
        const desired = controller.desiredSize;
        if (desired !== null && desired <= 0) return;
        const chunk = request.read() as Buffer | string | null;
        if (chunk === null) {
          if (request.readableEnded) {
            closed = true;
            cleanup();
            controller.close();
          }
          return;
        }
        const bytes = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        controller.enqueue(new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength));
      }
    } catch (error) {
      if (!closed) {
        closed = true;
        cleanup();
        controller.error(error);
      }
    }
  };
  const onEnd = () => {
    if (!closed && controllerRef !== undefined) {
      closed = true;
      cleanup();
      controllerRef.close();
    }
  };
  const onError = (error: Error) => {
    if (!closed && controllerRef !== undefined) {
      closed = true;
      cleanup();
      controllerRef.error(error);
    }
  };
  const onAborted = () => onError(new Error('Request aborted'));
  const onClose = () => {
    if (!closed) onError(new Error('Request closed before completion'));
  };
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controllerRef = controller;
      request.on('readable', drain);
      request.on('end', onEnd);
      request.on('error', onError);
      request.on('aborted', onAborted);
      request.on('close', onClose);
      drain();
    },
    pull() {
      drain();
    },
    cancel() {
      finish();
      state.canceled = true;
      request.pause();
    },
  });
};

interface ConvertedRequest {
  readonly request: Request;
  readonly bodyState: IncomingBodyState | undefined;
}

const incomingHeaders = (incoming: IncomingMessage): Headers => {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming.headers)) {
    if (value === undefined) continue;
    const lower = name.toLowerCase();
    if (REQUEST_HOP_BY_HOP.has(lower)) continue;
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === 'string') headers.append(lower, entry);
      }
    } else if (typeof value === 'string') {
      headers.set(lower, value);
    }
  }
  return headers;
};

const toWebRequest = (incoming: IncomingMessage, url: URL): ConvertedRequest => {
  const method = (incoming.method ?? 'GET').toUpperCase();
  const headers = incomingHeaders(incoming);
  if (method === 'GET' || method === 'HEAD') {
    return { request: new Request(url.href, { method, headers }), bodyState: undefined };
  }
  const bodyState: IncomingBodyState = { canceled: false };
  const body = createIncomingBody(incoming, bodyState);
  const request = new Request(url.href, {
    method,
    headers,
    body,
    duplex: 'half',
  } as RequestInit & { duplex: 'half' });
  return { request, bodyState };
};

const readBoundedIncoming = async (
  incoming: IncomingMessage,
  limit: number,
): Promise<
  | { readonly kind: 'ok'; readonly bytes: Uint8Array<ArrayBuffer> }
  | { readonly kind: 'too-large' }
  | { readonly kind: 'invalid' }
> => {
  const bodyState: IncomingBodyState = { canceled: false };
  const body = createIncomingBody(incoming, bodyState);
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      total += next.value.byteLength;
      if (total > limit) {
        await reader.cancel().catch(() => undefined);
        return { kind: 'too-large' };
      }
      chunks.push(next.value);
    }
  } catch {
    return { kind: 'invalid' };
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(new ArrayBuffer(total));
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { kind: 'ok', bytes };
};

const toWebRequestWithBytes = (
  incoming: IncomingMessage,
  url: URL,
  bytes: Uint8Array<ArrayBuffer>,
): Request => {
  const method = (incoming.method ?? 'GET').toUpperCase();
  const headers = incomingHeaders(incoming);
  headers.delete('content-length');
  return new Request(url.href, { method, headers, body: bytes });
};

const waitForResponse = (response: ServerResponse): Promise<void> =>
  new Promise<void>((resolve) => {
    if (response.writableFinished || response.destroyed) {
      resolve();
      return;
    }
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      response.off('finish', done);
      response.off('close', done);
      resolve();
    };
    response.once('finish', done);
    response.once('close', done);
  });

const mayHaveRequestBody = (request: IncomingMessage): boolean => {
  const method = (request.method ?? 'GET').toUpperCase();
  if (method !== 'GET' && method !== 'HEAD') return true;
  const transfer = request.headers['transfer-encoding'];
  if (transfer !== undefined) return true;
  const length = request.headers['content-length'];
  return typeof length === 'string' && length !== '0';
};

const sendResponse = async (
  request: IncomingMessage,
  response: ServerResponse,
  result: Response,
  closeConnection = false,
): Promise<void> => {
  if (response.destroyed) {
    await result.body?.cancel().catch(() => undefined);
    return;
  }
  const done = waitForResponse(response);
  try {
    response.statusCode = result.status;
    if (!result.headers.has('cache-control')) response.setHeader('cache-control', 'no-store');
    const cookies =
      typeof result.headers.getSetCookie === 'function' ? result.headers.getSetCookie() : [];
    result.headers.forEach((value, name) => {
      const lower = name.toLowerCase();
      if (lower === 'set-cookie' || RESPONSE_HOP_BY_HOP.has(lower)) return;
      response.setHeader(name, value);
    });
    if (cookies.length > 0) response.setHeader('set-cookie', cookies);
    if (closeConnection) response.setHeader('connection', 'close');
    const noBody =
      (request.method ?? 'GET').toUpperCase() === 'HEAD' ||
      result.status === 204 ||
      result.status === 304 ||
      result.status < 200 ||
      result.body === null;
    if (noBody) {
      if (result.body !== null) await result.body.cancel().catch(() => undefined);
      response.end();
    } else {
      const source = Readable.fromWeb(
        result.body as unknown as Parameters<typeof Readable.fromWeb>[0],
      );
      await pipeline(source, response).catch(() => {
        if (!response.destroyed) response.destroy();
      });
    }
    await done;
  } catch {
    if (!response.destroyed) {
      if (!response.headersSent) {
        response.statusCode = 500;
        response.setHeader('cache-control', 'no-store');
        response.end();
      } else {
        response.destroy();
      }
    }
  } finally {
    if (closeConnection && !request.complete) request.destroy();
  }
};

const emptyResponse = (status: number, headers: Record<string, string> = {}): Response =>
  new Response(null, {
    status,
    headers: { 'cache-control': 'no-store', ...headers },
  });

const isValidHostHeader = (value: string | undefined, origin: string): boolean => {
  if (typeof value !== 'string' || value.length === 0) return false;
  if (/[\s/?#@\\]/.test(value)) return false;
  try {
    const parsed = new URL('https://' + value);
    return (
      parsed.username === '' &&
      parsed.password === '' &&
      parsed.pathname === '/' &&
      parsed.search === '' &&
      parsed.hash === '' &&
      parsed.origin === origin
    );
  } catch {
    return false;
  }
};

const validRawTarget = (raw: string | undefined): raw is string => {
  if (typeof raw !== 'string' || raw.length === 0) return false;
  if (!raw.startsWith('/') || raw.startsWith('//') || raw.includes('\\')) return false;
  for (const character of raw) {
    const code = character.charCodeAt(0);
    if (code <= 0x1f || code === 0x7f) return false;
  }
  const queryIndex = raw.indexOf('?');
  const rawPath = queryIndex === -1 ? raw : raw.slice(0, queryIndex);
  if (rawPath.includes('//') || rawPath.includes('#')) return false;
  for (const segment of rawPath.split('/')) {
    if (segment.length === 0) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(segment);
    } catch {
      return false;
    }
    if (decoded === '.' || decoded === '..' || decoded.includes('/') || decoded.includes('\\')) {
      return false;
    }
  }
  return true;
};

const invalidInternalRead = (): never => {
  throw new Error('Internal read only accepts same-origin GET /api/ requests');
};

export const createStandaloneServer = (options: StandaloneServerOptions): StandaloneServer => {
  const dashboardOrigin = canonicalDashboardOrigin(options.dashboardOrigin);
  if (!dashboardOrigin) throw new Error('DASHBOARD_ORIGIN must be an HTTPS origin');
  const expectedHostname = new URL(dashboardOrigin).hostname.toLowerCase();
  const readStorage = sharedReadStorage();
  const limiter = createAuthRateLimiter(options.rateLimit);
  const webhookLimiter = createRequestRateLimiter(options.webhookRateLimit);
  const createApplication =
    options.createApplication ?? (defaultCreateApplication as ApplicationFactory);
  const runScheduled =
    options.runScheduled ?? ((controller, env) => defaultRunApplicationScheduled(controller, env));
  const logger =
    options.logger ??
    ((event: Record<string, unknown>) => {
      console.error(JSON.stringify(event));
    });
  const logEvent = (event: Record<string, unknown>) => {
    try {
      logger(event);
    } catch {
      // Operational logging must not change request or shutdown behavior.
    }
  };
  const secureContext = createSecureContext({
    cert: options.tls.cert,
    key: options.tls.key,
  });
  const activeRequests = new Set<Promise<void>>();
  const backgroundTasks = new Set<Promise<void>>();
  let scheduledInFlight: Promise<void> | undefined;
  let schedulerTimer: ReturnType<typeof setInterval> | undefined;
  let draining = false;
  let drainPromise: Promise<{ drained: boolean }> | undefined;
  let serverClosed = false;

  const waitUntil = (task: Promise<unknown>) => {
    let tracked: Promise<void>;
    tracked = Promise.resolve(task)
      .then(
        () => undefined,
        () => {
          logEvent({ phase: 'standalone', outcome: 'background_failed' });
        },
      )
      .finally(() => {
        backgroundTasks.delete(tracked);
      });
    backgroundTasks.add(tracked);
  };

  const context = { waitUntil };

  const executeScheduled = async (): Promise<void> => {
    try {
      await runScheduled({ scheduledTime: Date.now() }, options.env);
    } catch {
      logEvent({ phase: 'standalone', outcome: 'scheduled_failed' });
    }
  };

  const scheduledNow = async (): Promise<void> => {
    if (draining) return;
    if (scheduledInFlight !== undefined) return scheduledInFlight;
    let task: Promise<void>;
    task = executeScheduled().finally(() => {
      if (scheduledInFlight === task) scheduledInFlight = undefined;
    });
    scheduledInFlight = task;
    await task;
  };

  const startScheduler = () => {
    if (options.startScheduler === false || schedulerTimer !== undefined) return;
    schedulerTimer = setInterval(() => {
      void scheduledNow();
    }, DEFAULT_SCHEDULED_INTERVAL_MS);
    schedulerTimer.unref?.();
  };

  const handleRequest = async (
    request: IncomingMessage,
    response: ServerResponse,
  ): Promise<void> => {
    const servername = (request.socket as TLSSocket).servername;
    if (typeof servername !== 'string' || servername.toLowerCase() !== expectedHostname) {
      request.socket.destroy();
      return;
    }
    if (draining) {
      await sendResponse(request, response, emptyResponse(503, { connection: 'close' }), true);
      return;
    }
    if (!isValidHostHeader(request.headers.host, dashboardOrigin)) {
      await sendResponse(request, response, emptyResponse(421, { connection: 'close' }), true);
      return;
    }
    if (!validRawTarget(request.url)) {
      await sendResponse(request, response, emptyResponse(400), mayHaveRequestBody(request));
      return;
    }
    let url: URL;
    try {
      url = new URL(request.url, dashboardOrigin);
    } catch {
      await sendResponse(request, response, emptyResponse(400), mayHaveRequestBody(request));
      return;
    }
    if (url.origin !== dashboardOrigin) {
      await sendResponse(request, response, emptyResponse(400), mayHaveRequestBody(request));
      return;
    }

    const method = (request.method ?? 'GET').toUpperCase();
    const client = request.socket.remoteAddress ?? 'unknown';
    const machine = isStandaloneMachineRequest(method, url.pathname);
    if (machine) {
      if (method === 'POST' && url.pathname === '/webhooks/gitea') {
        const webhookLimit = webhookLimiter.consume(client);
        if (!webhookLimit.allowed) {
          await sendResponse(
            request,
            response,
            emptyResponse(429, { 'retry-after': String(webhookLimit.retryAfterSeconds) }),
            mayHaveRequestBody(request),
          );
          return;
        }
      }
      let converted: ConvertedRequest;
      if (method === 'POST' && url.pathname === '/webhooks/gitea') {
        const contentLength = request.headers['content-length'];
        if (
          typeof contentLength === 'string' &&
          /^\d+$/.test(contentLength) &&
          Number(contentLength) > MAX_WEBHOOK_BYTES
        ) {
          await sendResponse(request, response, emptyResponse(413, { connection: 'close' }), true);
          return;
        }
        const payload = await readBoundedIncoming(request, MAX_WEBHOOK_BYTES);
        if (payload.kind === 'too-large') {
          await sendResponse(request, response, emptyResponse(413, { connection: 'close' }), true);
          return;
        }
        if (payload.kind === 'invalid') {
          await sendResponse(request, response, emptyResponse(400, { connection: 'close' }), true);
          return;
        }
        converted = {
          request: toWebRequestWithBytes(request, url, payload.bytes),
          bodyState: undefined,
        };
      } else {
        converted = toWebRequest(request, url);
      }
      let result: Response | null;
      try {
        const application = createApplication(options.env, {
          readerLogin: async () => undefined,
        });
        result = await application.handle(converted.request, context);
      } catch {
        logEvent({ phase: 'standalone', outcome: 'machine_request_failed' });
        result = emptyResponse(503);
      }
      await sendResponse(
        request,
        response,
        result ?? emptyResponse(404),
        converted.bodyState?.canceled === true,
      );
      return;
    }

    const limit = limiter.check(client);
    if (!limit.allowed) {
      await sendResponse(
        request,
        response,
        emptyResponse(429, { 'retry-after': String(limit.retryAfterSeconds) }),
        mayHaveRequestBody(request),
      );
      return;
    }
    const authorization = request.headers.authorization;
    if (typeof authorization !== 'string') {
      limiter.recordFailure(client);
      await sendResponse(
        request,
        response,
        emptyResponse(401, { 'www-authenticate': 'Basic realm="Compte rendu", charset="UTF-8"' }),
        mayHaveRequestBody(request),
      );
      return;
    }
    const login = await authenticateBasic(authorization, options.readers);
    if (login === undefined) {
      limiter.recordFailure(client);
      await sendResponse(
        request,
        response,
        emptyResponse(401, {
          'www-authenticate': 'Basic realm="Compte rendu", charset="UTF-8"',
        }),
        mayHaveRequestBody(request),
      );
      return;
    }
    limiter.reset(client);
    if (method !== 'GET' && method !== 'HEAD') {
      await sendResponse(
        request,
        response,
        emptyResponse(405, { allow: 'GET, HEAD' }),
        mayHaveRequestBody(request),
      );
      return;
    }

    const application = createApplication(options.env, {
      readerLogin: async () => login,
    });
    const read: InternalRead = async (internalRequest) => {
      let target: URL;
      try {
        target = new URL(internalRequest.url);
      } catch {
        return invalidInternalRead();
      }
      if (
        internalRequest.method !== 'GET' ||
        target.origin !== dashboardOrigin ||
        target.username !== '' ||
        target.password !== '' ||
        target.hash !== '' ||
        !target.pathname.startsWith('/api/')
      ) {
        return invalidInternalRead();
      }
      const forwarded = new Request(target.href, {
        method: 'GET',
        headers: { accept: internalRequest.headers.get('accept') ?? 'application/json' },
      });
      const result = await application.handle(forwarded, context);
      return result ?? emptyResponse(404);
    };

    const converted = toWebRequest(request, url);
    let result: Response | null;
    try {
      result = await application.handle(converted.request, context);
    } catch {
      logEvent({ phase: 'standalone', outcome: 'browser_request_failed' });
      result = emptyResponse(503);
    }
    if (result !== null) {
      await sendResponse(request, response, result, converted.bodyState?.canceled === true);
      return;
    }
    if (url.pathname === '/api' || url.pathname.startsWith('/api/')) {
      await sendResponse(
        request,
        response,
        emptyResponse(404),
        converted.bodyState?.canceled === true,
      );
      return;
    }

    const done = waitForResponse(response);
    const next = (error?: unknown) => {
      if (response.writableEnded || response.destroyed) return;
      if (error !== undefined && error !== null) {
        logEvent({ phase: 'standalone', outcome: 'dashboard_next_error' });
        response.statusCode = 500;
      } else {
        response.statusCode = 404;
      }
      response.setHeader('cache-control', 'no-store');
      response.end();
    };
    let returned: unknown;
    try {
      returned = readStorage.run(read, () => options.dashboardHandler(request, response, next));
    } catch {
      logEvent({ phase: 'standalone', outcome: 'dashboard_handler_failed' });
      if (!response.headersSent && !response.writableEnded) {
        response.statusCode = 500;
        response.setHeader('cache-control', 'no-store');
        response.end();
      } else {
        response.destroy();
      }
    }
    if (returned !== null && returned !== undefined) {
      if (typeof (returned as PromiseLike<unknown>).then === 'function') {
        void Promise.resolve(returned).catch(() => {
          logEvent({ phase: 'standalone', outcome: 'dashboard_handler_failed' });
          if (!response.headersSent && !response.writableEnded) {
            response.statusCode = 500;
            response.setHeader('cache-control', 'no-store');
            response.end();
          } else {
            response.destroy();
          }
        });
      }
    }
    await done;
  };

  const server = createServer(
    {
      key: options.tls.key,
      cert: options.tls.cert,
      minVersion: 'TLSv1.2',
      SNICallback: (servername, callback) => {
        if (servername.toLowerCase() !== expectedHostname) {
          callback(new Error('Unexpected TLS server name'));
          return;
        }
        callback(null, secureContext);
      },
    },
    (request, response) => {
      let tracked: Promise<void>;
      tracked = handleRequest(request, response)
        .catch(() => {
          logEvent({ phase: 'standalone', outcome: 'request_failed' });
          if (!response.headersSent && !response.destroyed) {
            response.statusCode = 500;
            response.setHeader('cache-control', 'no-store');
            response.end();
          } else if (!response.destroyed) {
            response.destroy();
          }
        })
        .finally(() => {
          activeRequests.delete(tracked);
        });
      activeRequests.add(tracked);
    },
  );
  server.on('secureConnection', (socket) => {
    const servername = (socket as TLSSocket).servername;
    if (typeof servername !== 'string' || servername.toLowerCase() !== expectedHostname) {
      socket.destroy();
    }
  });
  server.on('tlsClientError', () => undefined);

  const listen = async (
    listenOptions: { readonly host?: string; readonly port?: number } = {},
  ): Promise<AddressInfo> => {
    await new Promise<void>((resolve, reject) => {
      const onError = (error: Error) => {
        server.off('listening', onListening);
        reject(error);
      };
      const onListening = () => {
        server.off('error', onError);
        resolve();
      };
      server.once('error', onError);
      server.once('listening', onListening);
      server.listen({
        host: listenOptions.host ?? '0.0.0.0',
        port: listenOptions.port ?? 8443,
      });
    });
    startScheduler();
    return server.address() as AddressInfo;
  };

  const waitFor = (promises: readonly Promise<unknown>[], timeoutMs: number): Promise<void> =>
    new Promise((resolve) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        resolve();
      }, timeoutMs);
      void Promise.allSettled(promises).then(() => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      });
    });

  const drain = (timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<{ drained: boolean }> => {
    if (drainPromise !== undefined) return drainPromise;
    draining = true;
    if (schedulerTimer !== undefined) {
      clearInterval(schedulerTimer);
      schedulerTimer = undefined;
    }
    const serverClosedPromise = new Promise<void>((resolve) => {
      try {
        server.close(() => {
          serverClosed = true;
          resolve();
        });
      } catch {
        serverClosed = true;
        resolve();
      }
      server.closeIdleConnections?.();
    });
    const deadline = Date.now() + Math.max(0, timeoutMs);
    drainPromise = (async () => {
      let drained = true;
      for (;;) {
        const work: Promise<unknown>[] = [...activeRequests, ...backgroundTasks];
        if (scheduledInFlight !== undefined) work.push(scheduledInFlight);
        if (work.length === 0 && serverClosed) break;
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          drained = false;
          break;
        }
        if (work.length === 0) {
          await waitFor([serverClosedPromise], remaining);
        } else {
          await waitFor(work, remaining);
        }
      }
      if (!drained || !serverClosed) {
        server.closeAllConnections?.();
        await waitFor([serverClosedPromise], 250).catch(() => undefined);
      }
      return { drained };
    })();
    return drainPromise;
  };

  return { server, listen, drain, scheduledNow };
};
