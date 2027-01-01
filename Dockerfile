# syntax=docker/dockerfile:1
ARG NODE_IMAGE=node:24-bookworm-slim@sha256:57701ab7c5e907b8a28c043c4ae5dad66156fc2016bc05602f07d688cf2c0202

# Explicit public source allowlist for the build context and image.
FROM ${NODE_IMAGE} AS source
WORKDIR /srv
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml tsconfig.json ./
COPY apps/core/package.json apps/core/
COPY apps/core/src apps/core/src
COPY apps/core/migrations apps/core/migrations
COPY apps/dashboard/package.json apps/dashboard/tsconfig.json apps/dashboard/vite.config.ts apps/dashboard/
COPY apps/dashboard/src apps/dashboard/src
COPY apps/dashboard/scripts apps/dashboard/scripts
COPY apps/inference-worker/package.json apps/inference-worker/tsconfig.json apps/inference-worker/vite.config.ts apps/inference-worker/
COPY apps/inference-worker/src apps/inference-worker/src
COPY apps/inference-worker/migrations apps/inference-worker/migrations
COPY apps/ingress/package.json apps/ingress/
COPY apps/runner/package.json apps/runner/
COPY apps/standalone/src apps/standalone/src
COPY packages/contracts/package.json packages/contracts/
COPY packages/contracts/src packages/contracts/src
COPY packages/scm/package.json packages/scm/
COPY packages/scm/src packages/scm/src
COPY packages/scm-gitea/package.json packages/scm-gitea/
COPY packages/scm-gitea/src packages/scm-gitea/src
COPY packages/scm-github/package.json packages/scm-github/
COPY packages/scm-github/src packages/scm-github/src
COPY scripts/build-standalone.mjs scripts/build-standalone.mjs

FROM source AS deps
ARG COMMIT_SHA=local
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 \
    COMPTE_RENDU_DASHBOARD_TARGET=node \
    COMMIT_SHA=${COMMIT_SHA}
RUN corepack enable
RUN corepack pnpm install --frozen-lockfile

FROM deps AS build
ARG COMMIT_SHA=local
ENV COMMIT_SHA=${COMMIT_SHA}
RUN corepack pnpm --filter @compte-rendu/dashboard build:node
RUN node scripts/build-standalone.mjs

FROM source AS prod-deps
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable
RUN corepack pnpm install --frozen-lockfile --prod --ignore-scripts

FROM ${NODE_IMAGE} AS runtime
WORKDIR /srv
ENV NODE_ENV=production
RUN groupadd --system --gid 10001 app \
  && useradd --system --uid 10001 --gid app --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin app \
  && groupadd --system --gid 10002 relay \
  && useradd --system --uid 10002 --gid relay --no-create-home --home-dir /nonexistent --shell /usr/sbin/nologin relay
COPY --from=build /srv/apps/standalone/dist ./apps/standalone/dist
COPY --from=build /srv/apps/core/migrations ./apps/core/migrations
COPY --from=build /srv/apps/inference-worker/migrations ./apps/inference-worker/migrations
COPY --from=build /srv/apps/dashboard/build ./apps/dashboard/build
COPY --from=prod-deps /srv/node_modules ./node_modules
COPY --from=prod-deps /srv/apps/dashboard/node_modules ./apps/dashboard/node_modules
COPY --from=build /srv/package.json ./package.json
COPY --from=build /srv/apps/dashboard/package.json ./apps/dashboard/package.json
RUN chmod -R a+rX,go-w /srv
STOPSIGNAL SIGTERM

FROM runtime AS app
RUN install -d -m 0700 -o 10001 -g 10001 /data
USER 10001:10001
EXPOSE 8443
CMD ["node", "apps/standalone/dist/app.mjs"]

FROM runtime AS relay
RUN install -d -m 0700 -o 10002 -g 10002 /data
USER 10002:10002
EXPOSE 8443
CMD ["node", "apps/standalone/dist/relay.mjs"]
