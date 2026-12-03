import { useUser } from "@clerk/react";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";
import { Link } from "wouter";
import { LegalAcceptance } from "./acceptance";
import { FeeDisclosures } from "./fee-disclosures";

type Record = { id: string; role: string; legal_version: string; package_digest: string;
  accepted_at: string; channel: string; consent: { optionalCookiesAuthorizedByThisRecord: boolean } };
export function LegalAcceptanceRecordsPage() {
  const { user, isLoaded } = useUser();
  const history = useQuery<{ records: Record[] }>({
    queryKey: ["legal-acceptance-history", user?.id], enabled: Boolean(user?.id), retry: false,
    queryFn: () => customFetch("/api/legal/acceptance/history", { method: "GET" }),
  });
  return <main className="mx-auto max-w-3xl px-5 py-10">
    <Link className="underline" href="/">Back to NABYA</Link>
    <h1 className="mt-5 text-3xl font-bold">Your legal acceptance records</h1>
    <p className="mt-3">Records are held against your signed-in account, not this browser. Accepting documents never grants a provider or courier role, approves compliance or enables payments. Optional cookie choices remain separate.</p>
    {!isLoaded ? <p>Loading account…</p> : !user ? <Link className="underline" href="/sign-in">Sign in to view your own records</Link> : <>
      {(["customer", "provider", "courier_driver"] as const).map((role) => <section className="mt-5 rounded-xl border p-4" key={role}><LegalAcceptance role={role} /></section>)}
      <h2 className="mt-8 text-xl font-bold">Recorded confirmations</h2>
      {history.isPending && <p>Loading records…</p>}
      {history.isError && <p role="alert">Records unavailable. Please retry; no acceptance is assumed.</p>}
      {history.data?.records.length === 0 && <p>No server-held confirmations yet. Old browser receipts are not silently imported.</p>}
      <ul>{history.data?.records.map((r) => <li className="mt-4 rounded-xl border p-4 break-words" key={r.id}>
        <strong>{r.role}</strong> · version {r.legal_version}<br />
        <time dateTime={r.accepted_at}>{new Date(r.accepted_at).toLocaleString()}</time>
        <p className="text-xs break-all">Record {r.id}<br />Package SHA-256: {r.package_digest}</p>
        <p className="text-sm">Explicit authenticated agreement and privacy/cookie-policy acknowledgement. This is not optional-cookie opt-in.</p>
      </li>)}</ul>
      <p className="mt-4 text-xs">Latest 100 confirmations shown. Server timestamps are displayed in your device’s timezone.</p>
      <FeeDisclosures userId={user.id} />
    </>}
  </main>;
}
