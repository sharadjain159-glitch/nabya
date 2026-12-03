import { Link } from "wouter";

export function ProviderEnquiryCta({ href = "/join#website-enquiry" }: { href?: string }) {
  return (
    <aside aria-label="Provider enquiries" className="border-t border-border py-6">
      <h2 className="text-xl font-bold">Independent business or service provider?</h2>
      <p className="mt-2 max-w-2xl text-sm text-muted-foreground">
        Register your interest through NABYA’s website form. Every enquiry is reviewed; submitting it does not approve or activate a provider account.
      </p>
      <a
        href={href}
        className="mt-4 inline-flex min-h-12 w-full items-center justify-center rounded-lg bg-primary px-5 py-3 text-center text-sm font-bold text-primary-foreground shadow-sm hover:bg-primary/90 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-4 sm:w-auto"
      >
        Register as an Independent Service Provider
      </a>
      <p className="mt-3 text-xs text-muted-foreground">
        Review NABYA’s{" "}
        <Link href="/privacy" className="underline">Privacy Policy</Link> before submitting.
      </p>
    </aside>
  );
}
