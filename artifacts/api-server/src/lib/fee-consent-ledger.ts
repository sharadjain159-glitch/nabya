import { randomUUID } from "node:crypto";
import { digest, makeFeeProposal, type ProviderSubject } from "./provider-fee-agreements";

export const FEE_DISCLOSURE_VERSION = "2026-10-24-prospective-gst-v1";
interface Queryable { query(text: string, values?: unknown[]): Promise<{ rows: any[] }> }
export function futureFeeDisclosure(subject: ProviderSubject) {
  const proposal = makeFeeProposal(subject, `${FEE_DISCLOSURE_VERSION}:${subject.scope}`, "2026-10-24T00:00:00Z");
  const body = { version: FEE_DISCLOSURE_VERSION, subjectId: subject.id, role: subject.role, scope: subject.scope,
    legalPackageDigest: proposal.legalPackageDigest, percent: proposal.percent, commissionGst: proposal.commissionGst,
    basis: proposal.basis, activation: "pending_separate_clearance" as const,
    disclosure: proposal.disclosure.replace("DRAFT — NOT A SENT NOTICE OR AMENDMENT. ", "") +
      " This supplementary prospective schedule does not rewrite the CLEAN Marketplace Terms. " +
      "Acceptance records your decision only: no immediate deductions or retrospective repricing. " +
      "Activation remains subject to applicable agreement/variation authority, notice periods, verified tax facts and release/payment safeguards." };
  return { ...body, hash: digest(body), activationEligible: false };
}
export function createFeeConsentLedger(db: Queryable) {
  async function subjects(userId: string): Promise<ProviderSubject[]> {
    const result = await db.query(`SELECT provider_id AS id,'provider' AS role,'merchant' AS scope
      FROM marketplace_provider_accounts WHERE clerk_user_id=$1 AND status='active'
      UNION ALL SELECT driver_id,'courier_driver','ride' FROM marketplace_driver_accounts
      WHERE clerk_user_id=$1 AND status='active'
      UNION ALL SELECT driver_id,'courier_driver','courier' FROM marketplace_driver_accounts
      WHERE clerk_user_id=$1 AND status='active'`, [userId]);
    return result.rows.map(row => ({ ...row, ownerId: userId, cohort: "existing" }));
  }
  return {
    async requireAccepted(userId: string, subjectId: string, scope: string, expectedHash: string) {
      const subject = (await subjects(userId)).find(s => s.id === subjectId && s.scope === scope);
      if (!subject) throw new Error("Owned provider/driver subject required");
      const disclosure = futureFeeDisclosure(subject);
      if (disclosure.hash !== expectedHash) throw new Error("Current displayed fee disclosure required");
      // Direct version/hash query, never a truncated browser history.
      const decisions = await db.query(`SELECT id,decision,decided_at,request_id FROM marketplace_fee_consents
        WHERE user_id=$1 AND subject_id=$2 AND scope=$3 AND version=$4 AND disclosure_hash=$5`,
      [userId, subjectId, scope, disclosure.version, disclosure.hash]);
      if (decisions.rows.some(r => r.decision === "decline")) throw new Error("Declined schedule requires resolution/new version");
      const accepted = decisions.rows.find(r => r.decision === "accept");
      if (!accepted) throw new Error("Explicit provider fee acceptance required");
      return { subject, disclosure, acceptance: accepted, financialActivation: false };
    },
    async current(userId: string) {
      const offers = (await subjects(userId)).map(futureFeeDisclosure);
      const records = await db.query(`SELECT subject_id,role,scope,version,disclosure_hash,decision,decided_at,request_id
        FROM marketplace_fee_consents WHERE user_id=$1 ORDER BY decided_at DESC,id DESC LIMIT 100`, [userId]);
      const readiness = await Promise.all(offers.map(async offer => {
        const decisions = await db.query(`SELECT decision FROM marketplace_fee_consents
          WHERE user_id=$1 AND subject_id=$2 AND scope=$3 AND version=$4 AND disclosure_hash=$5`,
        [userId, offer.subjectId, offer.scope, offer.version, offer.hash]);
        return { subjectId: offer.subjectId, scope: offer.scope,
          consentStatus: decisions.rows.some(r => r.decision === "decline") ? "declined"
            : decisions.rows.some(r => r.decision === "accept") ? "accepted" : "missing",
          financialActivation: false,
          remainingEvidence: ["agreement_variation_and_notice_authority", "supplier_and_NABYA_tax_evidence",
            "payment_and_release_gates"] };
      }));
      return { version: FEE_DISCLOSURE_VERSION, offers, records: records.rows, readiness,
        activationEligible: false, financialExecution: "unavailable" };
    },
    async decide(userId: string, input: { subjectId: string; scope: string; hash: string; version: string;
      decision: "accept" | "decline"; explicit: boolean }, requestId = randomUUID()) {
      if (!input.explicit || !["accept", "decline"].includes(input.decision))
        throw new Error("Explicit fee decision required");
      const subject = (await subjects(userId)).find(s => s.id === input.subjectId && s.scope === input.scope);
      if (!subject) throw new Error("Owned provider/driver subject required");
      const disclosure = futureFeeDisclosure(subject);
      if (input.version !== disclosure.version || input.hash !== disclosure.hash)
        throw new Error("Current displayed fee disclosure required");
      // Ownership is rechecked in the INSERT itself, not trusted from browser role fields.
      const result = await db.query(`INSERT INTO marketplace_fee_consents
        (id,user_id,subject_id,role,scope,version,disclosure_hash,legal_package_digest,disclosure,decision,request_id,channel)
        SELECT $1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10,$11,'authenticated_web_explicit'
        WHERE (($4='provider' AND EXISTS (SELECT 1 FROM marketplace_provider_accounts
          WHERE clerk_user_id=$2 AND provider_id=$3 AND status='active'))
          OR ($4='courier_driver' AND EXISTS (SELECT 1 FROM marketplace_driver_accounts
          WHERE clerk_user_id=$2 AND driver_id=$3 AND status='active')))
        ON CONFLICT DO NOTHING RETURNING id,decided_at`,
      [randomUUID(), userId, subject.id, subject.role, subject.scope, disclosure.version, disclosure.hash,
        disclosure.legalPackageDigest, JSON.stringify(disclosure), input.decision, requestId]);
      if (!result.rows.length) {
        const prior = await db.query(`SELECT id,decided_at FROM marketplace_fee_consents WHERE user_id=$1
          AND subject_id=$2 AND scope=$3 AND disclosure_hash=$4 AND decision=$5`,
        [userId, subject.id, subject.scope, disclosure.hash, input.decision]);
        if (!prior.rows.length) throw new Error("Ownership changed; decision not recorded");
        return { ...prior.rows[0], replayed: true, activationEligible: false };
      }
      return { ...result.rows[0], replayed: false, activationEligible: false };
    },
  };
}
