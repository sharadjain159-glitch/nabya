# NABYA on Railway

Use one GitHub-backed Railway service for the `staging-preview` branch. Set its root directory to `/` and use the repository `Dockerfile`. Clear any custom build or start commands left by the monorepo importer. The Docker image serves the website, `/admin`, and `/api` on the same origin. Set the Railway healthcheck path to `/api/healthz` and generate a domain for this service.

Set these variables in that Railway service.

| Variable | Staging value |
| --- | --- |
| `DATABASE_URL` | The separate Neon `nabya_test` connection string |
| `CLERK_SECRET_KEY` | The Clerk Development `sk_test_` key |
| `CLERK_PUBLISHABLE_KEY` | The matching Clerk Development `pk_test_` key |
| `VITE_CLERK_PUBLISHABLE_KEY` | The same publishable key supplied at Docker build time |
| `CHECKOUT_APP_ORIGIN` | The HTTPS Railway preview origin |

The staging schema must already exist. The API checks schema readiness at startup. Leave live payment credentials and switches unset. Only add Stripe test credentials when testing checkout. Keep all secrets in Railway variables.

Check `/api/healthz`, `/api/bootstrap`, `/`, and `/admin`. Verify a test provider submission appears in the admin dashboard before sharing the preview. The default preview uses `noindex` for website responses. Keep the customer-facing Replit domain attached to its existing deployment.
