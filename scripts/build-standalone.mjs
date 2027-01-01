import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const dist = join(root, 'apps', 'standalone', 'dist');
const entries = {
  app: 'apps/standalone/src/app.ts',
  relay: 'apps/standalone/src/relay.ts',
};

for (const entry of Object.values(entries)) {
  if (!existsSync(join(root, entry))) {
    console.error(`Standalone build entry is missing: ${entry}`);
    process.exit(1);
  }
}

rmSync(dist, { recursive: true, force: true });

const result = spawnSync(
  'corepack',
  [
    'pnpm',
    'exec',
    'vp',
    'pack',
    '--no-config',
    ...Object.values(entries),
    '--out-dir',
    'apps/standalone/dist',
    '--format',
    'esm',
    '--target',
    'node24',
    '--platform',
    'node',
    '--sourcemap',
  ],
  { cwd: root, env: process.env, stdio: 'inherit' },
);

if (result.error !== undefined) {
  console.error(result.error.message);
  process.exit(1);
}
if (result.status !== 0) process.exit(result.status ?? 1);

const allowedSpecifier = (specifier) => {
  if (specifier.startsWith('node:')) return true;
  if (!specifier.startsWith('./')) return false;
  if (specifier.endsWith('.ts')) return false;
  const target = resolve(dist, specifier);
  return target.startsWith(dist + '/') && existsSync(target);
};

const importedSpecifiers = (source) => {
  const specifiers = new Set();
  for (const pattern of [
    /(?:^|\n)\s*import\s+(?:[\s\S]*?\s+from\s+)?["']([^"']+)["']\s*;/g,
    /(?:^|\n)\s*export\s+[\s\S]*?\s+from\s+["']([^"']+)["']\s*;/g,
    /\bimport\s*\(\s*["']([^"']+)["']\s*\)/g,
  ]) {
    for (const match of source.matchAll(pattern)) specifiers.add(match[1]);
  }
  return specifiers;
};

let failed = false;
for (const name of Object.keys(entries)) {
  const output = join(dist, `${name}.mjs`);
  if (!existsSync(output)) {
    console.error(`Standalone build did not produce ${output}`);
    failed = true;
    continue;
  }
  const source = readFileSync(output, 'utf8');
  if (!source.includes('import.meta.url')) {
    console.error(`Standalone bundle ${name}.mjs lost import.meta.url`);
    failed = true;
  }
  for (const specifier of importedSpecifiers(source)) {
    if (!allowedSpecifier(specifier)) {
      console.error(
        `Standalone bundle ${name}.mjs imports a runtime source or package dependency: ${specifier}`,
      );
      failed = true;
    }
  }
}

const outputs = readdirSync(dist).filter((name) => name.endsWith('.mjs'));
for (const file of outputs) {
  const source = readFileSync(join(dist, file), 'utf8');
  for (const specifier of importedSpecifiers(source)) {
    if (!allowedSpecifier(specifier)) {
      console.error(
        `Standalone bundle ${file} imports an unsupported runtime module: ${specifier}`,
      );
      failed = true;
    }
  }
}

if (failed) process.exit(1);
console.log(`Standalone bundles written to ${dist}`);
