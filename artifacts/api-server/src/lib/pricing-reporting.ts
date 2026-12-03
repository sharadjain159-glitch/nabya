export type ReportResource = {
  id: string; type: "order" | "ride"; customerId: string; paymentId: string | null;
  createdAt?: Date; serviceCents: number; commissionCents: number; courierCommissionCents: number;
};
export type ReportPayment = {
  id: string; resourceId: string; resourceType: string; customerId: string; currency: string;
  amountCents: number; status: string; captureStatus: string; stripePaymentIntentId: string | null;
  stripeMode: string | null;
};

export type ReportMode = "test" | "live";
export type ModeFigures = {
  capturedCount: number;
  capturedServiceGrossCents: number;
  capturedCourierCommissionGrossCents: number;
  serviceByPeriod: { label: string; value: number }[];
  capturedCommissionGrossCents: number;
  customerFeeGrossCents: number;
  customerRefundedCents: number;
  refundReconciliationPendingCount: number;
  disputedGrossCents: number;
};

/**
 * Gross captured figures are not net revenue, Stripe transfers or bank payouts.
 * They are reported per Stripe mode and never summed across modes. Qualified
 * payments whose mode is NULL or unrecognised are excluded from every figure
 * and only counted in `excludedUnclassifiedPaymentCount`.
 */
export function pricingReport(
  resources: ReportResource[], payments: ReportPayment[],
  refunds: { paymentId: string; amountCents: number; status: string; stripeRefundId: string | null }[],
) {
  const qualified = payments.flatMap((payment) => {
    const resource = resources.find((row) => row.paymentId === payment.id &&
      row.id === payment.resourceId && row.type === payment.resourceType &&
      row.customerId === payment.customerId);
    if (!resource || payment.currency.toLowerCase() !== "aud" ||
        !["paid", "refunded", "partially_refunded", "disputed"].includes(payment.status) ||
        payment.captureStatus !== "succeeded" || !payment.stripePaymentIntentId) return [];
    return [{ payment, resource }];
  });
  const figuresFor = (mode: ReportMode): ModeFigures => {
    const rows = qualified.filter(({ payment }) => payment.stripeMode === mode);
    const ids = new Set(rows.map(({ payment }) => payment.id));
    const periods = new Map<string, number>();
    for (const { resource } of rows) {
      if (!resource.createdAt) continue;
      const date = new Intl.DateTimeFormat("en-CA", { year: "numeric", month: "2-digit", timeZone: "Australia/Sydney" }).formatToParts(resource.createdAt);
      const period = `${date.find(p => p.type === "year")!.value}-${date.find(p => p.type === "month")!.value}`;
      periods.set(period, (periods.get(period) ?? 0) + resource.serviceCents);
    }
    return {
      capturedServiceGrossCents: rows.reduce((sum, { resource }) => sum + resource.serviceCents, 0),
      capturedCourierCommissionGrossCents: rows.reduce((sum, { resource }) => sum + resource.courierCommissionCents, 0),
      serviceByPeriod: [...periods].sort(([a], [b]) => a.localeCompare(b)).map(([label, cents]) => ({ label, value: cents / 100 })),
      capturedCount: rows.length,
      capturedCommissionGrossCents: rows.reduce((sum, { resource }) =>
        sum + resource.commissionCents + resource.courierCommissionCents, 0),
      customerFeeGrossCents: rows.reduce((sum, { resource, payment }) =>
        sum + Math.max(0, payment.amountCents - resource.serviceCents), 0),
      customerRefundedCents: refunds.filter((refund) =>
        ids.has(refund.paymentId) && refund.status === "succeeded" && refund.stripeRefundId)
        .reduce((sum, refund) => sum + refund.amountCents, 0),
      refundReconciliationPendingCount: refunds.filter((refund) =>
        ids.has(refund.paymentId) && ["processing", "reconciliation_required"].includes(refund.status)).length,
      disputedGrossCents: rows.filter(({ payment }) => payment.status === "disputed")
        .reduce((sum, { payment }) => sum + payment.amountCents, 0),
    };
  };
  return {
    quotedCommissionCents: resources.reduce((sum, row) => sum + row.commissionCents + row.courierCommissionCents, 0),
    test: figuresFor("test"),
    live: figuresFor("live"),
    excludedUnclassifiedPaymentCount: qualified.filter(({ payment }) =>
      payment.stripeMode !== "test" && payment.stripeMode !== "live").length,
  };
}
