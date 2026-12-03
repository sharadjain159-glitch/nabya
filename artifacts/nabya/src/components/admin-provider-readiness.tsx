import React, { useCallback, useEffect, useState } from "react";
import { customFetch } from "@workspace/api-client-react";

type BookingArea = {
  postcodes: string[];
  jurisdictions: string[];
  polygon: Array<[number, number]>;
  expiresAt: string;
};
type Provider = {
  providerId: string;
  name: string;
  status: string;
  serviceArea: string;
  bookingReady: boolean;
  coverage: BookingArea | null;
};

export function AdminProviderReadiness() {
  const [providers, setProviders] = useState<Provider[] | null>(null);
  const [selected, setSelected] = useState("");
  const [postcodes, setPostcodes] = useState("");
  const [jurisdictions, setJurisdictions] = useState("");
  const [boundary, setBoundary] = useState("");
  const [expiry, setExpiry] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState("");
  const provider = providers?.find((p) => p.providerId === selected);
  const load = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    setMessage("");
    try {
      setProviders(
        await customFetch<Provider[]>("/api/admin/provider-readiness"),
      );
    } catch (error) {
      setProviders(null);
      setLoadError(
        `Unable to load providers. ${error instanceof Error ? error.message : "Please retry."}`,
      );
    } finally {
      setLoading(false);
    }
  }, []);
  useEffect(() => {
    void load();
  }, [load]);

  const choose = (id: string) => {
    const area = providers?.find((p) => p.providerId === id)?.coverage;
    setSelected(id);
    setPostcodes(area?.postcodes.join(", ") ?? "");
    setJurisdictions(area?.jurisdictions.join(", ") ?? "");
    setBoundary(area ? JSON.stringify(area.polygon) : "");
    setExpiry(area?.expiresAt.slice(0, 10) ?? "");
    setMessage("");
  };
  const save = async (disable = false) => {
    setBusy(true);
    setMessage("");
    try {
      const body = disable
        ? { enabled: false }
        : {
            postcodes: postcodes
              .split(",")
              .map((s) => s.trim())
              .filter(Boolean),
            jurisdictions: jurisdictions
              .split(",")
              .map((s) => s.trim().toUpperCase())
              .filter(Boolean),
            polygon: JSON.parse(boundary),
            expiresAt: new Date(`${expiry}T23:59:59Z`).toISOString(),
          };
      await customFetch(
        `/api/admin/provider-profiles/${encodeURIComponent(selected)}/coverage`,
        {
          method: "PUT",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      await load();
      setMessage(
        disable
          ? "Booking area disabled. Earlier configurations remain in its history."
          : "Booking area saved for the current approved profile. Both customer addresses will be checked.",
      );
    } catch (error) {
      setMessage(
        `Could not save the booking area. ${error instanceof Error ? error.message : "Check the boundary and expiry."}`,
      );
    } finally {
      setBusy(false);
    }
  };
  const field =
    "mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm";
  return (
    <section
      className="mt-8 rounded-2xl border border-border bg-card p-6"
      aria-label="Laundry provider readiness"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-xl font-bold font-display">
            Laundry booking areas
          </h2>
          <p className="mt-1 text-sm text-muted-foreground">
            Approve the provider first, then record its verified pickup and
            return area. Editing the provider profile requires a new area
            approval.
          </p>
        </div>
        <button
          type="button"
          className="rounded-lg border border-border px-3 py-2 text-sm font-bold"
          disabled={busy || loading}
          onClick={() => void load()}
        >
          Refresh providers
        </button>
      </div>
      {message && (
        <p role="status" className="mt-3 text-sm break-words">
          {message}
        </p>
      )}
      {loadError && <p role="alert" className="mt-3 text-sm text-destructive">{loadError}</p>}
      {providers === null ? (
        <p className="mt-4 text-sm">
          {loadError
            ? "Choose Refresh providers to retry."
            : "Loading providers…"}
        </p>
      ) : providers.length === 0 ? (
        <p className="mt-4 text-sm text-muted-foreground">
          No Laundry provider profiles yet. Onboard a provider through the
          existing review queue.
        </p>
      ) : (
        <>
          <label
            className="mt-4 block text-sm font-bold"
            htmlFor="coverage-provider"
          >
            Provider
          </label>
          <select
            id="coverage-provider"
            className={field}
            value={selected}
            disabled={busy}
            onChange={(e) => choose(e.target.value)}
          >
            <option value="">Choose a provider</option>
            {providers.map((p) => (
              <option key={p.providerId} value={p.providerId}>
                {p.name} — {p.bookingReady ? "Area ready" : "Area needs review"}
              </option>
            ))}
          </select>
          {provider && (
            <form
              className="mt-4 space-y-4"
              onSubmit={(e) => {
                e.preventDefault();
                void save();
              }}
            >
              <p className="text-sm break-words">
                Profile: {provider.status}. Service area: {provider.serviceArea}
                . Delivery fee remains A$0.00.
              </p>
              <fieldset
                disabled={busy || provider.status !== "active"}
                className="space-y-4 disabled:opacity-60"
              >
                <div className="grid gap-4 md:grid-cols-2">
                  <div>
                    <label
                      className="block text-sm font-bold"
                      htmlFor="coverage-postcodes"
                    >
                      Approved postcodes
                    </label>
                    <input
                      id="coverage-postcodes"
                      required
                      className={field}
                      value={postcodes}
                      onChange={(e) => setPostcodes(e.target.value)}
                      aria-describedby="coverage-postcode-help"
                    />
                    <span
                      id="coverage-postcode-help"
                      className="mt-1 block text-xs font-normal text-muted-foreground"
                    >
                      Separate four-digit postcodes with commas.
                    </span>
                  </div>
                  <div>
                    <label
                      className="block text-sm font-bold"
                      htmlFor="coverage-states"
                    >
                      States and territories
                    </label>
                    <input
                      id="coverage-states"
                      required
                      className={field}
                      value={jurisdictions}
                      onChange={(e) => setJurisdictions(e.target.value)}
                      aria-describedby="coverage-state-help"
                    />
                    <span
                      id="coverage-state-help"
                      className="mt-1 block text-xs font-normal text-muted-foreground"
                    >
                      Comma-separated codes: NSW, VIC, QLD, WA, SA, TAS, ACT,
                      NT.
                    </span>
                  </div>
                </div>
                <label
                  className="block text-sm font-bold"
                  htmlFor="coverage-expiry"
                >
                  Area approval expires (UTC)
                  <input
                    id="coverage-expiry"
                    required
                    type="date"
                    className={field}
                    value={expiry}
                    onChange={(e) => setExpiry(e.target.value)}
                  />
                </label>
                <div>
                  <label
                    className="block text-sm font-bold"
                    htmlFor="coverage-boundary"
                  >
                    Verified boundary coordinates
                  </label>
                  <textarea
                    id="coverage-boundary"
                    required
                    rows={4}
                    className={`${field} font-mono`}
                    value={boundary}
                    onChange={(e) => setBoundary(e.target.value)}
                    aria-describedby="coverage-boundary-help"
                  />
                  <span
                    id="coverage-boundary-help"
                    className="mt-1 block text-xs font-normal text-muted-foreground"
                  >
                    Paste the provider-approved polygon as JSON
                    longitude/latitude pairs. Repeat the first point at the end.
                    Use the verified boundary from the service-area evidence.
                  </span>
                </div>
                <button
                  type="submit"
                  className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground"
                >
                  {busy ? "Saving…" : "Save booking area"}
                </button>
              </fieldset>
              {provider.status !== "active" && (
                <p className="text-sm text-muted-foreground">
                  This provider must pass the existing approval review before
                  enabling bookings.
                </p>
              )}
              {provider.coverage && (
                <button
                  type="button"
                  className="rounded-lg border border-border px-4 py-2 text-sm font-bold"
                  disabled={busy}
                  onClick={() => void save(true)}
                >
                  Disable booking area
                </button>
              )}
            </form>
          )}
        </>
      )}
    </section>
  );
}
