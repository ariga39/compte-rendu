import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createDetachedJobHost, defaultRunnerRuntimeDir } from './detached-job-host';
import { requestFor } from './node-request';
import { createRunner } from './runner';
import {
  loadRunnerMtlsSettings,
  startRunnerMtlsListener,
  type RunnerMtlsListener,
} from './runner-mtls';

const evidenceRoot =
  process.env.RUNNER_EVIDENCE_ROOT?.trim() ||
  join(process.env.XDG_STATE_HOME ?? join(homedir(), '.local', 'state'), 'compte-rendu', 'reviews');
const workerEntry = join(dirname(fileURLToPath(import.meta.url)), 'job-worker.js');
loadRunnerMtlsSettings(process.env);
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

const server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
  try {
    const host =
      typeof request.headers.host === 'string' ? request.headers.host : 'runner.internal';
    const converted = await requestFor(request, `http://${host}${request.url ?? '/'}`);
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

let mtlsListener: RunnerMtlsListener | undefined;
let stopping = false;
const shutdown = async () => {
  if (stopping) return;
  stopping = true;
  await runner.close().catch(() => undefined);
  void mtlsListener?.close().catch(() => undefined);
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
mtlsListener = await startRunnerMtlsListener({
  env: process.env,
  handle: (request) => runner.handle(request),
});
if (mtlsListener !== undefined) console.log(`runner mtls port=${mtlsListener.port}`);
console.log(`runner runtime=${defaultRunnerRuntimeDir(evidenceRoot)} worker=${workerEntry}`);
server.listen({ port: Number(process.env.PORT ?? 8080), host: '127.0.0.1' });
