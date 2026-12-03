FROM node:24-bookworm-slim AS build
WORKDIR /app
RUN npm install --global pnpm@11.2.2
COPY . .
RUN pnpm install --frozen-lockfile

ARG VITE_CLERK_PUBLISHABLE_KEY
RUN case "$VITE_CLERK_PUBLISHABLE_KEY" in pk_test_*) ;; *) echo 'Set VITE_CLERK_PUBLISHABLE_KEY to a Clerk development key' >&2; exit 1 ;; esac \
  && NODE_ENV=production PORT=8080 BASE_PATH=/ pnpm --filter @workspace/nabya build \
  && pnpm --filter @workspace/api-server build

FROM node:24-bookworm-slim
WORKDIR /app
ENV NODE_ENV=production \
    PORT=8080 \
    NABYA_WEB_ROOT=/app/web \
    NABYA_LIVE_PAYMENTS_ENABLED=false \
    NABYA_LIVE_ONBOARDING_ENABLED=false \
    NABYA_LIVE_WEBHOOK_RECEIPTS_ENABLED=false
COPY --from=build --chown=node:node /app/artifacts/api-server/dist /app/api
COPY --from=build --chown=node:node /app/artifacts/nabya/dist/public /app/web
USER node
CMD ["node", "/app/api/index.mjs"]
