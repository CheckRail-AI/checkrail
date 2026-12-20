# syntax=docker/dockerfile:1
# Hosted connectors (ADR-0027) — Coolify (build pack: Dockerfile) and self-hosted / compose image.
# Build context: the repo root.   docker build -f apps/connector-host/Dockerfile -t checkrail-connector-host .
#
# No database, no Prisma, no workspace packages: it runs vetted third-party MCP servers and
# holds no secrets beyond the gateway token key, so it shares nothing with api or gateway.

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN npm i -g npm@12.2.0
WORKDIR /app

FROM base AS manifests
COPY package.json package-lock.json .npmrc ./
COPY apps/connector-host/package.json apps/connector-host/

FROM manifests AS deps
ARG TARGETARCH
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/connector-host --include-workspace-root --omit=dev

# Not shipped: only a source of tsx/esbuild.
FROM manifests AS deps-dev
ARG TARGETARCH
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/connector-host --include-workspace-root

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
LABEL org.opencontainers.image.source="https://github.com/CheckRail-AI/checkrail" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3003

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 connectorhost --ingroup nodejs

COPY --from=deps /app ./
COPY --from=deps-dev /app/node_modules/tsx ./node_modules/tsx
COPY --from=deps-dev /app/node_modules/esbuild ./node_modules/esbuild
COPY --from=deps-dev /app/node_modules/@esbuild ./node_modules/@esbuild

# The license and third-party notices for every package installed above (and THIRD_PARTY_NOTICES.md).
COPY LICENSE ./
RUN --mount=type=bind,source=scripts/third-party-notices.mjs,target=/tmp/notices/scripts/third-party-notices.mjs \
    --mount=type=bind,source=THIRD_PARTY_NOTICES.md,target=/tmp/notices/THIRD_PARTY_NOTICES.md \
    node /tmp/notices/scripts/third-party-notices.mjs --installed --out THIRD_PARTY_NOTICES.txt
COPY apps/connector-host/src ./apps/connector-host/src

USER connectorhost
EXPOSE 3003
HEALTHCHECK --interval=30s --timeout=5s --start-period=20s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3003)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "--import", "tsx", "apps/connector-host/src/index.ts"]
