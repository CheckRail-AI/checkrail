# @checkrail-ai/admin

Next.js admin console for bundle lifecycle, security review, org settings, connectors, tool policy, activity, and device inventory.

## Dev

```bash
# Terminal 1 — API + Postgres
docker compose up -d
npm -w @checkrail-ai/api run start

# Terminal 2 — seed (once)
npm run seed

# Terminal 3 — admin UI
cp apps/admin/.env.example apps/admin/.env.local
npm -w @checkrail-ai/admin run dev
```

Open http://localhost:3000 and sign in with a seeded email from `./scripts/seed-local-dev.sh`. There are no passwords: use **Continue with email** and open the link in Mailpit (http://localhost:8025); see [TEST.md](../../TEST.md).

## E2E

Requires API running with seed data:

```bash
RUN_E2E=1 npm -w @checkrail-ai/admin run test:e2e
```
