import { useEffect } from "react";
import { useClerk } from "@clerk/react";
import { useLocation } from "wouter";
import { customFetch, setFirstPartyHeaders, type ConversionIntentInput } from "@workspace/api-client-react";
import { attributionHeaders, initializeAttribution, setAttributionIdentity } from "./conversion-attribution";
import { allowsOptional, COOKIE_CHANGED } from "../legal/cookie-preferences";
import { trackPixelEvent } from "./meta-pixel";

const debugRecords: Array<Record<string, unknown>> = [];
let navigationPath = "";
let navigationId = 0;
const recordedViews = new Set<string>();
function diagnostic(record: Record<string, unknown>) {
  if (!import.meta.env.DEV) return;
  try {
    if (sessionStorage.getItem("nabya:conversion-debug") !== "1") return;
    debugRecords.push(record);
    if (debugRecords.length > 100) debugRecords.shift();
    Object.assign(window, { nabyaConversionDebug: { records: () => structuredClone(debugRecords), externalDelivery: false } });
  } catch { /* Diagnostics must not affect business UI. */ }
}
initializeAttribution();
setFirstPartyHeaders(attributionHeaders);

export async function trackConversionIntent(name: ConversionIntentInput["name"], service: ConversionIntentInput["service"], attemptId: string) {
  if (!allowsOptional("performance")) return;
  try {
    await customFetch("/api/conversions/intents", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ name, service, attemptId }),
    });
    // The browser knows the intent ID, not whether the durable server event was
    // recorded. Authoritative event keys/outcomes are in server diagnostics.
    diagnostic({ name, intentId: attemptId, origin: "client_intent", environment: "development", service, result: "ingestion_accepted" });
  } catch { diagnostic({ name, result: "tracking_unavailable" }); }
}

/** Render only in the successful service experience, never loading/error UI. */
export function ConversionServiceView({ service }: { service: ConversionIntentInput["service"] }) {
  useEffect(() => {
    const key = `${navigationId}:${service}`;
    if (recordedViews.has(key)) return;
    recordedViews.add(key);
    if (recordedViews.size > 100) recordedViews.delete(recordedViews.values().next().value!);
    trackPixelEvent("ViewContent", { content_category: service });
    try { void trackConversionIntent("ServiceViewed", service, crypto.randomUUID()); } catch { /* Optional. */ }
  }, [service]);
  return null;
}

const signupKey = "nabya:completed-signup-signal";
export function ConversionLifecycle() {
  const clerk = useClerk();
  const [path] = useLocation();
  useEffect(() => {
    const refresh = () => initializeAttribution();
    window.addEventListener(COOKIE_CHANGED, refresh);
    return () => window.removeEventListener(COOKIE_CHANGED, refresh);
  }, []);
  // Observe navigation at the shell, including routes without service views.
  // Remounts during data refresh and StrictMode remain the same genuine view.
  if (path !== navigationPath) { navigationPath = path; navigationId += 1; }
  useEffect(() => {
    let sending: string | null = null;
    return clerk.addListener(({ client, user, session }) => {
      if (!client) return;
      setAttributionIdentity(user?.id ?? null);
      if (!allowsOptional("performance")) {
        try { sessionStorage.removeItem(signupKey); } catch { /* Optional storage. */ }
        return;
      }
      const signUp = client.signUp;
      try {
        // Supported lifecycle: complete SignUpResource with created user/session.
        // Do not infer signup from a new session or a recently visited page.
        if (signUp.status === "complete" && signUp.id && signUp.createdUserId && signUp.createdSessionId) {
          sessionStorage.setItem(signupKey, JSON.stringify({
            signUpId: signUp.id, userId: signUp.createdUserId, sessionId: signUp.createdSessionId, at: Date.now(),
          }));
        }
        const pending = JSON.parse(sessionStorage.getItem(signupKey) || "null");
        if (!pending || Date.now() - pending.at > 10 * 60_000) { sessionStorage.removeItem(signupKey); return; }
        if (!user || !session) return;
        if (pending.userId !== user.id || pending.sessionId !== session.id) {
          sessionStorage.removeItem(signupKey); return;
        }
        if (sending === pending.signUpId) return;
        sending = pending.signUpId;
        void customFetch("/api/conversions/signup", {
          method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ signUpId: pending.signUpId }),
        }).then(() => {
          sessionStorage.removeItem(signupKey);
          trackPixelEvent("CompleteRegistration");
          diagnostic({ name: "CustomerSignup", origin: "clerk_signup", result: "accepted_or_suppressed" });
        }).catch(() => {
          sending = null;
          diagnostic({ name: "CustomerSignup", result: "tracking_unavailable" });
        });
      } catch { diagnostic({ name: "CustomerSignup", result: "tracking_unavailable" }); }
    });
  }, [clerk]);
  return null;
}