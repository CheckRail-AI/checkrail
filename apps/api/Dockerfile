# syntax=docker/dockerfile:1
# Control plane API — Coolify (build pack: Dockerfile) and self-hosted / compose image.
# Build context: the repo root.   docker build -f apps/api/Dockerfile -t checkrail-api .
#
# Layers are ordered by how often they change, so a source-only deploy re-uploads a
# few MB instead of node_modules (~500 MB):
#   base      npm 12.2.0, installed once (same instruction in all three Dockerfiles,
#             so one builder caches it for all of them)
#   deps      production install from the lockfile; unchanged until a dependency changes
#   deps-dev  full install: only a source of tsx/esbuild and of `prisma generate`; not shipped
#   runtime   node_modules, then the generated client, then sources
# The npm cache lives in a cache mount and never reaches an image layer.
#
# inventory-schema pulls in adapters-* at import time (drift/scan), so those
# workspace packages must exist in the runtime image — not just package.json.

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN npm i -g npm@12.2.0
WORKDIR /app

# Manifests, lockfile and .npmrc (the supply-chain policy) only: the install layers
# below are rebuilt when these change and not otherwise.
FROM base AS manifests
COPY package.json package-lock.json .npmrc ./
COPY apps/api/package.json apps/api/
COPY packages/manifest-schema/package.json packages/manifest-schema/
COPY packages/credential-broker/package.json packages/credential-broker/
COPY packages/mcp-governance/package.json packages/mcp-governance/
COPY packages/database/package.json packages/database/
COPY packages/inventory-schema/package.json packages/inventory-schema/
COPY packages/adapters-shared/package.json packages/adapters-shared/
COPY packages/adapters-cursor/package.json packages/adapters-cursor/
COPY packages/adapters-claude-code/package.json packages/adapters-claude-code/
COPY packages/adapters-gemini-cli/package.json packages/adapters-gemini-cli/
COPY packages/adapters-antigravity/package.json packages/adapters-antigravity/
COPY packages/adapters-opencode/package.json packages/adapters-opencode/
COPY packages/adapters-vscode/package.json packages/adapters-vscode/
COPY packages/adapters-copilot-cli/package.json packages/adapters-copilot-cli/
COPY packages/adapters-codex/package.json packages/adapters-codex/

FROM manifests AS deps
ARG TARGETARCH
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/api --include-workspace-root --omit=dev

FROM manifests AS deps-dev
ARG TARGETARCH
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/api --include-workspace-root

# The client is written to apps/api/src/generated, outside node_modules, so it can be
# generated here and copied: this layer only changes with the schema, and the runtime
# never needs the generator. ponytail: no start-time `generate` / PRISMA_GENERATED switch,
# because the start path never generates (Railpack does it in its build step).
FROM deps-dev AS generate
COPY apps/api/prisma apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/
COPY packages/database/prisma.config.ts packages/database/
RUN npm run db:generate --workspace=@checkrail-ai/database
RUN DATABASE_URL=postgresql://build:build@localhost:5432/build?schema=public \
    npm run db:generate --workspace=@checkrail-ai/api

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runtime
LABEL org.opencontainers.image.source="https://github.com/CheckRail-AI/checkrail" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
ENV NODE_ENV=production
ENV PORT=3001
ENV BLOB_LOCAL_ROOT=/data/blobs

# SkillPack ingest shells out to git / zip / unzip (see skill-pack-ingest/).
RUN apk add --no-cache git zip unzip && \
    addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 mcpe --ingroup nodejs && \
    mkdir -p /data/blobs && chown mcpe:nodejs /data/blobs

# Production dependencies, including each workspace's own node_modules (npm nests
# what it cannot hoist). Everything below only overlays source on this tree.
COPY --from=deps /app ./
# tsx runs the TypeScript source and the Prisma CLI runs `migrate deploy` before the
# server listens (docker-entrypoint.sh). tsx and
# esbuild are devDependencies, so --omit=dev drops them: copy them from deps-dev.
# (The prisma CLI itself stays in the production tree: npm keeps it as a transitive dependency.)
COPY --from=deps-dev /app/node_modules/tsx ./node_modules/tsx
COPY --from=deps-dev /app/node_modules/esbuild ./node_modules/esbuild
COPY --from=deps-dev /app/node_modules/@esbuild ./node_modules/@esbuild

# The license and third-party notices for every package installed above (and THIRD_PARTY_NOTICES.md).
COPY LICENSE ./
RUN --mount=type=bind,source=scripts/third-party-notices.mjs,target=/tmp/notices/scripts/third-party-notices.mjs \
    --mount=type=bind,source=THIRD_PARTY_NOTICES.md,target=/tmp/notices/THIRD_PARTY_NOTICES.md \
    node /tmp/notices/scripts/third-party-notices.mjs --installed --out THIRD_PARTY_NOTICES.txt

COPY --from=generate /app/apps/api/src/generated ./apps/api/src/generated
COPY --from=generate /app/packages/database/src/generated ./packages/database/src/generated
COPY apps/api/prisma ./apps/api/prisma
COPY apps/api/prisma.config.ts apps/api/
COPY packages/manifest-schema ./packages/manifest-schema
COPY packages/credential-broker ./packages/credential-broker
COPY packages/mcp-governance ./packages/mcp-governance
COPY packages/database ./packages/database
COPY packages/inventory-schema ./packages/inventory-schema
COPY packages/adapters-shared ./packages/adapters-shared
COPY packages/adapters-cursor ./packages/adapters-cursor
COPY packages/adapters-claude-code ./packages/adapters-claude-code
COPY packages/adapters-gemini-cli ./packages/adapters-gemini-cli
COPY packages/adapters-antigravity ./packages/adapters-antigravity
COPY packages/adapters-opencode ./packages/adapters-opencode
COPY packages/adapters-vscode ./packages/adapters-vscode
COPY packages/adapters-copilot-cli ./packages/adapters-copilot-cli
COPY packages/adapters-codex ./packages/adapters-codex
COPY scripts/bootstrap-self-hosted-admin.ts scripts/sign-in-link.ts ./scripts/
COPY --chmod=755 apps/api/docker-entrypoint.sh /entrypoint.sh
# First-party SkillPacks seeded into every org (task 14).
COPY apps/api/skill-packs ./apps/api/skill-packs
# Source last: the only layer that changes on a code-only deploy.
COPY apps/api/src ./apps/api/src
# What the console's About dialog shows. Last, so a new commit rebuilds no other layer.
COPY version.txt ./
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA

USER mcpe
EXPOSE 3001
# Follows PORT, so it holds when Coolify (or compose) overrides the port.
HEALTHCHECK --interval=30s --timeout=5s --start-period=60s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3001)+'/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
# Migrates, then listens: a failed migration exits before the container turns healthy.
ENTRYPOINT ["/entrypoint.sh"]
