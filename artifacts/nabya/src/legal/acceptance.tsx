import { useState } from "react";
import { useUser } from "@clerk/react";
import { useQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "wouter";
import { customFetch } from "@workspace/api-client-react";
import manifest from "./content/manifest.json";

type Role = "customer" | "provider" | "courier_driver";
type Status = { version: string; digest: string; accepted: Partial<Record<Role, number>> };
const roleLabels = { customer: "customer", provider: "service provider", courier_driver: "courier / ride driver" };

export function TermsLinks() {
  return <>the <Link className="underline" href="/terms">Marketplace Platform Terms &amp; Conditions</Link> and <Link className="underline" href="/website-terms">Website Terms &amp; Conditions</Link>, and acknowledge the <Link className="underline" href="/privacy">Privacy Policy</Link> and <Link className="underline" href="/cookies">Cookies Policy</Link> (22 October 2026)</>;
}

export function LegalAcceptance({ role }: { role: Role }) {
  const { user, isLoaded } = useUser();
  const [checked, setChecked] = useState(false);
  const client = useQueryClient();
  const key = ["legal-acceptance", user?.id, manifest.version];
  const status = useQuery<Status>({
    queryKey: key, enabled: Boolean(user?.id), retry: false, staleTime: 60_000,
    queryFn: () => customFetch("/api/legal/acceptance", { method: "GET" }),
  });
  const accept = useMutation({
    mutationFn: () => customFetch<Status>("/api/legal/acceptance", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ role, version: manifest.version, digest: status.data?.digest, accepted: true }),
    }),
    onSuccess: (data) => { client.setQueryData(key, data); client.invalidateQueries({ queryKey: ["legal-acceptance-history", user?.id] }); setChecked(false); },
  });
  if (!isLoaded) return null;
  if (!user) return <p className="mt-3 text-xs">Before proceeding, <Link href="/sign-in" className="underline">sign in</Link> and review <TermsLinks />.</p>;
   if (status.data?.accepted[role]) return <p className="mt-3 text-xs">Current terms accepted as {roleLabels[role]} on {new Date(status.data.accepted[role]!).toLocaleString()}. <Link className="underline" href="/terms">Review version {manifest.version}</Link>. <Link className="underline" href="/legal-acceptance">View server-held records</Link>.</p>;
  return <div className="mt-3 space-y-2 text-sm">
    <p>You are proceeding as a <strong>{roleLabels[role]}</strong>. {role !== "customer" && "The Marketplace Terms include Part A and Part B for this activity, including drivers and couriers."}</p>
    <label className="flex items-start gap-2">
      <input type="checkbox" className="mt-1" checked={checked} onChange={(e) => setChecked(e.target.checked)} />
      <span>I agree to <TermsLinks />.</span>
    </label>
    <button type="button" className="rounded-lg border px-3 py-2 font-semibold disabled:opacity-50" disabled={!checked || !status.data || accept.isPending} onClick={() => accept.mutate()}>
      {accept.isPending ? "Saving acceptance…" : "Accept current terms"}
    </button>
    {(status.isError || accept.isError) && <p role="alert" className="text-destructive">Acceptance could not be saved. Please retry or contact support; you have not been marked as accepted.</p>}
  </div>;
}

const AGREEMENT_STORAGE_KEY = "nabya-registration-agreement";

function readStoredAgreement(): boolean {
  try {
    return window.sessionStorage.getItem(AGREEMENT_STORAGE_KEY) === manifest.version;
  } catch {
    // Storage can be blocked (private mode); the checkbox simply starts unchecked.
    return false;
  }
}

function storeAgreement(agreed: boolean) {
  try {
    if (agreed) window.sessionStorage.setItem(AGREEMENT_STORAGE_KEY, manifest.version);
    else window.sessionStorage.removeItem(AGREEMENT_STORAGE_KEY);
  } catch {
    // Not persisting is acceptable: the user is just asked again after a reload.
  }
}

const policyLinkClass = "font-medium text-primary underline underline-offset-4";

function PolicyLink({ href, children }: { href: string; children: React.ReactNode }) {
  // Opens in a new tab so reading a policy never discards a half-completed sign-up.
  return <a className={policyLinkClass} href={href} target="_blank" rel="noopener noreferrer">{children}</a>;
}

export function RegistrationAgreement({ children }: { children: React.ReactNode }) {
  const [agreed, setAgreed] = useState(readStoredAgreement);
  const update = (value: boolean) => { setAgreed(value); storeAgreement(value); };
  return <div className="relative z-10 w-full max-w-md space-y-5">
    {/* Clerk renders its own "Create your account" heading once the form is shown. */}
    {!agreed && <div className="text-center">
      <h1 className="text-2xl font-bold tracking-tight">Create your account</h1>
      <p className="mt-1 text-sm text-muted-foreground">Order food, rides, parcels and more from local providers.</p>
    </div>}
    <div className={`rounded-xl border bg-card p-4 transition-colors ${agreed ? "border-primary/40" : ""}`}>
      <label htmlFor="registration-agreement" className="flex cursor-pointer items-start gap-3 text-sm leading-relaxed">
        <input id="registration-agreement" className="mt-1 h-4 w-4 shrink-0 cursor-pointer accent-[hsl(var(--primary))]" type="checkbox"
          checked={agreed} onChange={(e) => update(e.target.checked)} />
        <span>
          I am 18 or over and agree to the <PolicyLink href="/terms">Marketplace Terms</PolicyLink> and{" "}
          <PolicyLink href="/website-terms">Website Terms</PolicyLink>, and I have read the{" "}
          <PolicyLink href="/privacy">Privacy Policy</PolicyLink> and <PolicyLink href="/cookies">Cookies Policy</PolicyLink>.
        </span>
      </label>
      <p className="mt-3 pl-7 text-xs text-muted-foreground">
        Under-18s may only use NABYA through a parent or guardian's account. Agreeing does not approve a provider or driver application or enable payments.
      </p>
    </div>
    {agreed
      ? <div className="flex justify-center">{children}</div>
      : <p role="status" className="text-center text-sm text-muted-foreground">Tick the box above to continue to sign-up.</p>}
  </div>;
}
