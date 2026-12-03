# NABYA browser regression tests

These tests use real Clerk sessions for four disposable, non-production accounts.
The automated CI workflow creates uniquely named customer, provider, courier, and
admin users in the Clerk development tenant for one run, assigns the provider and
courier ownership in a disposable database, and deletes those users in cleanup.
Credentials are passed through the runner environment only; they are never checked
into source control.

CI jobs that are intended to exercise the signed-in scenarios should set
`NABYA_E2E_REQUIRE_ACCOUNTS=true`; without it, environments that do not have the
dedicated account variables configured run only the safe signed-out smoke and
report the signed-in scenarios as skipped. The repository workflow
`.github/workflows/nabya-e2e.yml` sets this flag and the isolated mutation flags
automatically after provisioning fresh test data.

## Safe defaults

The Playwright config refuses known published Replit hosts and any remote target
unless it is explicitly labeled `staging`. Lifecycle tests are skipped unless the
target is also explicitly marked as disposable data with
`NABYA_E2E_MUTATIONS=isolated` and `NABYA_E2E_ISOLATED_DATA=true`.

The workflow requires these secrets in the `nabya-e2e` CI environment:

- `CLERK_SECRET_KEY` for creating and deleting disposable users in the Clerk
  development tenant (it must be a `sk_test_...` key)
- `NABYA_E2E_BASE_URL` for the non-production staging app
- `NABYA_E2E_DATABASE_URL` for the isolated staging database

The setup also accepts `NABYA_E2E_EMAIL_DOMAIN` and
`NABYA_E2E_ACCOUNT_PASSWORD` as runner environment variables when a Clerk
instance has special email or password policy requirements. Do not put
credentials in this file or in source control.

To run the same setup locally, use a disposable database and write the generated
environment to a temporary file:

```sh
export NABYA_E2E_ENV_FILE="$(mktemp)"
NABYA_E2E_ENV=staging \
NABYA_E2E_BASE_URL=https://your-staging-host.example \
NABYA_E2E_DATABASE_URL="$DISPOSABLE_DATABASE_URL" \
NABYA_E2E_CONFIRM_DISPOSABLE_DATA=true \
NABYA_E2E_MUTATIONS=isolated \
NABYA_E2E_ISOLATED_DATA=true \
pnpm run e2e:prepare
set -a
. "$NABYA_E2E_ENV_FILE"
set +a
DATABASE_URL="$NABYA_E2E_DATABASE_URL" \
pnpm --filter @workspace/api-server run e2e:reset
NABYA_E2E_REQUIRE_ACCOUNTS=true pnpm test:e2e
pnpm run e2e:cleanup
rm -f "$NABYA_E2E_ENV_FILE"
```

The reset command clears orders, rides, and ownership rows before assigning the
fresh provider and courier accounts. It does not change commission settings; with
no stored setting the app uses the default 14% commission. Never set
those mutation flags for a published or production database. The
suite listens for browser console errors, uncaught page errors, failed requests,
and server failures (HTTP 5xx), failing the run when any appear.

Install Chromium and its runtime libraries once on a test runner with:

```sh
pnpm exec playwright install chromium
```

When a system `chromium` binary is available, the config uses it; set
`NABYA_E2E_BROWSER_PATH` to override that selection.

## Pending-provider regression

To exercise the read-only pending-profile regression, provide
`NABYA_E2E_PENDING_PROVIDER_EMAIL` and `NABYA_E2E_PENDING_PROVIDER_PASSWORD`
for a dedicated applicant who already owns a pending profile. The check verifies
application status, edit controls, setup links, and the locked category without
submitting changes. It skips when those credentials are absent.

Clerk development test addresses ending in `+clerk_test@...` can use the
explicit `NABYA_E2E_TEST_EMAIL_CODE` runner variable for a new-device verification
challenge. The helper enters that code through the real Clerk UI. Never provide
real email verification codes or production accounts to this test runner.

### Public usability regressions

`usability.spec.mjs` checks cart keyboard behaviour, mobile catalogue access and direct access to mobile support.
It does not submit bookings, payments or profile changes. It requires an open,
configured Food and Grocery catalogue; a missing catalogue is explicitly skipped.
Use the existing local TEST app:

```sh
NABYA_E2E_BASE_URL=http://localhost:3000 pnpm exec playwright test \
  --config artifacts/nabya/playwright.config.mjs artifacts/nabya/e2e/usability.spec.mjs
```

Set `NABYA_E2E_BROWSER_PATH` if Chromium is installed outside Playwright's default
location. Production targets remain refused by the shared configuration.
