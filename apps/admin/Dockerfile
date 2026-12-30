# syntax=docker/dockerfile:1
# Admin UI — Next.js standalone production image (Coolify build pack: Dockerfile, and self-hosted / compose).
# Build context: the repo root.   docker build -f apps/admin/Dockerfile -t checkrail-admin .
#
# The runner holds only the standalone output (server.js + the traced node_modules),
# the static assets and nothing else. Its traced node_modules is copied before the
# compiled code, so a code-only change re-uploads ~10 MB, not ~60 MB. Cache mounts
# keep the npm cache and Next's build cache out of every layer.

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS base
RUN npm i -g npm@12.2.0
WORKDIR /app

FROM base AS deps
ARG TARGETARCH
COPY package.json package-lock.json .npmrc ./
COPY apps/admin/package.json apps/admin/
COPY packages/manifest-schema/package.json packages/manifest-schema/
COPY packages/mcp-governance/package.json packages/mcp-governance/
# The full install (tailwind, typescript, … are build-time): none of it reaches the runner.
RUN --mount=type=cache,id=npm-${TARGETARCH},target=/root/.npm,sharing=locked \
    npm ci --workspace=@checkrail-ai/admin --include-workspace-root

FROM deps AS builder
# Notices for the admin's production dependencies: the standalone output drops their license
# files. Before the sources, so it only reruns when the install changes.
RUN --mount=type=bind,source=scripts/third-party-notices.mjs,target=/tmp/notices/scripts/third-party-notices.mjs \
    --mount=type=bind,source=THIRD_PARTY_NOTICES.md,target=/tmp/notices/THIRD_PARTY_NOTICES.md \
    node /tmp/notices/scripts/third-party-notices.mjs --workspace apps/admin --out THIRD_PARTY_NOTICES.txt
# `deps` already is the whole install, not just /app/node_modules: npm nests a dependency
# under apps/admin/node_modules whenever it cannot hoist it (better-auth today), and a
# copy of the root tree alone silently drops it — "Can't resolve 'better-auth/react'".
COPY version.txt ./
COPY apps/admin ./apps/admin
COPY packages/manifest-schema ./packages/manifest-schema
COPY packages/mcp-governance ./packages/mcp-governance
# Only a fallback: the layout renders API_URL (read per request, at runtime) into a meta
# tag the browser prefers. Self-hosted compose still passes it.
ARG NEXT_PUBLIC_API_URL=http://localhost:3001
ENV NEXT_PUBLIC_API_URL=$NEXT_PUBLIC_API_URL
ENV NEXT_TELEMETRY_DISABLED=1
ARG TARGETARCH
# Admin sets images.unoptimized=true and never uses next/image; drop unused sharp/libvips binaries (LGPL-3.0).
RUN --mount=type=cache,id=next-admin-${TARGETARCH},target=/app/apps/admin/.next/cache,sharing=locked \
    npm run build --workspace=@checkrail-ai/admin && \
    rm -rf apps/admin/.next/standalone/node_modules/sharp apps/admin/.next/standalone/node_modules/@img

FROM node:24-alpine@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f AS runner
LABEL org.opencontainers.image.source="https://github.com/CheckRail-AI/checkrail" \
      org.opencontainers.image.licenses="AGPL-3.0-only"
WORKDIR /app
ENV NODE_ENV=production
ENV NEXT_TELEMETRY_DISABLED=1
ENV PORT=3000
ENV HOSTNAME=0.0.0.0
# Runtime override for Coolify preview (see getApiUrl in src/lib/utils.ts)
# API_URL=

RUN addgroup --system --gid 1001 nodejs && \
    adduser --system --uid 1001 nextjs --ingroup nodejs

# Static application code and dependencies stay root-owned (read-only for nextjs).
COPY --from=builder /app/apps/admin/.next/standalone/node_modules ./node_modules
COPY LICENSE ./
COPY --from=builder /app/THIRD_PARTY_NOTICES.txt ./
COPY --from=builder --exclude=node_modules /app/apps/admin/.next/standalone ./
COPY --from=builder /app/apps/admin/.next/static ./apps/admin/.next/static
RUN mkdir -p /app/apps/admin/.next/cache && chown -R nextjs:nodejs /app/apps/admin/.next/cache

# What the About dialog shows next to the version. Last, so a new commit rebuilds no other layer.
ARG GIT_SHA=
ENV GIT_SHA=$GIT_SHA

USER nextjs
EXPOSE 3000
# Follows PORT, so it holds when Coolify overrides the port.
HEALTHCHECK --interval=10s --timeout=5s --start-period=30s --retries=3 \
  CMD node -e "fetch('http://127.0.0.1:'+(process.env.PORT||3000)+'/api/health').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))"
CMD ["node", "apps/admin/server.js"]
