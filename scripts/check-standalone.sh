#!/bin/sh
# Isolated standalone gates: dashboard Node SSR, standalone bundles, compose config and container smoke.
set -eu
cd "$(dirname "$0")/.."
corepack pnpm --filter @compte-rendu/dashboard test:node-ssr
node scripts/build-standalone.mjs
node scripts/standalone-smoke.mjs
