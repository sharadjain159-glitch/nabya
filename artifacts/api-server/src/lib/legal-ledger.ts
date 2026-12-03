import { randomUUID } from "node:crypto";
import manifest from "./legal-manifest.json";
import { LEGAL_DIGEST, LEGAL_VERSION, LEGAL_ROLES, type LegalRole } from "./legal-consent";

export interface LedgerQuery {
  query(text: string, params: unknown[]): Promise<{ rows: Record<string, any>[] }>;
}
export type AcceptanceRow = {
  id: string; role: LegalRole; legal_version: string; package_digest: string;
  accepted_at: Date | string; channel: string; consent: Record<string, boolean>;
};
const columns = "id, role, legal_version, package_digest, accepted_at, channel, consent";
export function createLegalLedger(connection: LedgerQuery) {
  return {
    async current(userId: string) {
      const result = await connection.query(`SELECT ${columns} FROM marketplace_legal_acceptances
        WHERE user_id=$1 AND legal_version=$2 AND package_digest=$3 AND accepted_at <= now()
        ORDER BY accepted_at, id`, [userId, LEGAL_VERSION, LEGAL_DIGEST]);
      const accepted: Partial<Record<LegalRole, number>> = {};
      for (const row of result.rows) {
        if (LEGAL_ROLES.includes(row.role)) accepted[row.role as LegalRole] = new Date(row.accepted_at).getTime();
      }
      return { version: LEGAL_VERSION, digest: LEGAL_DIGEST, storage: "durable_server", accepted };
    },
    async history(userId: string) {
      return (await connection.query(`SELECT ${columns} FROM marketplace_legal_acceptances
        WHERE user_id=$1 ORDER BY accepted_at DESC, id DESC LIMIT 100`, [userId])).rows as AcceptanceRow[];
    },
    async accept(userId: string, role: LegalRole, requestId: string) {
      if (!userId || !LEGAL_ROLES.includes(role)) throw new Error("Invalid legal acceptance identity/role");
      // Server-owned evidence; never trust client timestamps, hash lists or account IDs.
      const hashes = Object.fromEntries(manifest.documents.map((d) => [d.id, d.sourceSha256]));
      const consent = { marketplaceTermsAccepted: true, websiteTermsAccepted: true,
        privacyPolicyAcknowledged: true, cookiesPolicyAcknowledged: true,
        optionalCookiesAuthorizedByThisRecord: false };
      await connection.query(`INSERT INTO marketplace_legal_acceptances
        (id,user_id,role,legal_version,package_digest,document_hashes,consent,channel,request_id)
        VALUES ($1,$2,$3,$4,$5,$6::jsonb,$7::jsonb,'authenticated_web_explicit',$8)
        ON CONFLICT (user_id,role,legal_version,package_digest) DO NOTHING`,
      [randomUUID(), userId, role, LEGAL_VERSION, LEGAL_DIGEST, JSON.stringify(hashes),
        JSON.stringify(consent), requestId.slice(0, 128)]);
      // A concurrent duplicate waits for the unique constraint; a separate read
      // then sees the committed original timestamp, not a fabricated new receipt.
      return this.current(userId);
    },
  };
}
