import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDetachedJobHost, defaultRunnerRuntimeDir } from './detached-job-host';
import { createRunner } from './runner';

const MAX_REQUEST_BYTES = 64 * 1024;

const evidenceRoot =
  process.env.RUNNER_EVIDENCE_ROOT?.trim() ||
  join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'compte-rendu', 'reviews');
const workerEntry = join(dirname(fileURLToPath(import.meta.url)), 'job-worker.js');
const jobHost = createDetachedJobHost({
  instanceRoot: evidenceRoot,
  workerEntry,
});
const runner = createRunner({
  log: {
    record: (event) => {
      console.error(JSON.stringify(event));
    },
  },
  jobHost,
});

const requestFor = async (request: IncomingMessage): Promise<Request | undefined> => {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    size += buffer.length;
    if (size > MAX_REQUEST_BYTES) return undefined;
    chunks.push(buffer);
  }
  const headers = new Headers();
  for (const [name, value] of Object.entries(request.headers)) {
    if (typeof value === 'string') headers.set(name, value);
  }
  const host = typeof request.headers.host === 'string' ? request.headers.host : 'runner.internal';
  return new Request(`http://${host}${request.url ?? '/'}`, {
    method: request.method,
    headers,
    body: chunks.length === 0 ? undefined : Buffer.concat(chunks),
  });
};

const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  try {
    const converted = await requestFor(request);
    if (converted === undefined) {
      response.statusCode = 413;
      response.end();
      return;
    }
    const result = await runner.handle(converted);
    response.statusCode = result.status;
    result.headers.forEach((value, name) => response.setHeader(name, value));
    response.end(Buffer.from(await result.arrayBuffer()));
  } catch {
    response.statusCode = 500;
    response.end();
  }
});

let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await runner.close().catch(() => undefined);
  server.close(() => process.exit(0));
  const timer = setTimeout(() => process.exit(0), 5_000);
  timer.unref?.();
};
process.on('SIGTERM', () => {
  void shutdown();
});
process.on('SIGINT', () => {
  void shutdown();
});

await runner.ready;
console.log(`runner runtime=${defaultRunnerRuntimeDir(evidenceRoot)} worker=${workerEntry}`);
server.listen({ port: Number(process.env.PORT ?? 8080), host: '127.0.0.1' });
