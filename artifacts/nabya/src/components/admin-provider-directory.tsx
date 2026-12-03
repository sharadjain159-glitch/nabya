import { useState } from "react";
import { useUser } from "@clerk/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  customFetch,
  type ProviderProfileDetail,
} from "@workspace/api-client-react";
import { Search, ChevronDown, RefreshCw } from "lucide-react";

type Provider = ProviderProfileDetail & {
  stage: string | null;
  blockers: string[];
  approvalReady: boolean;
  rejectionReady: boolean;
  canStartReview: boolean;
  canSuspend: boolean;
  requiredChecks: string[];
  paymentSetup: {
    mode: string;
    ready: boolean;
    connected: boolean;
    status: string;
  };
};
type Directory = { mode: string; total: number; items: Provider[] };
const button =
  "rounded-lg border border-border bg-card px-3 py-2 text-sm font-semibold hover:bg-muted disabled:cursor-not-allowed disabled:opacity-50";
const field =
  "mt-1 w-full min-w-0 rounded-lg border border-border bg-background px-3 py-2 text-base";
const human = (text: string) => text.replaceAll("_", " ");

function ProviderReview({ profile }: { profile: Provider }) {
  const client = useQueryClient();
  const [reason, setReason] = useState(""),
    [evidence, setEvidence] = useState(""),
    [verified, setVerified] = useState(false);
  const [notice, setNotice] = useState("");
  const mutation = useMutation({
    mutationFn: async ({
      action,
    }: {
      action: "request_review" | "suspend" | "approve" | "reject" | "refresh";
    }) => {
      setNotice("");
      if (action === "refresh")
        return customFetch(
          `/api/admin/providers/${encodeURIComponent(profile.providerId)}/refresh-payment-setup`,
          { method: "POST" },
        );
      if (
        action === "suspend" &&
        !window.confirm(
          `Suspend ${profile.name}? Marketplace access will pause. Existing orders and payments are retained.`,
        )
      )
        return null;
      if (action === "approve" || action === "reject")
        return customFetch(
          `/api/admin/provider-profiles/${encodeURIComponent(profile.providerId)}/decision`,
          {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              decision: action,
              reason,
              checklist: action === "approve" ? profile.requiredChecks : [],
              evidenceReferences:
                action === "approve"
                  ? profile.requiredChecks.map((check) => ({
                      check,
                      reference: evidence,
                    }))
                  : [],
            }),
          },
        );
      return customFetch(
        `/api/admin/providers/${encodeURIComponent(profile.providerId)}/status`,
        {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ action, reason }),
        },
      );
    },
    onSuccess: async (data, { action }) => {
      if (data === null) return;
      await client.invalidateQueries({
        predicate: (query) =>
          typeof query.queryKey[0] === "string" &&
          (query.queryKey[0].startsWith("/api/admin") ||
            query.queryKey[0] === "/api/dashboard/summary"),
      });
      setVerified(false);
      setNotice(
        action === "refresh"
          ? "Stripe setup refreshed from Stripe. Check the current requirements below."
          : action === "approve"
            ? "Provider approved. Customer visibility still requires complete service and payment setup."
            : action === "reject"
              ? "Provider rejected. Existing orders and payments are retained."
              : action === "suspend"
                ? "Provider suspended."
                : "Application moved to admin review.",
      );
    },
  });
  const validReason = reason.trim().length >= 10;
  const pending = ["pending_review", "pending_compliance"].includes(
    profile.status,
  );
  return (
    <div
      className="border-t border-border bg-muted/20 p-4 sm:p-5"
      data-testid={`admin-provider-detail-${profile.providerId}`}
    >
      <dl className="grid gap-3 text-sm sm:grid-cols-2">
        <div>
          <dt className="text-muted-foreground">Provider reference</dt>
          <dd className="mt-1 break-all font-medium">{profile.providerId}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Contact</dt>
          <dd className="mt-1 break-all font-medium">
            {profile.contactEmail}
            <br />
            {profile.contactPhone}
          </dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Service area</dt>
          <dd className="mt-1 font-medium">{profile.serviceArea}</dd>
        </div>
        <div>
          <dt className="text-muted-foreground">Application stage</dt>
          <dd className="mt-1 font-medium capitalize">
            {profile.stage ? human(profile.stage) : "No linked application"}
          </dd>
        </div>
      </dl>
      <div className="mt-5 flex flex-wrap items-start justify-between gap-3 border-y border-border py-4">
        <div className="min-w-0 flex-1">
          <h4 className="font-semibold">
            Stripe {profile.paymentSetup.mode.toUpperCase()} setup
          </h4>
          <p className="mt-1 text-sm text-muted-foreground">
            {profile.paymentSetup.ready
              ? "Stored payment setup is complete. Refresh to check Stripe again."
              : profile.paymentSetup.connected
                ? "The connected Stripe account has outstanding requirements. The provider must finish payment setup in their Account page."
                : "No Stripe account is linked. Ask the provider to open Account and complete payment setup."}
          </p>
        </div>
        <button
          type="button"
          disabled={mutation.isPending || !profile.paymentSetup.connected}
          onClick={() => mutation.mutate({ action: "refresh" })}
          className={button}
        >
          Refresh Stripe status
        </button>
      </div>
      {profile.blockers.length > 0 && (
        <div className="mt-4 rounded-lg bg-amber-500/10 p-4 text-sm">
          <h4 className="font-semibold">Setup requirements</h4>
          <ul className="mt-2 list-disc space-y-1 pl-5">
            {profile.blockers.map((issue) => (
              <li key={issue}>{issue}</li>
            ))}
          </ul>
        </div>
      )}
      <details className="mt-4 text-sm">
        <summary className="cursor-pointer font-semibold">
          Offerings ({profile.offerings.length})
        </summary>
        <ul className="mt-2 divide-y divide-border">
          {profile.offerings.map((offering, i) => (
            <li key={i} className="flex justify-between gap-3 py-2">
              <span>{offering.name}</span>
              <span className="shrink-0 tabular-nums">
                A${offering.price.toFixed(2)}
              </span>
            </li>
          ))}
        </ul>
      </details>
      <label
        className="mt-5 block text-sm font-semibold"
        htmlFor={`provider-reason-${profile.providerId}`}
      >
        Decision reason{" "}
        <span className="font-normal text-muted-foreground">
          (at least 10 characters)
        </span>
        <textarea
          id={`provider-reason-${profile.providerId}`}
          value={reason}
          onChange={(event) => setReason(event.target.value)}
          maxLength={1000}
          rows={3}
          className={field}
        />
      </label>
      {pending && (
        <div className="mt-4 space-y-3 text-sm">
          <details>
            <summary className="cursor-pointer font-semibold">
              Required approval checks
            </summary>
            <ul className="mt-2 list-disc space-y-1 pl-5">
              {profile.requiredChecks.map((check) => (
                <li key={check} className="capitalize">
                  {human(check).replace("verified", "").trim()}
                </li>
              ))}
            </ul>
          </details>
          <label
            className="block font-semibold"
            htmlFor={`provider-evidence-${profile.providerId}`}
          >
            Evidence reference
            <input
              id={`provider-evidence-${profile.providerId}`}
              value={evidence}
              onChange={(event) => setEvidence(event.target.value)}
              maxLength={500}
              className={field}
            />
          </label>
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={verified}
              onChange={(event) => setVerified(event.target.checked)}
              className="mt-1 h-4 w-4 accent-primary"
            />
            <span>
              I completed every required approval check against genuine external
              evidence.
            </span>
          </label>
        </div>
      )}
      <div className="mt-5 flex flex-wrap gap-2">
        <button
          type="button"
          disabled={
            mutation.isPending ||
            !profile.canStartReview ||
            !validReason ||
            (pending && profile.stage === "under_review")
          }
          onClick={() => mutation.mutate({ action: "request_review" })}
          className={button}
        >
          {profile.status === "active" || profile.status === "suspended"
            ? "Return to review"
            : "Start review"}
        </button>
        {pending && (
          <>
            <button
              type="button"
              disabled={
                mutation.isPending ||
                !profile.approvalReady ||
                !validReason ||
                !verified ||
                !evidence.trim()
              }
              onClick={() => mutation.mutate({ action: "approve" })}
              className="rounded-lg bg-primary px-4 py-2 text-sm font-semibold text-primary-foreground hover:bg-primary/90 disabled:cursor-not-allowed disabled:opacity-50"
            >
              Approve provider
            </button>
            <button
              type="button"
              disabled={
                mutation.isPending || !profile.rejectionReady || !validReason
              }
              onClick={() => mutation.mutate({ action: "reject" })}
              className={button}
            >
              Reject application
            </button>
          </>
        )}
        {profile.canSuspend && (
          <button
            type="button"
            disabled={mutation.isPending || !validReason}
            onClick={() => mutation.mutate({ action: "suspend" })}
            className={`${button} text-destructive`}
          >
            Suspend provider
          </button>
        )}
      </div>
      {!validReason && (
        <p className="mt-2 text-xs text-muted-foreground">
          Add a decision reason to enable the available review actions.
        </p>
      )}
      {mutation.isPending && (
        <p role="status" className="mt-3 text-sm">
          Saving…
        </p>
      )}
      {mutation.isError && (
        <p role="alert" className="mt-3 break-words text-sm text-destructive">
          {mutation.error instanceof Error
            ? mutation.error.message
            : "The update could not be saved. Your input has been retained."}
        </p>
      )}
      {notice && (
        <p role="status" className="mt-3 text-sm font-medium">
          {notice}
        </p>
      )}
    </div>
  );
}

export function AdminProviderDirectory() {
  const { user } = useUser();
  const [draft, setDraft] = useState(""),
    [search, setSearch] = useState(""),
    [kind, setKind] = useState(""),
    [status, setStatus] = useState("");
  const [offset, setOffset] = useState(0),
    [selected, setSelected] = useState<string | null>(null);
  const params = new URLSearchParams({
    limit: "25",
    offset: String(offset),
    ...(search ? { q: search } : {}),
    ...(kind ? { kind } : {}),
    ...(status ? { status } : {}),
  });
  const query = useQuery({
    queryKey: ["/api/admin/providers", user?.id, search, kind, status, offset],
    retry: false,
    enabled: Boolean(user?.id),
    queryFn: ({ signal }) =>
      customFetch<Directory>("/api/admin/providers?" + params, { signal }),
  });
  const data = query.isError ? undefined : query.data;
  const reset = () => {
    setOffset(0);
    setSelected(null);
  };
  return (
    <section aria-labelledby="provider-directory-heading" className="min-w-0">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="provider-directory-heading" className="text-2xl font-bold">
            Providers
          </h2>
          <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
            Find any provider, review its setup and manage its status. Approval
            and Stripe readiness are separate requirements.
          </p>
        </div>
        <button
          type="button"
          onClick={() => void query.refetch()}
          disabled={query.isFetching}
          className={`${button} inline-flex items-center gap-2`}
        >
          <RefreshCw className="h-4 w-4" />
          {query.isFetching ? "Refreshing…" : "Refresh providers"}
        </button>
      </div>
      <form
        onSubmit={(event) => {
          event.preventDefault();
          reset();
          if (search === draft.trim()) void query.refetch();
          setSearch(draft.trim());
        }}
        className="mt-6 flex flex-wrap items-end gap-3"
      >
        <label
          className="min-w-0 flex-1 basis-60 text-sm font-semibold"
          htmlFor="provider-search"
        >
          Name, email or reference
          <input
            id="provider-search"
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={120}
            className={field}
            placeholder="Search providers"
          />
        </label>
        <label
          className="min-w-0 text-sm font-semibold"
          htmlFor="provider-service-filter"
        >
          Service
          <select
            id="provider-service-filter"
            value={kind}
            onChange={(event) => {
              setKind(event.target.value);
              reset();
            }}
            className={field}
          >
            <option value="">All services</option>
            {[
              "food",
              "pharmacy",
              "grocery",
              "parcel",
              "laundry",
              "trades",
              "shopping",
            ].map((value) => (
              <option key={value} value={value}>
                {human(value)}
              </option>
            ))}
          </select>
        </label>
        <label
          className="min-w-0 text-sm font-semibold"
          htmlFor="provider-status-filter"
        >
          Status
          <select
            id="provider-status-filter"
            value={status}
            onChange={(event) => {
              setStatus(event.target.value);
              reset();
            }}
            className={field}
          >
            <option value="">All statuses</option>
            {[
              "pending_review",
              "pending_compliance",
              "active",
              "suspended",
              "rejected",
            ].map((value) => (
              <option key={value} value={value}>
                {human(value)}
              </option>
            ))}
          </select>
        </label>
        <button
          type="submit"
          className={`${button} inline-flex items-center gap-2`}
        >
          <Search className="h-4 w-4" />
          Search
        </button>
        {(search || kind || status) && (
          <button
            type="button"
            className={button}
            onClick={() => {
              setDraft("");
              setSearch("");
              setKind("");
              setStatus("");
              reset();
            }}
          >
            Clear filters
          </button>
        )}
      </form>
      {query.isPending && (
        <p role="status" className="mt-6 text-sm">
          Loading providers…
        </p>
      )}
      {query.isError && (
        <div
          role="alert"
          className="mt-6 rounded-xl border border-border bg-card p-5"
        >
          <p className="font-semibold">Providers could not be loaded</p>
          <p className="mt-2 text-sm text-muted-foreground">
            {query.error instanceof Error
              ? query.error.message
              : "Retry with Refresh providers."}
          </p>
        </div>
      )}
      {data && (
        <>
          <p role="status" className="my-4 text-sm text-muted-foreground">
            {data.total} provider{data.total === 1 ? "" : "s"} ·{" "}
            {data.mode.toUpperCase()} payment setup
          </p>
          {data.items.length === 0 ? (
            <div className="rounded-xl border border-dashed border-border p-8 text-center">
              <h3 className="font-semibold">No providers match</h3>
              <p className="mt-2 text-sm text-muted-foreground">
                Clear the filters, or ask a provider to submit their profile
                through provider onboarding.
              </p>
            </div>
          ) : (
            <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
              {data.items.map((profile) => (
                <li
                  key={profile.providerId}
                  data-testid={`admin-provider-${profile.providerId}`}
                >
                  <button
                    type="button"
                    aria-expanded={selected === profile.providerId}
                    aria-controls={`provider-detail-${profile.providerId}`}
                    onClick={() =>
                      setSelected(
                        selected === profile.providerId
                          ? null
                          : profile.providerId,
                      )
                    }
                    className="grid w-full min-w-0 grid-cols-[minmax(0,1fr)_auto] items-center gap-3 p-4 text-left hover:bg-muted/40 sm:p-5"
                  >
                    <div className="min-w-0">
                      <h3 className="break-words font-semibold">
                        {profile.name}
                      </h3>
                      <div className="mt-2 flex flex-wrap gap-x-5 gap-y-1 text-sm text-muted-foreground">
                        <span className="capitalize">{profile.kind}</span>
                        <span className="capitalize">
                          {human(profile.status)}
                        </span>
                        <span>
                          Stripe{" "}
                          {profile.paymentSetup.ready ? "ready" : "incomplete"}
                        </span>
                        <span>
                          {profile.offerings.length} offering
                          {profile.offerings.length === 1 ? "" : "s"}
                        </span>
                      </div>
                    </div>
                    <ChevronDown
                      className={`h-5 w-5 shrink-0 text-muted-foreground transition-transform ${selected === profile.providerId ? "rotate-180" : ""}`}
                    />
                  </button>
                  {selected === profile.providerId && (
                    <div id={`provider-detail-${profile.providerId}`}>
                      <ProviderReview profile={profile} />
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
          <nav
            aria-label="Provider pages"
            className="mt-5 flex flex-wrap items-center gap-3"
          >
            <button
              type="button"
              className={button}
              disabled={offset === 0 || query.isFetching}
              onClick={() => {
                setOffset(Math.max(0, offset - 25));
                setSelected(null);
              }}
            >
              Previous providers
            </button>
            <span className="text-sm">Page {Math.floor(offset / 25) + 1}</span>
            <button
              type="button"
              className={button}
              disabled={
                offset + data.items.length >= data.total || query.isFetching
              }
              onClick={() => {
                setOffset(offset + 25);
                setSelected(null);
              }}
            >
              Next providers
            </button>
          </nav>
        </>
      )}
    </section>
  );
}
