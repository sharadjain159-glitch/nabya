export const COOKIE_VERSION = "2026-10-22";
export const COOKIE_PREFERENCE_KEY = "nabya:cookie-preferences";
export const COOKIE_CHANGED = "nabya:cookie-preferences-changed";
export type CookieCategory = "performance" | "functional" | "advertising" | "content";
export type CookiePreferences = Record<CookieCategory, boolean>;
export const rejectOptional: CookiePreferences = { performance: false, functional: false, advertising: false, content: false };

export function cookiePreferences(): CookiePreferences | null {
  try {
    const saved = JSON.parse(localStorage.getItem(COOKIE_PREFERENCE_KEY) || "null");
    if (saved?.version !== COOKIE_VERSION || typeof saved.at !== "number" ||
        Date.now() - saved.at > 180 * 86400000 || saved.at > Date.now()) return null;
    return Object.fromEntries(Object.keys(rejectOptional).map((k) => [k, saved.preferences?.[k] === true])) as CookiePreferences;
  } catch { return null; }
}
export function allowsOptional(category: CookieCategory) {
  return cookiePreferences()?.[category] === true;
}
export function saveCookiePreferences(preferences: CookiePreferences) {
  localStorage.setItem(COOKIE_PREFERENCE_KEY, JSON.stringify({ version: COOKIE_VERSION, at: Date.now(), preferences }));
  window.dispatchEvent(new Event(COOKIE_CHANGED));
}
export function openCookiePreferences() {
  window.dispatchEvent(new Event("nabya:open-cookie-preferences"));
}
