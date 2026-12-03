import approved from "./legal-email-disclaimer.json";

/** Exact owner-approved body, including the title and supplied wording issues. */
export const EMAIL_DISCLAIMER = approved.paragraphs.join("\n\n");
const marker = `<!-- nabya-approved-email-disclaimer:${approved.version} -->`;
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;")
  .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");

/**
 * App-controlled content boundary for a future/installed sender. Does not
 * create a transport, contact a mailbox, send, or alter third-party templates.
 * No app-controlled transactional sender exists in the inspected repository.
 */
export function withApprovedEmailDisclaimer(message: { text: string; html?: string }) {
  const text = message.text.endsWith(EMAIL_DISCLAIMER) ? message.text :
    `${message.text}\n\n${EMAIL_DISCLAIMER}`;
  const html = message.html === undefined ? undefined :
    message.html.includes(marker) ? message.html :
      `${message.html}${marker}<hr><div style="white-space:pre-wrap">${escapeHtml(EMAIL_DISCLAIMER)}</div>`;
  return { ...message, text, ...(html === undefined ? {} : { html }) };
}
