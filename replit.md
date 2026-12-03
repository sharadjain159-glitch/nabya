# NABYA Marketplace

Australian marketplace for Food, Pharmacy, Grocery, Shopping, Parcel, Laundry, Trades and Rides. Customers use authenticated checkout; independent providers and couriers onboard through reviewed applications and Stripe Connect.

## Replit application

Existing project: https://replit.com/@maduchukwuchukw/NABYA-Marketplace

The root `.replit` uses the application router. Each artifact owns its development and production commands:

- `artifacts/api-server/.replit-artifact/artifact.toml`: API on port 8080, `/api`, startup health check `/api/healthz`, esbuild ESM output at `artifacts/api-server/dist/index.mjs`.
- `artifacts/nabya/.replit-artifact/artifact.toml`: Vite frontend on development port 21266; production serves `artifacts/nabya/dist/public` with an SPA fallback.
- Both production builds run `node scripts/release/check-release.mjs --publish` before compilation. The guard requires application validation and a matching reviewed-source manifest; source drift blocks publication. It does not approve the actual production migration.

## Commands

- `pnpm install --frozen-lockfile`: reproducible dependency install.
- `pnpm run typecheck`: workspace TypeScript checks.
- `pnpm run build`: typecheck and build workspace packages; this is a compilation check, not publication approval.
- `pnpm --filter @workspace/nabya test`: frontend checks.
- `pnpm --filter @workspace/api-server test`: API suite, only against a separate disposable local database; tests mutate fixtures.
- `node --test scripts/release/*.test.mjs scripts/operations/*.test.mjs`: release/configuration regressions.
- `pnpm --filter @workspace/api-server run test:live-paths`: eight synthetic LIVE-mode financial journeys, only against a disposable loopback TEST database; no external Stripe requests.
- `pnpm --filter @workspace/api-server run preflight:live`: read-only environment/database preflight; never prints secret values. A pass is not evidence of actual payment, fulfilment, refund or bank payout success.
- `pnpm --filter @workspace/api-server run schema:release`: read-only required-schema inspection across all exported application tables. See `docs/migrations/replit-release-workflow.md` for the managed Publish migration process.

## Production configuration

Use Replit Secrets for values; never commit them. Required configuration includes `DATABASE_URL`, production Clerk keys (`CLERK_SECRET_KEY`, `CLERK_PUBLISHABLE_KEY`, build-time `VITE_CLERK_PUBLISHABLE_KEY`), canonical app origin and allowed origins. Follow the authentication configuration in the source for Clerk proxy/host settings.

Stripe TEST configuration uses `STRIPE_SECRET_KEY` and `STRIPE_WEBHOOK_SECRET`. LIVE uses distinct `STRIPE_LIVE_SECRET_KEY` and `STRIPE_LIVE_WEBHOOK_SECRET`, with separate connected-account fields and persisted payment modes. Receipt-only webhook configuration is separate and does not process financial events. Never substitute TEST credentials, IDs or payment evidence for LIVE.

`NABYA_LIVE_PAYMENTS_ENABLED=true` alone does not enable payments: production environment, the financial source review gate, eligible genuine partners and service readiness checks must also pass. `NABYA_LIVE_ONBOARDING_ENABLED=true` enables genuine LIVE partner onboarding in production independently of charging. `NABYA_NEW_PAYMENTS_PAUSED=true` pauses checkout while preserving historical reconciliation; already issued Sessions require separate expiry. Review `docs/live-cutover-runbook.md` and the actual target configuration before cutover. A transfer to a Stripe connected balance is not evidence of bank arrival.

## Database and private files

Git sync installs locked dependencies only. It never pushes a schema. Review the actual production schema delta and a restorable backup before applying migrations; see `docs/migrations/MIGRATIONS_PENDING.md`. Preserve payment history and nullable legacy payment modes. Do not run development schema pushes or fixture resets against production.

`docs/launch-readiness/` is private local-only material. Both Git and Replit deployment exclusions protect it. Do not upload, commit or deploy that directory, local environment files, browser sessions or verification artifacts.

## Code locations

- `artifacts/nabya`: React customer, partner, courier and admin experiences.
- `artifacts/api-server`: Express API, auth, marketplace lifecycle and financial reconciliation.
- `lib/api-spec/openapi.yaml`: API contracts; regenerate with `pnpm --filter @workspace/api-spec run codegen`.
- `lib/db/src/schema`: PostgreSQL/Drizzle schema.
- `artifacts/nabya/src/index.css`: shared UI tokens and styling.

Support contact: nabyaaustralia@gmail.com. Provider onboarding, regulatory evidence and availability checks remain enforced; installing the app does not create real partners.
