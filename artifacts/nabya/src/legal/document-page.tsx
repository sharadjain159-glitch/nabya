import contact from "../../../../lib/shared/support-contact.json";
import { Link } from "wouter";
import { ArrowLeft } from "lucide-react";
import marketplace from "./content/marketplace.json";
import website from "./content/website.json";
import privacy from "./content/privacy.json";
import cookies from "./content/cookies.json";
import email from "./content/email.json";
import { LegalFooter } from "@/pages/legal";

type Run = { text: string; bold: boolean; italic: boolean; href: string | null };
type Block = { type: string; runs?: Run[]; label?: string; level?: number; heading?: number | null; rows?: Block[][][] };
const currentContact = contact.email;
const contactText = (text: string) => text.replaceAll("support@nabya.com.au", currentContact);
const documents = { marketplace, website, privacy, cookies, email };

function Blocks({ blocks }: { blocks: Block[] }) {
  return <>{blocks.map((block, i) => {
    if (block.type === "table") return <div key={i} className="my-6 overflow-x-auto"><table className="w-full border-collapse text-left"><tbody>
      {block.rows?.map((row, r) => <tr key={r}>{row.map((cell, c) => <td key={c} className="border p-3 align-top"><Blocks blocks={cell} /></td>)}</tr>)}
    </tbody></table></div>;
    const text = block.runs?.map((run) => run.text).join("") ?? "";
    if (!text && !block.label) return null;
    const content = <>{block.label && <span className="mr-2 select-text">{block.label}</span>}{block.runs?.map((run, r) => {
      const span = <span className={`${run.bold ? "font-bold" : ""} ${run.italic ? "italic" : ""}`}>{contactText(run.text)}</span>;
      return run.href ? <a key={r} href={contactText(run.href)} className="underline break-words" rel="noopener noreferrer">{span}</a> : <span key={r}>{span}</span>;
    })}</>;
    // Keep the source's numbering and words; the current support contact is applied as an explicitly disclosed operational update.
    if (block.heading && block.heading <= 3) return <h2 key={i} className="mt-8 mb-3 text-lg font-bold whitespace-pre-wrap">{content}</h2>;
    return <p key={i} className="my-3 whitespace-pre-wrap break-words leading-7" style={{ paddingLeft: Math.min(block.level ?? 0, 3) * 12 }}>{content}</p>;
  })}</>;
}

export function FinalDocumentPage({ document }: { document: keyof typeof documents }) {
  const source = documents[document];
  return <div className="min-h-screen bg-background">
    <main className="mx-auto max-w-4xl px-5 py-10">
      <Link href="/" className="inline-flex items-center gap-2 text-sm font-semibold"><ArrowLeft size={16} /> Back to NABYA</Link>
      <h1 className="mt-6 text-3xl font-bold">{source.metadata.title}</h1>
      <p className="mt-3 text-sm text-muted-foreground">Document version: 22 October 2026 · NABYA Pty Ltd · ACN 702 890 784 · ABN 21 702 890 784</p>
      <a className="mt-3 inline-block text-sm underline" href={`${import.meta.env.BASE_URL.replace(/\/$/, "")}${source.metadata.download}`} download>Download the publication DOCX (review metadata removed)</a>
      <p className="mt-4 text-sm">Current support contact: <a className="underline" href={`mailto:${currentContact}`}>{currentContact}</a>. Contact details on this page have been updated; the downloadable original retains its published wording.</p>
      <article className="mt-8 text-[15px]"><Blocks blocks={source.blocks as Block[]} /></article>
      <details className="mt-8 border-t pt-4 text-xs break-all"><summary>Document provenance</summary>
        <p>Downloads exclude internal review comments and document-author metadata. Approved legal wording and uploaded originals are unchanged.</p>
        <p className="mt-2">Original DOCX SHA-256: {source.metadata.sourceSha256}</p>
        <p>Extracted text SHA-256: {source.metadata.textSha256}</p>
      </details>
    </main>
    <LegalFooter />
  </div>;
}

export const FinalMarketplaceTermsPage = () => <FinalDocumentPage document="marketplace" />;
export const WebsiteTermsPage = () => <FinalDocumentPage document="website" />;
export const FinalPrivacyPolicyPage = () => <FinalDocumentPage document="privacy" />;
export const CookiesPolicyPage = () => <FinalDocumentPage document="cookies" />;
export const EmailDisclaimerPage = () => <FinalDocumentPage document="email" />;
