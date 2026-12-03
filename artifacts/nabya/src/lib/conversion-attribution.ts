import { allowsOptional } from "../legal/cookie-preferences";
// Optional attribution is captured only after advertising opt-in.
// Account changes clear it. No cookies, arbitrary URLs, form data or contacts.
export const attributionKeys = ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid", "gclid", "dclid", "gbraid", "wbraid", "ttclid"] as const;
export const attributionTtl = 30 * 24 * 60 * 60 * 1000;
const storageKey = "nabya:first-party-attribution";
type Snapshot = { capturedAt: number; landing?: string; referrerHost?: string; [key: string]: string | number | undefined };
let snapshot: Snapshot | null = null;
let owner: string | null | undefined;
let identityReady = false;
const knownLandings = new Set(["home", "join", "provider", "driver", "food", "pharmacy", "grocery", "parcel", "laundry", "trades", "shopping", "ride"]);

export function captureLanding(search: string, pathname: string, referrer: string, now = Date.now()): Snapshot {
  const result: Snapshot = { capturedAt: now };
  const params = new URLSearchParams(search);
  for (const key of attributionKeys) {
    const value = params.get(key);
    if (value && value.length <= 200 && /^[a-zA-Z0-9_.~ -]+$/.test(value)) result[key] = value;
  }
  const route = pathname.split("/").filter(Boolean).at(-1) || "home";
  result.landing = knownLandings.has(route) ? route : "other";
  try {
    const url = new URL(referrer);
    if (["https:", "http:"].includes(url.protocol) && /^[a-zA-Z0-9.-]{1,253}$/.test(url.hostname)) result.referrerHost = url.hostname;
  } catch { /* No referrer is normal. */ }
  return result;
}
function save() {
  if (!allowsOptional("advertising")) {
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage unavailable. */ }
    return;
  }
  try { sessionStorage.setItem(storageKey, JSON.stringify({ snapshot, owner })); } catch { /* Optional. */ }
}
export function initializeAttribution() {
  if (!allowsOptional("advertising")) {
    snapshot = null;
    try { sessionStorage.removeItem(storageKey); } catch { /* Storage unavailable. */ }
    return;
  }
  try {
    const stored = JSON.parse(sessionStorage.getItem(storageKey) || "null");
    if (stored?.snapshot?.capturedAt <= Date.now() && Date.now() - stored.snapshot.capturedAt < attributionTtl) {
      // Re-sanitize persisted values; don't trust local storage as an event.
      const params = new URLSearchParams();
      for (const key of attributionKeys) if (typeof stored.snapshot[key] === "string") params.set(key, stored.snapshot[key]);
      snapshot = captureLanding(params.toString(), `/${stored.snapshot.landing}`, "", stored.snapshot.capturedAt);
      if (/^[a-zA-Z0-9.-]{1,253}$/.test(stored.snapshot.referrerHost ?? "")) snapshot.referrerHost = stored.snapshot.referrerHost;
      owner = typeof stored.owner === "string" ? stored.owner : null;
    }
  } catch { /* Storage unavailable or invalid. */ }
  if (!snapshot) snapshot = captureLanding(window.location.search, window.location.pathname, document.referrer);
  save();
}
export function setAttributionIdentity(userId: string | null) {
  if (owner !== undefined && owner !== null && owner !== userId) snapshot = null;
  owner = userId;
  identityReady = true;
  save();
}
export function attributionHeaders(): Record<string, string> {
  if (!allowsOptional("advertising") || !identityReady || !snapshot || Date.now() - snapshot.capturedAt >= attributionTtl) return {};
  return { "x-nabya-attribution": JSON.stringify(snapshot) };
}