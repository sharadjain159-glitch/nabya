import { SUPPORT_HOURS_LABEL } from "@/lib/support-operations";
import contact from "../../../../lib/shared/support-contact.json";
const SUPPORT_EMAIL = contact.email;
import React, { type ReactNode, useEffect } from "react";
import { ArrowLeft, ShieldCheck } from "lucide-react";
import { Link } from "wouter";
import {
  CUSTOMER_PLATFORM_FEE_AUD,
  customerCheckoutTotal,
} from "@/lib/payment-fees";
import { LegalAcceptance } from "@/legal/acceptance";
import { openCookiePreferences } from "@/legal/cookie-preferences";

type LegalDocument = {
  title: string;
  eyebrow: string;
  intro: string;
  updated?: string;
  children: ReactNode;
};

const legalLinks = [
  { href: "/legal-acceptance", label: "My legal acceptance records" },
  { href: "/website-terms", label: "Website Terms & Conditions" },
  { href: "/cookies", label: "Cookies Policy" },
  { href: "/email-disclaimer", label: "Email Disclaimer" },
  { href: "/terms", label: "Marketplace Terms" },
  { href: "/privacy", label: "Privacy Policy" },
  { href: "/provider-terms", label: "Provider & Courier Terms" },
  { href: "/refunds", label: "Refunds & Cancellations" },
  { href: "/fees", label: "Fees & Commission" },
  { href: "/independent-providers", label: "Independent Provider Disclaimer" },
  { href: "/pharmacy-disclaimer", label: "Pharmacy & OTC Notice" },
  { href: "/rides-disclaimer", label: "Rides & Transport Notice" },
  { href: "/contact", label: "Contact & Support" },
];

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="mt-10 first:mt-0">
      <h2 className="text-2xl font-display font-black tracking-tight">{title}</h2>
      <div className="mt-4 space-y-4 text-[15px] leading-7 text-muted-foreground">{children}</div>
    </section>
  );
}

function Notice({ children, tone = "amber" }: { children: ReactNode; tone?: "amber" | "primary" }) {
  return (
    <div
      className={
        tone === "primary"
          ? "rounded-2xl border border-primary/20 bg-primary/5 px-5 py-4 text-sm font-medium leading-6 text-foreground"
          : "rounded-2xl border border-amber-200 bg-amber-50 px-5 py-4 text-sm font-medium leading-6 text-amber-900 dark:border-amber-900/60 dark:bg-amber-950/30 dark:text-amber-100"
      }
    >
      {children}
    </div>
  );
}

function BulletList({ items }: { items: string[] }) {
  return (
    <ul className="list-disc space-y-2 pl-5">
      {items.map((item) => <li key={item}>{item}</li>)}
    </ul>
  );
}

function LegalLayout({ title, eyebrow, intro, updated = "September 2026", children }: LegalDocument) {
  useEffect(() => {
    const previousTitle = document.title;
    const description = document.querySelector<HTMLMetaElement>('meta[name="description"]');
    const previousDescription = description?.content;
    const meta = description ?? document.head.appendChild(document.createElement("meta"));
    meta.name = "description";
    document.title = `${title} | NABYA`;
    meta.content = intro;

    return () => {
      document.title = previousTitle;
      if (previousDescription !== undefined) {
        meta.content = previousDescription;
      } else {
        meta.remove();
      }
    };
  }, [intro, title]);

  return (
    <div className="product-surface min-h-screen bg-background">
      <header className="border-b border-border bg-card/90">
        <div className="container mx-auto flex max-w-5xl items-center justify-between gap-4 px-4 py-5 md:px-6">
          <Link href="/" className="font-display text-2xl font-black tracking-tight text-primary">
            NABYA<span className="text-accent">.</span>
          </Link>
          <Link href="/" className="inline-flex items-center gap-2 rounded-full border border-border px-4 py-2 text-sm font-bold hover:bg-muted">
            <ArrowLeft className="h-4 w-4" /> Back to home
          </Link>
        </div>
      </header>

      <main className="container mx-auto max-w-5xl px-4 py-8 pb-24 md:px-6 md:py-14">
        <div className="grid gap-10 lg:grid-cols-[220px_minmax(0,1fr)]">
          <details className="border-b border-border pb-3 lg:hidden"><summary className="cursor-pointer text-sm font-medium">Policies & support</summary><nav aria-label="Policies and support" className="mt-3 grid grid-cols-2 gap-3 text-sm text-muted-foreground">{legalLinks.map(link => <Link key={link.href} href={link.href}>{link.label}</Link>)}</nav></details>
          <aside className="hidden lg:block lg:sticky lg:top-8 lg:self-start">
            <p className="mb-3 text-xs font-black uppercase tracking-[0.18em] text-muted-foreground">NABYA information</p>
            <nav aria-label="Legal and support pages" className="grid gap-1">
              {legalLinks.map((link) => (
                <Link
                  key={link.href}
                  href={link.href}
                  className="rounded-xl px-3 py-2 text-sm font-semibold text-muted-foreground hover:bg-muted hover:text-foreground"
                >
                  {link.label}
                </Link>
              ))}
            </nav>
          </aside>

          <article className="min-w-0">
            <div className="mb-8">
              <h1 className="mt-3 text-4xl font-display font-black tracking-tight md:text-5xl">{title}</h1>
              <p className="mt-4 max-w-3xl text-lg leading-8 text-muted-foreground">{intro}</p>
              <p className="mt-4 text-xs font-bold uppercase tracking-wider text-muted-foreground">Last updated: {updated}</p>
            </div>

            <details className="mb-6 border-b border-border pb-3 text-sm text-muted-foreground"><summary className="cursor-pointer">About this information</summary><div className="pt-3 leading-6">
              NABYA Pty Ltd · ACN 702 890 784 · ABN 21 702 890 784. Contact: <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. This page provides supplementary operational information. The <Link href="/terms" className="underline">Marketplace Platform Terms &amp; Conditions</Link> and <Link href="/privacy" className="underline">Privacy Policy</Link> dated 22 October 2026 are available in full.
            </div></details>

            <div className="mt-10">{children}</div>
          </article>
        </div>
      </main>
    </div>
  );
}

export function MarketplaceTermsPage() {
  return (
    <LegalLayout
      eyebrow="Marketplace Terms"
      title="Terms of Use"
      intro="These terms explain how NABYA connects customers with independent providers, couriers, drivers and businesses across eight service categories."
    >
      <Section title="1. What NABYA is">
        <p>NABYA is a technology marketplace and coordination service. NABYA does not cook food, dispense medicines, sell or manufacture goods, perform laundry or trade work, drive passengers, deliver parcels, or directly provide any listed service.</p>
        <p>Orders, bookings and requests are offers to connect you with an independent provider, courier, driver or business. The relevant supplier is responsible for accepting, preparing and performing the underlying service.</p>
      </Section>

      <Section title="2. Marketplace relationships">
        <p>When you use NABYA, you may interact with several independent parties. Their identity, availability, pricing information, descriptions and service terms should be reviewed before you submit a request.</p>
        <BulletList items={[
          "Food: independent restaurants and food businesses prepare and supply meals.",
          "Pharmacy: independent pharmacies supply eligible products and decide whether a request can be fulfilled.",
          "Grocery and Shopping: independent retailers or businesses supply the selected goods.",
          "Parcel and Laundry: independent businesses and couriers perform the applicable collection, processing and delivery work.",
          "Trades: independent professionals decide whether to accept and perform the requested job.",
          "Rides: independent drivers provide transport subject to their availability and applicable requirements.",
        ]} />
      </Section>

      <Section title="3. Accounts and acceptable use">
        <p>You must provide accurate information, keep access to your account secure and use the service lawfully. Do not misuse the marketplace, impersonate another person, submit fraudulent requests, interfere with operations, scrape the service, or use it to arrange unlawful activity.</p>
        <p>NABYA may restrict or suspend access where reasonably necessary for safety, fraud prevention, legal obligations, provider requirements or platform integrity.</p>
      </Section>

      <Section title="4. Requests, prices and availability">
        <p>Displayed prices, fees, estimated times and availability may change before a request is accepted. A request may be rejected, cancelled or changed by the relevant independent provider, courier, driver or business. A marketplace request is not a guarantee that a service will be available.</p>
        <p>For the current fee structure, see <Link className="font-bold text-primary underline underline-offset-4" href="/fees">Fees & Commission</Link>. For cancellations and refunds, see <Link className="font-bold text-primary underline underline-offset-4" href="/refunds">Refunds & Cancellations</Link>.</p>
      </Section>

      <Section title="5. Safety and service quality">
        <p>Use reasonable care when providing addresses, access instructions, package descriptions, health information and passenger details. Do not send prohibited, dangerous or unlawful goods. Contact NABYA promptly through the available support channel if a service creates an immediate safety concern, and contact emergency services where appropriate.</p>
        <p>NABYA may help communicate between marketplace participants, but does not guarantee the quality, legality, safety, availability, timing or suitability of an independent service.</p>
      </Section>

      <Section title="6. Liability and consumer rights">
        <p>Nothing in these terms excludes, restricts or replaces any consumer guarantee, right or remedy that cannot lawfully be excluded. Any limitation of liability must be read subject to applicable law and the responsibility of the independent supplier for its own service.</p>
        <p>Because marketplace relationships and legal requirements can vary by service and location, NABYA should obtain jurisdiction-specific legal review before relying on these terms.</p>
      </Section>

      <Section title="7. Changes and contact">
        <p>NABYA may update these terms as the marketplace changes. Material changes should be communicated using a reasonable notice method. Questions or complaints should be sent through the support channel identified on the <Link className="font-bold text-primary underline underline-offset-4" href="/contact">Contact & Support</Link> page.</p>
      </Section>
    </LegalLayout>
  );
}

export function PrivacyPolicyPage() {
  return (
    <LegalLayout
      eyebrow="Privacy"
      title="Privacy Policy"
      intro="This notice describes the categories of information NABYA may process to operate a marketplace, coordinate services and support customers and independent operators."
    >
      <Section title="1. Who this notice is for">
        <p>This policy applies to customers, providers, couriers, drivers, businesses and visitors using NABYA. NABYA Pty Ltd’s ABN is 21 702 890 784. Privacy requests may be sent to <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. Applicable privacy jurisdictions and the final privacy process still require Australian legal review before real live transactions.</p>
      </Section>

      <Section title="2. Information we may collect">
        <BulletList items={[
          "Account and identity information, including name, email address and authentication identifiers.",
          "Order, ride, booking, address, delivery, pickup and service-request details.",
          "Provider, courier and driver onboarding information, including business details, service areas and operational capabilities.",
          "Support messages, preferences, feedback and information needed to investigate safety, fraud or service issues.",
          "Technical information such as device, browser, approximate location, logs and security events needed to operate the service.",
          "Payment status and transaction references provided by the payment processor. NABYA should not store full card details in its own application.",
        ]} />
      </Section>

      <Section title="3. How information is used">
        <p>Information may be used to authenticate accounts, match requests, coordinate fulfilment, communicate status, process marketplace records, prevent fraud and misuse, provide support, improve the service, maintain security and meet legal obligations.</p>
        <p>Information may be shared with the independent party needed to fulfil a request, such as a restaurant, pharmacy, retailer, laundry, tradesperson, courier or driver. Share only what is reasonably needed for that purpose.</p>
      </Section>

      <Section title="4. Service providers">
        <p>NABYA uses third-party services for authentication, hosting, database operations, application delivery and payment integration. Current implementation includes Clerk for authentication, PostgreSQL-backed application storage and Stripe integration infrastructure. Their processing is subject to their own terms and privacy notices.</p>
        <p>NABYA must confirm the complete vendor list, hosting locations, retention periods, cross-border transfer arrangements and any analytics or communications tools before adopting this policy as final.</p>
      </Section>

      <Section title="5. Retention and security">
        <p>NABYA should retain information only for as long as needed for the stated purposes, dispute handling, safety, accounting and legal obligations. Access should be limited to authorised users and operational roles. No security measure eliminates all risk, so do not submit information that is not needed for the requested service.</p>
      </Section>

      <Section title="6. Your choices and rights">
        <p>Depending on the applicable law, you may have rights to request access, correction, deletion, restriction, portability or objection. Requests may initially be submitted to <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. NABYA may need to verify your identity before acting on a request.</p>
      </Section>

      <Section title="7. Children and changes">
        <p>NABYA should confirm a minimum age and safeguards for minors with legal counsel. Do not use NABYA to submit another person’s information unless you are authorised to do so. This policy may be updated when the marketplace, vendors or legal requirements change.</p>
      </Section>
    </LegalLayout>
  );
}

export function ProviderTermsPage() {
  return (
    <LegalLayout
      eyebrow="For operators"
      title="Provider, Courier & Driver Terms"
      intro="These operational terms set expectations for independent businesses and people who use NABYA to receive or perform marketplace work."
    >
      <Section title="1. Independent operation">
        <p>You operate independently from NABYA for marketplace purposes. You are not an employee, agent, franchisee or partner of NABYA solely because you use the platform. Whether you are an employee, contractor or another type of worker depends on the actual arrangement and applicable law; these platform terms do not decide that status. You control whether to accept a request, subject to the platform rules and any separate agreement that may apply.</p>
        <p>You remain responsible for the service, goods, vehicle, equipment, staff, subcontractors, customer communications and records under your control.</p>
      </Section>

      <Section title="2. Information and approvals">
        <p>Provide truthful business, identity, contact, service-area and capability information. Keep it current. A profile may remain pending review, pending compliance review, rejected or suspended until NABYA has completed its own review process.</p>
        <p>NABYA does not represent that a provider, pharmacy, trade professional, courier or driver holds any particular licence, registration, insurance or qualification unless NABYA has verified and expressly states that specific fact.</p>
      </Section>

      <Section title="3. Performing requests">
        <BulletList items={[
          "Accept only work you can safely and lawfully perform.",
          "Use accurate status updates and follow the category-specific handoff and customer information rules shown in the platform.",
          "Protect customer information and use it only to complete or support the relevant request.",
          "Do not substitute goods, services, vehicles or people without appropriate customer communication and approval.",
          "Report incidents, damage, complaints, suspected fraud and safety issues promptly.",
        ]} />
      </Section>

      <Section title="4. Category-specific responsibility">
        <p>Food businesses are responsible for safe preparation, accurate ingredient and allergen information, packaging and responding to reports of incorrect or unsafe food. Grocery retailers are responsible for availability and substitutions; a substitute should not be treated as accepted without the customer’s approval. Parcel businesses and couriers are responsible for prohibited contents, safe handling, loss or damage records and the applicable claims process. Laundry businesses are responsible for care instructions, loss or damage, turnaround expectations and return issues. Shopping providers are responsible for availability and substitutions and should obtain customer approval before treating a substitute as accepted.</p>
        <p>Pharmacies must independently assess products, age restrictions, pharmacist review and other applicable requirements. NABYA’s current marketplace model supports OTC and otherwise eligible non-prescription products only; NABYA does not currently provide a prescription-medicine ordering or dispensing workflow. Tradespeople must independently assess job scope, qualifications, permits, site safety and quotations. Drivers must independently assess vehicle safety, passenger safety and transport requirements. Couriers must independently assess package safety and prohibited goods.</p>
        <p>These statements are operational expectations, not confirmation that NABYA or any operator is licensed or compliant. Obtain advice for each Australian state or territory where services will operate.</p>
      </Section>

      <Section title="5. Fees and records">
        <p>NABYA’s intended initial service-provider commission is 14% of the provider item/service subtotal, excluding separately charged delivery and the customer platform fee. Ride-driver commission is 14% of the applicable ride fare. Courier commission is separately 20% of the applicable delivery fee, with the remaining 80% allocated to the courier. The actual monetary amounts recorded in your quote apply; historical quotes are not repriced. Authorised future changes apply only to new quotes and must be disclosed before purchase. Other displayed customer or operator fees are described in <Link className="font-bold text-primary underline underline-offset-4" href="/fees">Fees & Commission</Link>. Keep your own tax, insurance, employment, safety and financial records.</p>
      </Section>
    </LegalLayout>
  );
}

export function RefundsPage() {
  return (
    <LegalLayout
      eyebrow="Orders & bookings"
      title="Refund & Cancellation Policy"
      intro="This policy explains the general marketplace approach to cancellations, failed fulfilment, damaged goods and service issues across NABYA’s eight categories."
    >
      <Section title="1. Before acceptance">
        <p>You may request cancellation before the relevant provider, courier or driver accepts, subject to any status or operational limit shown in the app. A request may expire or be cancelled if no suitable operator is available.</p>
      </Section>

      <Section title="2. After acceptance">
        <p>Cancellation eligibility depends on the service status, preparation or work already started, collection status and the reason for cancellation. A provider, courier or driver may also cancel where safety, availability, legality or service conditions prevent fulfilment.</p>
        <p>Do not assume a cancellation creates an automatic refund. NABYA should assess the request against the applicable consumer law, service facts and any amount actually processed.</p>
      </Section>

      <Section title="3. Category guidance">
        <BulletList items={[
          "Food: report allergies, missing, incorrect, unsafe or materially damaged items promptly. Perishable items may require immediate evidence; food businesses remain responsible for safe preparation and accurate ingredient information.",
          "Grocery: report missing, incorrect, unavailable or substituted items promptly. A substitute should require customer approval before it is treated as accepted.",
          "Pharmacy: contact the pharmacy or support promptly for an issue. Do not return or use a health product contrary to its label, pharmacist direction or applicable law.",
          "Parcel: do not send prohibited contents. Report loss, damage or collection problems promptly with relevant details so the applicable claims process can be assessed.",
          "Laundry: report loss, damage, turnaround or return issues as soon as reasonably possible with relevant details.",
          "Trades: raise scope, quality, timing or quote concerns promptly. NABYA does not itself perform or warrant the trade work.",
          "Shopping: report incorrect, unavailable, damaged or substituted goods promptly; customer approval should be obtained before a substitution is treated as accepted.",
          "Rides: report safety, fare, pickup or trip issues promptly. For an emergency, contact emergency services first.",
        ]} />
      </Section>

      <Section title="4. Refund processing">
        <p>Where a refund is approved, the amount and method depend on the original transaction and payment processor. Processing times are not controlled entirely by NABYA.</p>
        <p>Nothing in this policy removes non-excludable consumer rights or limits a customer’s right to raise a payment dispute where permitted.</p>
      </Section>
    </LegalLayout>
  );
}

export function FeesPage() {
  return (
    <LegalLayout
      eyebrow="Price transparency"
      title="Fees & Commission"
      intro="NABYA separates the price of the underlying independent service from marketplace and delivery-related amounts shown at checkout."
    >
      <Section title="1. Customer-facing amounts">
        <p>Before submitting a request, the app may show the selected item or service price, delivery or callout amount, ride fare estimate and total. The final server-calculated amount controls if it differs from a client-side estimate.</p>
        <p>Fees can vary by category, provider, distance, service area, timing, order size or operational conditions. Review the total and the applicable cancellation terms before confirming.</p>
      </Section>

      <Section title="2. NABYA commission">
        <Notice tone="primary">
          Intended initial pricing: service-provider commission is 14% of the item/service subtotal, excluding delivery and the separate customer platform fee. Ride-driver commission is 14% of the ride fare. Courier commission is 20% of the delivery fee, allocating the remaining 80% to the courier, rounded to cents. These are distinct allocations, not extra customer charges. Your recorded quote and operator statement show the applicable amounts.
        </Notice>
        <p className="mt-4">Commission is deducted from the relevant operator allocation, not added again to the customer’s total. The separate customer NABYA platform fee is A$2.20 per applicable order or ride booking and is disclosed with the total before purchase. Rates and fees may change prospectively following authorised review and disclosure; existing quotes, payments and historical records retain their recorded terms. NABYA’s commission is not a promise that every provider’s independent pricing, taxes, insurance or other costs are included in that amount.</p>
      </Section>

      <Section title="3. Independent operator responsibility">
        <p>Providers, couriers and drivers are responsible for their own tax, insurance, licences, registrations, employment obligations, operating costs and legal requirements. NABYA does not promise that a displayed price covers those obligations.</p>
      </Section>

      <Section title="4. No hidden payment claim">
        <p>NABYA should only describe a payment, refund, payout or fee as completed when the relevant server and payment records confirm it. Payment, refund and payout status must be confirmed in the relevant transaction records.</p>
      </Section>
    </LegalLayout>
  );
}

export function ContactPage() {
  return (
    <LegalLayout
      eyebrow="Help"
      title="Contact & Support"
      intro="Use this page to find the right path for an order, ride, provider, courier, privacy or safety question."
    >
      <div className="mb-6 flex flex-wrap gap-3"><a href={`mailto:${SUPPORT_EMAIL}`} className="inline-flex min-h-11 items-center rounded-lg bg-primary px-5 py-3 text-sm font-semibold text-primary-foreground">Email support</a><Link href="/orders" className="inline-flex min-h-11 items-center rounded-lg border border-border px-5 py-3 text-sm font-semibold">View my orders</Link></div>
      <Section title="Order or ride support">
        <p>Have your order or ride reference, the relevant category, date, pickup or delivery details and a short description ready. Email <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>.</p>
        <Notice>NABYA currently provides public support by email only. Support hours are {SUPPORT_HOURS_LABEL}. NABYA aims to acknowledge ordinary support requests within 1–2 business days.</Notice>
      </Section>

      <Section title="Urgent safety concerns">
        <p>For an immediate danger, medical emergency, road incident or threat, call 000 first. Then email NABYA at <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a> with the minimum information needed to investigate.</p>
      </Section>

      <Section title="Provider, courier and driver support">
        <p>For onboarding, profile review, account access, service capability or operational questions, email <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. Do not email sensitive identity documents when NABYA has provided a secure upload path.</p>
      </Section>

      <Section title="Privacy and legal requests">
        <p>Privacy access, correction or deletion requests may initially be sent to <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. Legal notices and complaints should identify the relevant account or reference without including unnecessary health, payment or identity information.</p>
      </Section>

      <Section title="Business identity">
        <p>NABYA Pty Ltd · ACN 702 890 784 · ABN 21 702 890 784. Contact: <a className="font-bold text-primary underline underline-offset-4" href={`mailto:${SUPPORT_EMAIL}`}>{SUPPORT_EMAIL}</a>. See the <Link href="/terms" className="underline">approved Marketplace Platform Terms &amp; Conditions</Link> for the supplied tax provisions.</p>
      </Section>

      <div className="mt-10 flex flex-wrap gap-3">
        <Link href="/orders" className="inline-flex items-center gap-2 rounded-xl bg-primary px-4 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/90">View my orders</Link>
        <Link href="/privacy" className="inline-flex items-center gap-2 rounded-xl border border-border px-4 py-3 text-sm font-bold hover:bg-muted">Read privacy policy</Link>
      </div>
    </LegalLayout>
  );
}

export function IndependentProviderPage() {
  return (
    <LegalLayout
      eyebrow="Marketplace role"
      title="Independent Provider Disclaimer"
      intro="NABYA provides the technology layer that helps customers find and coordinate independent businesses and operators."
    >
      <Section title="NABYA is not the service provider">
        <Notice tone="primary">
          NABYA does not cook food, dispense medicines, sell or manufacture goods, deliver parcels, process laundry, perform trades, drive passengers or directly provide any service listed in the marketplace.
        </Notice>
        <p className="mt-4">The independent provider, pharmacy, retailer, laundry business, tradesperson, courier or driver is responsible for the underlying service and the accuracy of its own descriptions, availability, pricing, performance and legal obligations.</p>
      </Section>

      <Section title="What the platform does">
        <p>NABYA may provide discovery, request routing, status updates, communications, marketplace records and other technology features. A listing, rating, “verified” label or profile review should not be read as a guarantee of licensing, insurance, quality, safety, suitability or legal compliance.</p>
      </Section>

      <Section title="What customers should do">
        <p>Review the relevant operator and service information, provide accurate instructions, follow product or safety directions and raise problems promptly. For service-specific notices, see the <Link className="font-bold text-primary underline underline-offset-4" href="/pharmacy-disclaimer">Pharmacy & OTC</Link> and <Link className="font-bold text-primary underline underline-offset-4" href="/rides-disclaimer">Rides & Transport</Link> pages.</p>
      </Section>
    </LegalLayout>
  );
}

export function PharmacyDisclaimerPage() {
  return (
    <LegalLayout
      eyebrow="Pharmacy & health"
      title="Pharmacy & OTC Health Notice"
      intro="NABYA can help customers discover independent pharmacy partners, but it is not a pharmacy, prescriber, pharmacist or medical service."
    >
      <Section title="No medical advice">
        <Notice tone="primary">
          Information on NABYA is not medical advice, diagnosis, treatment or a substitute for speaking with a pharmacist, doctor or other qualified health professional.
        </Notice>
        <p className="mt-4">NABYA does not prescribe, dispense or approve medicines, assess clinical suitability, make clinical decisions, or replace pharmacist review. A listing or submitted request is not approval. The independent pharmacy is solely responsible for deciding whether a product may be supplied and for complying with requirements that apply to its service.</p>
      </Section>

      <Section title="Before ordering">
        <BulletList items={[
          "Read the product label, warnings, ingredients, age restrictions and directions.",
          "Ask a pharmacist or clinician about allergies, pregnancy, interactions, contraindications or symptoms that concern you.",
          "NABYA’s current marketplace model supports OTC and otherwise eligible non-prescription products only. NABYA does not currently provide a prescription-medicine ordering or dispensing workflow.",
          "Do not rely on a listing, image, price or delivery estimate as confirmation that a product is suitable or available.",
        ]} />
      </Section>

      <Section title="Urgent symptoms and product issues">
        <p>For severe, worsening or urgent symptoms, contact emergency services or a qualified health professional. Report damaged, incorrect or potentially unsafe products to the pharmacy and NABYA promptly, and follow any recall or return instruction provided by the pharmacy.</p>
      </Section>

      <Section title="Regulatory confirmation required">
        <p>NABYA has not verified a universal pharmacy licence, OTC authorisation or health-regulatory approval through this page. Participating pharmacies remain responsible for applicable Australian pharmacy, medicines and professional obligations. The operating model, state and territory requirements, product categories, age checks, privacy handling and consumer notices require specialist Australian legal and pharmacy review.</p>
      </Section>
    </LegalLayout>
  );
}

export function RidesDisclaimerPage() {
  return (
    <LegalLayout
      eyebrow="Rides & transport"
      title="Rides & Transport Notice"
      intro="NABYA provides technology for connecting passengers with independent drivers. It is not itself the driver, passenger carrier or transport operator."
    >
      <Section title="Independent transport provider">
        <Notice tone="primary">
          Rides are performed by independent drivers or transport operators. NABYA does not drive passengers, own or operate the vehicle, control the route, or guarantee a ride’s availability, timing, safety or suitability.
        </Notice>
        <p className="mt-4">The driver or transport operator is responsible for the vehicle, driving decisions, passenger safety, required approvals, insurance and transport obligations that apply to the service and location.</p>
      </Section>

      <Section title="Passenger responsibilities">
        <BulletList items={[
          "Enter accurate pickup and destination information and be ready at the agreed location.",
          "Follow reasonable driver and vehicle safety instructions and do not request unlawful or unsafe conduct.",
          "Use appropriate restraints and supervise children or vulnerable passengers as required.",
          "Do not bring prohibited, dangerous or unlawful goods into a vehicle.",
          "Report safety, fare, route or conduct issues promptly. Contact emergency services first for an immediate emergency.",
        ]} />
      </Section>

      <Section title="Transport regulation confirmation required">
        <p>NABYA has not verified a transport operator licence, driver accreditation, vehicle inspection, insurance product or state or territory approval through this page. The Australian transport model, jurisdictional requirements, passenger safeguards, incident process and insurance position require specialist legal and operational confirmation.</p>
      </Section>
    </LegalLayout>
  );
}

export function ContextualDisclosure({
  kind,
  serviceTotal,
  customerFee = CUSTOMER_PLATFORM_FEE_AUD,
}: {
  kind: "checkout" | "pharmacy" | "ride" | "provider" | "courier";
  serviceTotal?: number;
  customerFee?: number;
}) {
  const copy = {
    checkout: "You are requesting an independent marketplace service. NABYA coordinates the request but does not supply the goods or service.",
    pharmacy: "NABYA is an intermediary marketplace, not a pharmacy, pharmacist, prescriber or dispensing service. NABYA does not approve products or make clinical decisions; the independent pharmacy decides whether eligible non-prescription products may be supplied.",
    ride: "Rides are provided by independent drivers or transport operators. NABYA is not the driver or transport operator.",
    provider: "You use NABYA as an independent marketplace participant. Your employment or contractor status depends on the actual arrangement and applicable law. Review the Provider, Courier & Driver Terms before submitting or updating your profile.",
    courier: "You use NABYA as an independent marketplace participant. Your employment or contractor status depends on the actual arrangement and applicable law. Review the Provider, Courier & Driver Terms before connecting a courier profile.",
  }[kind];

  const href = kind === "pharmacy" ? "/pharmacy-disclaimer" : kind === "ride" ? "/rides-disclaimer" : kind === "provider" || kind === "courier" ? "/provider-terms" : "/independent-providers";

  return (
    <div className="rounded-xl border border-border bg-muted/50 px-4 py-3 text-xs font-medium leading-5 text-muted-foreground">
      <span>{copy} </span>
      <Link href={href} className="font-bold text-primary underline underline-offset-2">Read the disclosure</Link>
      <LegalAcceptance role={kind === "provider" ? "provider" : kind === "courier" ? "courier_driver" : "customer"} />
      {serviceTotal !== undefined && ["checkout", "pharmacy", "ride"].includes(kind) && (
        <div className="mt-3 border-t border-border pt-3 text-foreground">
          <div className="flex justify-between gap-4">
            <span>Service/order total</span>
            <span className="font-bold">A${serviceTotal.toFixed(2)}</span>
          </div>
          <div className="flex justify-between gap-4">
            <span>NABYA platform fee</span>
            <span className="font-bold">A${customerFee.toFixed(2)}</span>
          </div>
          <div className="mt-1 flex justify-between gap-4 font-black">
            <span>Total charged by Stripe Checkout</span>
            <span>A${customerCheckoutTotal(serviceTotal, customerFee).toFixed(2)}</span>
          </div>
        </div>
      )}
    </div>
  );
}

export function LegalFooter({ compact = false }: { compact?: boolean }) {
  if (compact) return <footer className="border-t border-border px-4 py-6 pb-24 md:pb-6"><div className="container mx-auto max-w-6xl">
    <div className="flex flex-wrap items-center justify-between gap-4 text-sm text-muted-foreground">
      <span>© {new Date().getFullYear()} NABYA Pty Ltd</span>
      <nav aria-label="Support and legal"><div className="flex flex-wrap gap-5"><Link href="/contact">Support</Link><Link href="/terms">Terms</Link><Link href="/privacy">Privacy</Link><button type="button" onClick={openCookiePreferences}>Cookie preferences</button></div></nav>
    </div>
    <details className="mt-4 text-xs text-muted-foreground"><summary className="cursor-pointer py-2">Company details & policies</summary><p className="my-3">ACN 702 890 784 · ABN 21 702 890 784.</p><div className="grid grid-cols-2 gap-3 sm:grid-cols-3">{legalLinks.map(link => <Link key={link.href} href={link.href}>{link.label}</Link>)}</div></details>
  </div></footer>;

  return (
    <footer className="border-t border-border bg-card px-4 py-12 md:px-6">
      <div className="container mx-auto max-w-6xl">
        <div className="grid gap-8 md:grid-cols-[1.2fr_2fr]">
          <div>
            <div className="font-display text-2xl font-black tracking-tight text-primary">NABYA<span className="text-accent">.</span></div>
            <p className="mt-3 max-w-sm text-sm font-medium leading-6 text-muted-foreground">
              A technology marketplace connecting customers with independent local businesses, providers, couriers and drivers.
            </p>
          </div>
          <div className="grid grid-cols-2 gap-x-6 gap-y-3 text-sm font-semibold sm:grid-cols-3">
            {legalLinks.map((link) => (
              <Link key={link.href} href={link.href} className="text-muted-foreground hover:text-primary">{link.label}</Link>
            ))}
            <button type="button" onClick={openCookiePreferences} className="text-left text-muted-foreground hover:text-primary">Cookie preferences</button>
          </div>
        </div>
        <div className="mt-8 flex flex-col gap-3 border-t border-border pt-6 text-xs font-medium text-muted-foreground sm:flex-row sm:items-center sm:justify-between">
          <span>© {new Date().getFullYear()} NABYA Pty Ltd · ACN 702 890 784 · ABN 21 702 890 784.</span>
          <span className="inline-flex items-center gap-2"><ShieldCheck className="h-4 w-4" /> Review service-specific terms before confirming.</span>
        </div>
      </div>
    </footer>
  );
}