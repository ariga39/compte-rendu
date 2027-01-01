import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { createStandaloneRuntime } from './app-runtime';

export const runStandaloneApp = async (): Promise<void> => {
  const runtime = await createStandaloneRuntime();
  const address = await runtime.server.listen();
  const host = typeof address === 'string' ? address : address.address;
  const port = typeof address === 'string' ? '' : String(address.port);
  console.log(`standalone app listening on https://${host}:${port}`);
  let stopping = false;
  const shutdown = async () => {
    if (stopping) return;
    stopping = true;
    await runtime.close();
    process.exitCode = 0;
  };
  process.on('SIGTERM', () => {
    void shutdown();
  });
  process.on('SIGINT', () => {
    void shutdown();
  });
};

const entry = process.argv[1];
if (entry !== undefined && import.meta.url === pathToFileURL(resolve(entry)).href) {
  void runStandaloneApp().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : 'unknown failure';
    console.error(`standalone app failed: ${message}`);
    process.exit(1);
  });
}
