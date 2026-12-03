import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { customFetch } from "@workspace/api-client-react";

type Offer = { subjectId: string; scope: string; role: string; hash: string; version: string; disclosure: string };
type Decision = { subject_id: string; scope: string; version: string; decision: string; decided_at: string; request_id: string };
export function FeeDisclosures({ userId }: { userId: string }) {
  const [confirmed, setConfirmed] = useState<{ [key: string]: boolean }>({});
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const records = useQuery<{ offers: Offer[]; records: Decision[];
    readiness: { subjectId: string; scope: string; consentStatus: string }[] }>({
    queryKey: ["fee-disclosures", userId], retry: false,
    queryFn: () => customFetch("/api/legal/fee-consents", { method: "GET" }),
  });
  const taxRecords = useQuery<{ records: { id: string; kind: string; created_at: string;
    document: { heading: string; invoiceNumber?: string; creditNoteNumber?: string;
      exclusiveCents: number; gstCents: number; totalCents: number } }[] }>({
    queryKey: ["own-test-tax-records", userId], retry: false,
    queryFn: () => customFetch("/api/legal/fee-consents/tax-records", { method: "GET" }),
  });
  async function decide(offer: Offer, decision: "accept" | "decline") {
    setBusy(true); setMessage("");
    try {
      await customFetch("/api/legal/fee-consents", { method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ subjectId: offer.subjectId, scope: offer.scope, hash: offer.hash,
          version: offer.version, decision, explicit: true }) });
      await records.refetch();
      setMessage("Decision recorded against your account. No deductions or payment permissions were activated.");
    } catch { setMessage("Decision not confirmed. Please retry; no consent is assumed."); }
    finally { setBusy(false); }
  }
  return <section className="mt-8 rounded-xl border p-4" aria-labelledby="fee-heading">
    <h2 id="fee-heading" className="text-xl font-bold">Your prospective provider fee disclosures</h2>
    <p className="mt-2">Separate from the CLEAN legal package. These decisions do not activate payments, change old transactions or grant provider/driver access.</p>
    {records.isPending && <p>Loading your owned provider/driver accounts…</p>}
    {records.isError && <p role="alert">Fee records unavailable. No acceptance is assumed.</p>}
    {records.data?.offers.length === 0 && <p className="mt-3">No active owned provider/driver account was found. Customer access does not create one.</p>}
    {records.data?.offers.map(offer => <article className="mt-5 border-t pt-4" key={offer.hash}>
      <h3 className="font-bold">{offer.scope} · {offer.subjectId}</h3>
      <p className="mt-2">Recorded decision: {records.data?.readiness.find(r =>
        r.subjectId === offer.subjectId && r.scope === offer.scope)?.consentStatus ?? "unverified"}.
        {" "}Financial activation remains disabled.</p>
      <p className="mt-2">{offer.disclosure}</p>
      <p className="mt-2 text-xs break-all">Version {offer.version}<br />SHA-256 {offer.hash}</p>
      <label className="mt-3 flex items-start gap-2">
        <input type="checkbox" checked={confirmed[offer.hash] ?? false}
          onChange={e => setConfirmed(c => ({ ...c, [offer.hash]: e.target.checked }))} />
        I have read this exact supplementary fee schedule and understand its GST treatment and pending activation.
      </label>
      <div className="mt-3 flex gap-3">
        <button className="rounded border px-4 py-2 disabled:opacity-50" disabled={busy || !confirmed[offer.hash]}
          onClick={() => decide(offer, "accept")}>Accept prospective schedule</button>
        <button className="rounded border px-4 py-2 disabled:opacity-50" disabled={busy}
          onClick={() => decide(offer, "decline")}>Decline schedule</button>
      </div>
    </article>)}
    <p role="status" className="mt-3">{message}</p>
    <h3 className="mt-4 font-bold">Recorded fee decisions</h3>
    <ul>{records.data?.records.map(r => <li key={r.request_id} className="mt-2">
      {r.scope} · {r.decision} · {r.version} · <time dateTime={r.decided_at}>{new Date(r.decided_at).toLocaleString()}</time>
    </li>)}</ul>
    <p className="mt-2 text-xs">Latest 100 decisions shown. A later decline must be resolved before activation; repeating acceptance never overwrites original evidence.</p>
    <h3 className="mt-6 font-bold">Your tax records</h3>
    <p>Customer fee identities are not exposed in this provider view. Each record retains its original document and payment-environment labels.</p>
    {taxRecords.isPending && <p>Loading records…</p>}
    {taxRecords.isError && <p role="alert">Tax records unavailable. No issuance is assumed.</p>}
    {taxRecords.data?.records.length === 0 && <p>No issued records for your account.</p>}
    <ul>{taxRecords.data?.records.map(r => <li className="mt-3 border-t pt-3" key={r.id}>
      <strong>{r.document.heading}</strong> · {r.document.invoiceNumber ?? r.document.creditNoteNumber}
      <p>AUD {(r.document.exclusiveCents / 100).toFixed(2)} excluding GST + GST {(r.document.gstCents / 100).toFixed(2)}
        {" "} = AUD {(r.document.totalCents / 100).toFixed(2)}</p>
      <time dateTime={r.created_at}>{new Date(r.created_at).toLocaleString()}</time>
    </li>)}</ul>
  </section>;
}
