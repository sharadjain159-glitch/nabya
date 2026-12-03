import React from "react";
import {
  getGetAdminServiceReadinessAuditQueryKey,
  useGetAdminServiceReadinessAudit,
} from "@workspace/api-client-react";

import { useUser } from "@clerk/react";
import { getUserScopedQueryKey } from "@/lib/queryClient";

export function AdminServiceSetup() {
  const { user } = useUser();
  const { data, isLoading, isError, isFetching, refetch } =
    useGetAdminServiceReadinessAudit({
      query: {
        retry: false,
        enabled: Boolean(user?.id),
        queryKey: getUserScopedQueryKey(
          getGetAdminServiceReadinessAuditQueryKey(),
          user?.id,
          "admin",
        ),
      },
    });
  return (
    <section
      className="mt-8 rounded-2xl border border-border bg-card p-6"
      aria-labelledby="service-setup-title"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2
            id="service-setup-title"
            className="text-xl font-bold font-display"
          >
            Service booking setup
          </h2>
          <p className="mt-1 max-w-2xl text-sm text-muted-foreground">
            Check provider listings, account setup and available couriers before
            enabling a service. These checks do not approve profiles or turn on
            bookings.
          </p>
        </div>
        <button
          type="button"
          className="rounded-lg border border-border px-3 py-2 text-sm font-bold disabled:opacity-50"
          disabled={isFetching}
          onClick={() => void refetch()}
        >
          {isFetching ? "Refreshing…" : "Refresh setup"}
        </button>
      </div>
      {isLoading ? (
        <p className="mt-4 text-sm" role="status">
          Checking service setup…
        </p>
      ) : isError || !data ? (
        <p role="alert" className="mt-4 text-sm text-destructive">
          Service setup could not be checked. Refresh to retry; readiness is
          unknown.
        </p>
      ) : (
        <>
          <p className="mt-4 text-sm">
            <strong>{data.mode.toUpperCase()} account setup</strong> · Checked{" "}
            {new Date(data.generatedAt).toLocaleString()}. Stored account flags
            do not prove external Stripe verification or production readiness.
          </p>
          <div className="mt-4 grid gap-4 lg:grid-cols-2">
            {data.services.map((service) => (
              <article
                key={service.service}
                className="min-w-0 rounded-xl border border-border p-4"
                aria-label={`${service.service} booking setup`}
              >
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h3 className="text-base font-bold capitalize">
                    {service.service}
                  </h3>
                  <p className="text-xs text-muted-foreground">
                    Admin setting:{" "}
                    {service.configuredStatus.replaceAll("_", " ")}
                  </p>
                </div>
                <p className="mt-2 text-sm">
                  {service.service !== "rides" && (
                    <span>
                      {service.availableProviders} provider(s) with booking
                      setup complete.{" "}
                    </span>
                  )}
                  {service.service !== "trades" && (
                    <span>
                      {service.availableCouriers} available courier(s) with
                      account and service setup.
                    </span>
                  )}
                </p>
                {service.deliveryFee !== null && (
                  <p className="mt-1 text-sm text-muted-foreground">
                    Delivery fee: A${service.deliveryFee.toFixed(2)}
                  </p>
                )}
                <p className="mt-1 text-xs text-muted-foreground">
                  Address coverage
                  {service.service === "rides"
                    ? " and ride-tier eligibility are"
                    : " is"}{" "}
                  checked for each booking.
                </p>
                {service.issues.length > 0 ? (
                  <ul className="mt-3 list-disc space-y-1 pl-5 text-sm">
                    {service.issues.map((issue) => (
                      <li key={issue}>{issue}</li>
                    ))}
                  </ul>
                ) : (
                  <p className="mt-3 text-sm font-medium">
                    Stored setup checks passed. Verify the full service journey
                    before release.
                  </p>
                )}
                {service.service !== "rides" &&
                  (service.providers.length === 0 ? (
                    <p className="mt-3 text-sm text-muted-foreground">
                      No provider profiles yet. Invite a provider through the
                      onboarding process.
                    </p>
                  ) : (
                    <details className="mt-3">
                      <summary className="cursor-pointer text-sm font-bold">
                        Provider details ({service.providers.length})
                      </summary>
                      <ul className="mt-3 divide-y divide-border">
                        {service.providers.map((provider) => (
                          <li
                            key={provider.id}
                            className="min-w-0 py-3 text-sm break-words"
                          >
                            <p className="font-bold">{provider.name}</p>
                            <p className="mt-1 text-muted-foreground">
                              {provider.status.replaceAll("_", " ")} ·{" "}
                              {provider.listedOfferings} offering(s) ·{" "}
                              {data.mode.toUpperCase()} account setup{" "}
                              {provider.payoutSetupReady
                                ? "complete"
                                : "incomplete"}
                            </p>
                            {provider.issues.length > 0 ? (
                              <ul className="mt-2 list-disc space-y-1 pl-5">
                                {provider.issues.map((issue) => (
                                  <li key={issue}>{issue}</li>
                                ))}
                              </ul>
                            ) : (
                              <p className="mt-2">
                                Provider booking setup complete.
                              </p>
                            )}
                          </li>
                        ))}
                      </ul>
                    </details>
                  ))}
              </article>
            ))}
          </div>
        </>
      )}
    </section>
  );
}
