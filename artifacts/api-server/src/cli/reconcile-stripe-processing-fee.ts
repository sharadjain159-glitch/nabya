import { pool } from "@workspace/db";
import { reconcileStripeProcessingFee } from "../lib/stripe-connect";

// Operator-only development reconciliation. The helper uses Stripe GETs and
// writes a verified fee to the local attempt; it cannot create a charge or
// transfer. Production environments must never run this command.
async function main() {
  if (process.env.NODE_ENV !== "development") {
    throw new Error("Stripe fee reconciliation is development-only");
  }
  const paymentId = process.argv[2];
  if (!paymentId || process.argv.length !== 3) {
    throw new Error("Usage: reconcile:stripe-fee <payment-attempt-id>");
  }
  const result = await reconcileStripeProcessingFee(paymentId);
  console.log(
    JSON.stringify({
      paymentId: result.paymentId,
      processingFeeCents: result.stripeProcessingFeeCents,
      stripeChargeId: result.stripeChargeId,
      stripeBalanceTransactionId: result.stripeBalanceTransactionId,
      alreadyRecorded: result.alreadyRecorded,
    }),
  );
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : "Reconciliation failed");
  process.exitCode = 1;
} finally {
  await pool.end();
}