import { SyntheticTaxStore } from "../lib/synthetic-tax-store";
import { createIsolatedTestReceiver } from "../lib/isolated-test-webhook";
// Dedicated secret ONLY: never reuse the marketplace's published endpoint secret.
if (process.env.NODE_ENV !== "test" || !process.env.NABYA_ISOLATED_TEST_WEBHOOK_SECRET) {
  console.error("Disabled: test runtime and dedicated isolated webhook secret required");
  process.exitCode = 1;
} else {
  const store = new SyntheticTaxStore();
  const server = createIsolatedTestReceiver(store, process.env.NABYA_ISOLATED_TEST_WEBHOOK_SECRET)
    .listen(4087, "127.0.0.1", () => console.log("Local-only TEST receipt collector; no financial executors"));
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => {
    server.close(() => { store.close(); process.exit(0); });
  });
}
