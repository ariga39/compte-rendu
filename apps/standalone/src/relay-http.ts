import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';

export interface NodeHttpBridge {
  readonly handle: (request: IncomingMessage, response: ServerResponse) => Promise<void>;
  readonly abortAll: () => void;
}

export interface NodeHttpBridgeOptions {
  readonly origin: string;
  readonly handler: (request: Request) => Response | Promise<Response>;
}

const writeChunk = (response: ServerResponse, chunk: Uint8Array): Promise<void> =>
  new Promise((resolve, reject) => {
    if (response.destroyed) {
      reject(new Error('response closed'));
      return;
    }
    const onDrain = () => {
      cleanup();
      resolve();
    };
    const onClose = () => {
      cleanup();
      reject(new Error('response closed'));
    };
    const onError = (error: Error) => {
      cleanup();
      reject(error);
    };
    const cleanup = () => {
      response.off('drain', onDrain);
      response.off('close', onClose);
      response.off('error', onError);
    };
    response.once('close', onClose);
    response.once('error', onError);
    if (response.write(chunk)) {
      cleanup();
      resolve();
    } else {
      response.once('drain', onDrain);
    }
  });

const endResponse = (response: ServerResponse): Promise<void> =>
  new Promise((resolve) => {
    if (response.writableFinished || response.destroyed) {
      resolve();
      return;
    }
    const done = () => {
      response.off('finish', done);
      response.off('close', done);
      resolve();
    };
    response.once('finish', done);
    response.once('close', done);
    response.end();
  });

const sendFailure = async (response: ServerResponse) => {
  if (response.destroyed) return;
  if (response.headersSent) {
    response.destroy();
    return;
  }
  response.statusCode = 502;
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  await endResponse(response);
};

const serveRequest = async (
  incoming: IncomingMessage,
  outgoing: ServerResponse,
  options: NodeHttpBridgeOptions,
  controller: AbortController,
): Promise<void> => {
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
  let completed = false;
  const abort = () => {
    if (!controller.signal.aborted) controller.abort(new Error('request stopped'));
    if (!completed) void reader?.cancel().catch(() => undefined);
  };
  const onRequestAborted = () => abort();
  const onResponseClose = () => {
    if (!completed) abort();
  };
  incoming.once('aborted', onRequestAborted);
  incoming.once('error', onRequestAborted);
  outgoing.once('close', onResponseClose);
  outgoing.once('error', onRequestAborted);

  try {
    const rawUrl = incoming.url ?? '/';
    if (!rawUrl.startsWith('/') || rawUrl.startsWith('//')) {
      completed = true;
      outgoing.statusCode = 400;
      await endResponse(outgoing);
      return;
    }
    const method = incoming.method ?? 'GET';
    const headers = new Headers();
    for (const [name, value] of Object.entries(incoming.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) {
        for (const entry of value) headers.append(name, entry);
      } else {
        headers.set(name, value);
      }
    }
    const init: RequestInit & { duplex?: 'half' } = {
      method,
      headers,
      signal: controller.signal,
    };
    if (method !== 'GET' && method !== 'HEAD') {
      init.body = Readable.toWeb(incoming) as unknown as ReadableStream<Uint8Array>;
      init.duplex = 'half';
    }
    const request = new Request(new URL(rawUrl, options.origin), init);
    const response = await options.handler(request);
    if (outgoing.destroyed || !outgoing.writable) {
      await response.body?.cancel().catch(() => undefined);
      return;
    }
    outgoing.statusCode = response.status;
    for (const [name, value] of response.headers) {
      if (name.toLowerCase() === 'set-cookie') continue;
      outgoing.setHeader(name, value);
    }
    const cookies =
      (
        response.headers as unknown as {
          readonly getSetCookie?: () => readonly string[];
        }
      ).getSetCookie?.() ?? [];
    if (cookies.length > 0) outgoing.setHeader('set-cookie', cookies);
    if (
      method === 'HEAD' ||
      response.body === null ||
      response.status === 204 ||
      response.status === 304
    ) {
      await response.body?.cancel().catch(() => undefined);
      completed = true;
      await endResponse(outgoing);
      return;
    }
    outgoing.flushHeaders();
    const body = response.body;
    reader = body.getReader();
    for (;;) {
      const next = await reader.read();
      if (next.done) break;
      await writeChunk(outgoing, next.value);
      if (outgoing.destroyed) return;
    }
    reader.releaseLock();
    reader = null;
    completed = true;
    await endResponse(outgoing);
  } catch {
    if (!controller.signal.aborted && !outgoing.destroyed) await sendFailure(outgoing);
    else if (!outgoing.destroyed) outgoing.destroy();
  } finally {
    incoming.off('aborted', onRequestAborted);
    incoming.off('error', onRequestAborted);
    outgoing.off('close', onResponseClose);
    outgoing.off('error', onRequestAborted);
    if (reader !== null) {
      await reader.cancel().catch(() => undefined);
      try {
        reader.releaseLock();
      } catch {
        // The stream was already released.
      }
    }
  }
};

export const createNodeHttpBridge = (options: NodeHttpBridgeOptions): NodeHttpBridge => {
  const active = new Map<number, AbortController>();
  let next = 0;
  return {
    handle(incoming, outgoing) {
      const id = ++next;
      const controller = new AbortController();
      active.set(id, controller);
      return serveRequest(incoming, outgoing, options, controller).finally(() => {
        active.delete(id);
      });
    },
    abortAll() {
      for (const controller of active.values()) controller.abort(new Error('server stopping'));
    },
  };
};
