import { useEffect, useState } from "react";
import { Link } from "wouter";
import { cookiePreferences, saveCookiePreferences, rejectOptional, type CookiePreferences } from "./cookie-preferences";

export function CookieBanner() {
  const [open, setOpen] = useState(() => !cookiePreferences());
  const [preferences, setPreferences] = useState<CookiePreferences>(() => cookiePreferences() ?? rejectOptional);
  const [error, setError] = useState("");
  useEffect(() => {
    const show = () => { setPreferences(cookiePreferences() ?? rejectOptional); setOpen(true); };
    window.addEventListener("nabya:open-cookie-preferences", show);
    return () => window.removeEventListener("nabya:open-cookie-preferences", show);
  }, []);
  function save(next: CookiePreferences) {
    try { saveCookiePreferences(next); setOpen(false); setError(""); }
    catch { setError("Your browser could not save preferences. Optional tracking remains off until a choice can be saved."); }
  }
  if (!open) return null;
  return <aside aria-label="Cookie preferences" className="relative z-[100] mx-3 my-3 sm:fixed sm:inset-x-3 sm:bottom-3 sm:mx-auto sm:my-0 max-w-3xl rounded-2xl border bg-background p-5 shadow-xl max-h-[75dvh] overflow-y-auto">
    <h2 className="text-lg font-bold">Your cookie choices</h2>
    <p className="mt-2 text-sm">Necessary security, sign-in and service cookies remain enabled. Optional categories are off until you choose them. Read our <Link href="/cookies" className="underline">Cookies Policy</Link> and <Link href="/privacy" className="underline">Privacy Policy</Link>.</p>
    <p className="mt-2 text-xs text-muted-foreground">Optional advertising lets us use the Meta Pixel to measure our Facebook and Instagram ads. It is not used on sign-in, account, payment or admin pages.</p>
    <div className="mt-3 grid gap-2 sm:grid-cols-2">
      {(["performance", "functional", "advertising", "content"] as const).map((category) =>
        <label key={category} className="flex items-center gap-2 text-sm capitalize">
          <input type="checkbox" checked={preferences[category]} onChange={(e) => setPreferences({ ...preferences, [category]: e.target.checked })} />
          Optional {category}
        </label>)}
    </div>
    <div className="mt-4 flex flex-wrap gap-2">
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" onClick={() => save(rejectOptional)}>Reject optional</button>
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" onClick={() => save(preferences)}>Save choices</button>
      <button className="rounded-lg border px-4 py-2 text-sm font-semibold" onClick={() => save({ performance: true, functional: true, advertising: true, content: true })}>Accept optional</button>
    </div>
    {error && <p role="alert" className="mt-2 text-sm text-destructive">{error}</p>}
  </aside>;
}
