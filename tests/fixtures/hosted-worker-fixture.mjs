import { chmodSync, renameSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { randomUUID } from 'node:crypto';

const chunks = [];
for await (const chunk of process.stdin) chunks.push(chunk);
const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
const job = payload.input;
const evidenceId = payload.evidenceId;
let aborted = false;
let terminal = false;

const state = (status, cleanup) => ({
  id: job.id,
  runId: job.runId,
  attempt: job.attempt,
  evidenceId,
  evidence: { id: evidenceId, status: 'pending' },
  status,
  stage: status === 'aborted' ? 'cleanup' : 'agent',
  sandbox: { cleanup },
});

const baseRecord = {
  version: 1,
  jobId: job.id,
  runId: job.runId,
  attempt: job.attempt,
  evidenceId,
  repositoryName: job.repositoryName,
  pullRequestNumber: job.pullRequestNumber,
  baseSha: job.baseSha,
  headSha: job.headSha,
  claimDeadlineAt: job.claimDeadlineAt,
  socketPath: payload.socketPath,
  controlToken: payload.controlToken,
  pid: process.pid,
  workerVersion: payload.workerVersion,
};

const persist = (phase, current, cleanupRecoveryPending = false) => {
  const temporary = `${payload.recordPath}.${randomUUID()}.tmp`;
  writeFileSync(
    temporary,
    JSON.stringify({
      ...baseRecord,
      phase,
      state: current,
      cleanupRecoveryPending,
    }) + '\n',
    { mode: 0o600 },
  );
  renameSync(temporary, payload.recordPath);
};

const server = createServer((request, response) => {
  if (request.headers.authorization !== `Bearer ${payload.controlToken}`) {
    response.statusCode = 401;
    response.end();
    return;
  }
  if (request.method === 'GET' && request.url === '/status') {
    response.setHeader('content-type', 'application/json');
    response.end(
      JSON.stringify({
        version: 1,
        jobId: job.id,
        runId: job.runId,
        attempt: job.attempt,
        ready: !terminal,
        state: state(terminal ? 'aborted' : aborted ? 'running' : 'running', 'pending'),
        cleanupRecoveryPending: false,
      }),
    );
    return;
  }
  if (request.method === 'POST' && request.url === '/cancel') {
    aborted = true;
    response.statusCode = 202;
    response.end(JSON.stringify({ status: 'stop requested' }));
    setTimeout(() => {
      terminal = true;
      persist('terminal', state('aborted', 'destroyed'));
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 500);
    }, 25);
    return;
  }
  response.statusCode = 404;
  response.end();
});

server.listen(payload.socketPath, () => {
  chmodSync(payload.socketPath, 0o600);
  persist('ready', state('running', 'pending'));
});
