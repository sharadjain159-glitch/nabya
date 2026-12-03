import { useState } from "react";
import { useUser } from "@clerk/react";
import { useQueryClient } from "@tanstack/react-query";
import {
  getListAdminNewsletterSubscribersQueryKey,
  getListAdminNewsletterSubscriberEventsQueryKey,
  useListAdminNewsletterSubscribers,
  useListAdminNewsletterSubscriberEvents,
  useSuppressAdminNewsletterSubscriber,
  type NewsletterSubscriberSegment,
  type NewsletterSubscriberStatus,
} from "@workspace/api-client-react";
import { getUserScopedQueryKey } from "@/lib/queryClient";

const buttonClass =
  "min-h-10 rounded-lg border border-border px-3 py-2 text-sm font-semibold disabled:opacity-50";

function displayDate(value: string | null | undefined) {
  if (!value) return "Not recorded";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "Not recorded" : date.toLocaleString("en-AU");
}

export function AdminNewsletter() {
  const { user } = useUser();
  const queryClient = useQueryClient();
  const [status, setStatus] = useState<NewsletterSubscriberStatus | "">("");
  const [segment, setSegment] = useState<NewsletterSubscriberSegment | "">("");
  const [selectedId, setSelectedId] = useState("");
  const [suppressionReason, setSuppressionReason] = useState("");
  const params = {
    ...(status ? { status } : {}),
    ...(segment ? { segment } : {}),
    limit: 100,
    offset: 0,
  };
  const list = useListAdminNewsletterSubscribers(params, {
    query: {
      enabled: Boolean(user?.id),
      queryKey: getUserScopedQueryKey(
        getListAdminNewsletterSubscribersQueryKey(params),
        user?.id,
        "admin",
      ),
      retry: false,
      refetchOnWindowFocus: false,
    },
  });
  const events = useListAdminNewsletterSubscriberEvents(selectedId, {
    query: {
      enabled: Boolean(user?.id && selectedId),
      queryKey: getUserScopedQueryKey(
        getListAdminNewsletterSubscriberEventsQueryKey(selectedId),
        user?.id,
        "admin",
      ),
      retry: false,
    },
  });
  const suppress = useSuppressAdminNewsletterSubscriber();

  const suppressSelected = () => {
    if (!selectedId || suppressionReason.trim().length < 3) return;
    if (!window.confirm("Suppress this address from future NABYA newsletter sending?")) return;
    suppress.mutate(
      { subscriberId: selectedId, data: { reason: suppressionReason.trim() } },
      {
        onSuccess: async () => {
          setSuppressionReason("");
          await queryClient.invalidateQueries({
            queryKey: getUserScopedQueryKey(
              getListAdminNewsletterSubscribersQueryKey(params),
              user?.id,
              "admin",
            ),
          });
          await queryClient.invalidateQueries({
            queryKey: getUserScopedQueryKey(
              getListAdminNewsletterSubscriberEventsQueryKey(selectedId),
              user?.id,
              "admin",
            ),
          });
        },
      },
    );
  };

  return (
    <section
      className="space-y-5 rounded-2xl border border-border bg-card p-4 sm:p-6"
      aria-labelledby="admin-newsletter-heading"
      data-testid="section-admin-newsletter"
    >
      <div>
        <h2 id="admin-newsletter-heading" className="text-2xl font-bold">
          Newsletter consent records
        </h2>
        <p className="mt-2 max-w-3xl text-sm text-muted-foreground">
          Restricted admin records for customer and independent-provider segments.
          Only confirmed, non-suppressed subscriptions may be used by a future
          authorized sender. No newsletter emails are sent by this workspace.
        </p>
      </div>

      <div className="grid gap-3 sm:grid-cols-2">
        <label className="text-sm font-semibold">
          Subscription status
          <select
            value={status}
            onChange={(event) =>
              setStatus(event.target.value as NewsletterSubscriberStatus | "")
            }
            className="mt-1 min-h-11 w-full rounded-lg border border-border bg-background px-3"
            data-testid="select-newsletter-status"
          >
            <option value="">All statuses</option>
            <option value="pending_confirmation">Pending confirmation</option>
            <option value="active">Confirmed</option>
            <option value="unsubscribed">Unsubscribed</option>
            <option value="suppressed">Suppressed</option>
          </select>
        </label>
        <label className="text-sm font-semibold">
          Audience segment
          <select
            value={segment}
            onChange={(event) =>
              setSegment(event.target.value as NewsletterSubscriberSegment | "")
            }
            className="mt-1 min-h-11 w-full rounded-lg border border-border bg-background px-3"
            data-testid="select-newsletter-segment"
          >
            <option value="">All audiences</option>
            <option value="customer_updates">Customer updates</option>
            <option value="provider_updates">Provider updates</option>
            <option value="both">Both</option>
          </select>
        </label>
      </div>

      {list.isPending && <p role="status">Loading consent records…</p>}
      {list.isError && (
        <p role="alert" className="text-sm text-destructive" data-testid="status-newsletter-admin-error">
          Newsletter records could not be loaded. Admin access and the database
          schema must be available.
        </p>
      )}
      {list.data && (
        <div className="space-y-3" data-testid="list-admin-newsletter-subscribers">
          <p className="text-sm text-muted-foreground" data-testid="text-newsletter-record-count">
            {list.data.total} matching records · showing {list.data.subscribers.length}
          </p>
          {list.data.subscribers.length === 0 ? (
            <p className="rounded-xl border border-dashed border-border p-5 text-sm text-muted-foreground">
              No newsletter consent records match these filters.
            </p>
          ) : (
            list.data.subscribers.map((subscriber) => (
              <article
                key={subscriber.id}
                className={`rounded-xl border p-4 ${selectedId === subscriber.id ? "border-primary bg-primary/5" : "border-border"}`}
                data-testid={`row-newsletter-subscriber-${subscriber.id}`}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <button
                    type="button"
                    onClick={() => setSelectedId(subscriber.id)}
                    className="min-w-0 text-left"
                    data-testid={`button-newsletter-details-${subscriber.id}`}
                  >
                    <span className="block break-all font-semibold">
                      {subscriber.email}
                    </span>
                    <span className="mt-1 block text-sm text-muted-foreground">
                      {subscriber.firstName || "No first name"} ·{" "}
                      {subscriber.segment.replaceAll("_", " ")} ·{" "}
                      {subscriber.status.replaceAll("_", " ")}
                    </span>
                  </button>
                  {subscriber.status !== "suppressed" && (
                    <span className="rounded-full bg-muted px-2.5 py-1 text-xs font-bold">
                      {subscriber.status === "active" ? "Confirmed" : "Not sendable"}
                    </span>
                  )}
                </div>
                <p className="mt-3 text-xs text-muted-foreground">
                  Consent {displayDate(subscriber.consentedAt)} · version{" "}
                  {subscriber.consentVersion} · source {subscriber.utmSource ?? "direct"}{" "}
                  {subscriber.utmCampaign ? `· campaign ${subscriber.utmCampaign}` : ""}
                </p>
                {selectedId === subscriber.id && (
                  <div className="mt-4 space-y-4 border-t border-border pt-4">
                    <div className="rounded-lg bg-background p-3">
                      <p className="text-xs font-semibold uppercase tracking-wide text-muted-foreground">
                        Recorded consent text
                      </p>
                      <p className="mt-2 text-sm" data-testid="text-newsletter-consent-copy">
                        {subscriber.consentText}
                      </p>
                      <p className="mt-2 text-xs text-muted-foreground">
                        Confirmed {displayDate(subscriber.confirmedAt)} · unsubscribed{" "}
                        {displayDate(subscriber.unsubscribedAt)}
                      </p>
                    </div>
                    {subscriber.status !== "suppressed" && (
                      <div className="flex flex-col gap-2 sm:flex-row">
                        <input
                          value={suppressionReason}
                          onChange={(event) => setSuppressionReason(event.target.value)}
                          maxLength={400}
                          minLength={3}
                          placeholder="Reason for suppression"
                          className="min-h-11 min-w-0 flex-1 rounded-lg border border-border bg-background px-3"
                          data-testid="input-newsletter-suppression-reason"
                        />
                        <button
                          type="button"
                          onClick={suppressSelected}
                          disabled={suppressionReason.trim().length < 3 || suppress.isPending}
                          className={buttonClass}
                          data-testid="button-newsletter-suppress"
                        >
                          {suppress.isPending ? "Saving…" : "Suppress"}
                        </button>
                      </div>
                    )}
                    {suppress.isError && (
                      <p role="alert" className="text-sm text-destructive">
                        Suppression could not be recorded.
                      </p>
                    )}
                    <div>
                      <h3 className="font-semibold">Consent and status history</h3>
                      {events.isPending && <p role="status" className="mt-2 text-sm">Loading history…</p>}
                      {events.isError && <p role="alert" className="mt-2 text-sm text-destructive">History is unavailable.</p>}
                      {events.data && (
                        <ol className="mt-2 space-y-2" data-testid="list-newsletter-events">
                          {events.data.map((event) => (
                            <li key={event.id} className="rounded-lg bg-background p-3 text-sm" data-testid={`row-newsletter-event-${event.id}`}>
                              <span className="font-semibold">{event.eventType.replaceAll("_", " ")}</span>
                              <span className="ml-2 text-muted-foreground">{displayDate(event.occurredAt)}</span>
                              <p className="mt-1 text-xs text-muted-foreground">
                                {event.previousStatus ?? "new"} → {event.status ?? "recorded"} · {event.actorType}
                              </p>
                            </li>
                          ))}
                        </ol>
                      )}
                    </div>
                  </div>
                )}
              </article>
            ))
          )}
        </div>
      )}
      <p className="text-xs text-muted-foreground">
        Pending confirmation, unsubscribed, and suppressed records must never be
        included in a send. Distributed abuse controls and an authorized email
        provider are still required before any campaign is sent.
      </p>
    </section>
  );
}
