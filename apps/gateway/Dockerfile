# syntax=docker/dockerfile:1
# MCP gateway — Coolify (build pack: Dockerfile) and self-hosted / compose image.
# Shares the API's Prisma schema (local_proxy for self-hosted).
# Build context: the repo root.   docker build -f apps/gateway/Dockerfile -t checkrail-gateway .
#
# Layer order and the cache mount: see apps/api/Dockerfile. node_modules comes first,
# then the generated client, then sources.

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN npm i -g npm@12.2.0
WORKDIR /app

FROM base AS manifests
COPY package.json package-lock.json .npmrc ./
COPY apps/gateway/package.json apps/gateway/
COPY packages/manifest-schema/package.json packages/manifest-schema/
COPY packages/credential-broker/package.json packages/credential-broker/
COPY packages/mcp-governance/package.json packages/mcp-governance/

FROM manifests AS deps
ARG TARGETARCH
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/gateway --include-workspace-root --omit=dev

# Not shipped: a source of tsx/esbuild, and of the Prisma CLI (an api devDependency) for `generate`.
# The api manifest is only here: with it present even `--omit=dev` installs the Prisma
# CLI tree (+100 MB), which the gateway does not run.
FROM manifests AS deps-dev
ARG TARGETARCH
COPY apps/api/package.json apps/api/
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/gateway --workspace=@checkrail-ai/api --include-workspace-root

# The client is written to apps/api/src/generated, outside node_modules: generated here
# and copied, this layer only changes with the schema.
FROM deps-dev AS generate
COPY apps/api/prisma apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build?schema=public \
    npm run db:generate --workspace=@checkrail-ai/gateway

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
LABEL org.opencontainers.image.source="https://github.com/CheckRail-AI/checkrail" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3002

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 gateway --ingroup nodejs

COPY --from=deps /app ./
# tsx runs the TypeScript source. tsx and esbuild are devDependencies, so --omit=dev drops them.
COPY --from=deps-dev /app/node_modules/tsx ./node_modules/tsx
COPY --from=deps-dev /app/node_modules/esbuild ./node_modules/esbuild
COPY --from=deps-dev /app/node_modules/@esbuild ./node_modules/@esbuild

# The license and third-party notices for every package installed above (and THIRD_PARTY_NOTICES.md).
COPY LICENSE ./
RUN --mount=type=bind,source=scripts/third-party-notices.mjs,target=/tmp/notices/scripts/third-party-notices.mjs \
    --mount=type=bind,source=THIRD_PARTY_NOTICES.md,target=/tmp/notices/THIRD_PARTY_NOTICES.md \
    node /tmp/notices/scripts/third-party-notices.mjs --installed --out THIRD_PARTY_NOTICES.txt

COPY --from=generate /app/apps/api/src/generated ./apps/api/src/generated
COPY packages/manifest-schema ./packages/manifest-schema
COPY packages/credential-broker ./packages/credential-broker
COPY packages/mcp-governance ./packages/mcp-governance
COPY --chmod=755 apps/gateway/docker-entrypoint.sh /entrypoint.sh
COPY apps/gateway/src ./apps/gateway/src
# What the console's About dialog shows. Last, so a new commit rebuilds no other layer.
COPY version.txt ./
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA

USER gateway
EXPOSE 3002
# Follows PORT, so it holds when Coolify (or compose) overrides the port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3002)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "--import", "tsx", "apps/gateway/src/index.ts"]
