import { useState } from "react";
import { zodResolver } from "@hookform/resolvers/zod";
import {
  useConfirmNewsletterSubscription,
  useCreateNewsletterSubscription,
  useUnsubscribeNewsletter,
} from "@workspace/api-client-react";
import type {
  NewsletterRequestAcknowledgement,
  NewsletterSubscriptionInput,
} from "@workspace/api-client-react";
import { AlertCircle, ArrowRight, Check, LockKeyhole, Mail, ShieldCheck } from "lucide-react";
import { useForm } from "react-hook-form";
import { z } from "zod";
import { Link } from "wouter";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import {
  Form,
  FormControl,
  FormField,
  FormItem,
  FormLabel,
  FormMessage,
} from "@/components/ui/form";
import { Input } from "@/components/ui/input";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";

const newsletterSchema = z.object({
  email: z.string().trim().email("Enter a valid email address.").max(254),
  firstName: z.string().trim().max(80, "Please use 80 characters or fewer."),
  segment: z.enum(["customer_updates", "provider_updates", "both"]),
  consent: z.boolean().refine((value) => value, "Please confirm your consent to continue."),
  website: z.string().max(200).optional(),
});

type NewsletterFormValues = z.infer<typeof newsletterSchema>;
type NewsletterMode = "signup" | "confirm" | "unsubscribe";

const allowedSources = new Set([
  "facebook",
  "instagram",
  "tiktok",
  "youtube",
  "linkedin",
  "x",
]);

function getModeAndToken(): { mode: NewsletterMode; token: string } {
  const params = new URLSearchParams(window.location.search);
  const path = window.location.pathname.replace(/\/+$/, "");
  const requestedMode =
    params.get("mode") ??
    params.get("action") ??
    (path.endsWith("/confirm")
      ? "confirm"
      : path.endsWith("/unsubscribe")
        ? "unsubscribe"
        : null);
  return {
    mode: requestedMode === "confirm" || requestedMode === "unsubscribe" ? requestedMode : "signup",
    token: params.get("token")?.trim() ?? "",
  };
}

function getAttribution(): Pick<NewsletterSubscriptionInput, "utmSource" | "utmCampaign" | "utmMedium"> {
  const params = new URLSearchParams(window.location.search);
  const rawSource = params.get("utm_source")?.trim().toLowerCase();
  const campaign = params.get("utm_campaign")?.trim();
  const medium = params.get("utm_medium")?.trim();
  return {
    ...(rawSource && allowedSources.has(rawSource) ? { utmSource: rawSource } : {}),
    ...(campaign ? { utmCampaign: campaign.slice(0, 160) } : {}),
    ...(medium ? { utmMedium: medium.slice(0, 120) } : {}),
  };
}

function AcknowledgementMessage({
  result,
  intent,
}: {
  result: NewsletterRequestAcknowledgement;
  intent: "signup" | "confirm" | "unsubscribe";
}) {
  const isReceived = result.status === "request_received";
  const isConfirmed = result.status === "confirmed";
  const isUnsubscribed = result.status === "unsubscribed";
  const isInvalid = result.status === "invalid_or_expired";

  let title = "Request received";
  let body = "Your request was processed.";
  if (intent === "signup" && isReceived) {
    title = "Your request is stored";
    body = "No email was sent. A new subscription remains pending until your address is confirmed; this response does not change an existing subscription.";
  } else if (intent === "confirm" && isConfirmed) {
    title = "Address confirmed";
    body = "The confirmation service reports that your subscription is confirmed.";
  } else if (intent === "unsubscribe" && isUnsubscribed) {
    title = "You are unsubscribed";
    body = "The unsubscribe service reports that this address has been unsubscribed.";
  } else if (isInvalid) {
    title = "This link can’t be used";
    body = "The token may be invalid or expired. Please check the link and try again.";
  } else if (isConfirmed) {
    title = "Confirmation recorded";
    body = "The confirmation service reports a confirmed status.";
  } else if (isUnsubscribed) {
    title = "Unsubscribe recorded";
    body = "The unsubscribe service reports an unsubscribed status.";
  }

  return (
    <div
      className={`rounded-2xl border p-5 ${isInvalid ? "border-amber-300 bg-amber-50 text-amber-950" : "border-[#c8ded4] bg-[#f0f7f2] text-[#173d30]"}`}
      role="status"
      aria-live="polite"
      data-testid="status-newsletter-result"
    >
      <div className="flex gap-3">
        <span className={`mt-0.5 grid h-8 w-8 shrink-0 place-items-center rounded-full ${isInvalid ? "bg-amber-200" : "bg-[#dcece2]"}`}>
          {isInvalid ? <AlertCircle size={17} aria-hidden="true" /> : <Check size={17} aria-hidden="true" />}
        </span>
        <div>
          <p className="font-display text-lg font-semibold" data-testid="text-result-title">{title}</p>
          <p className="mt-1 text-sm leading-6" data-testid="text-result-detail">{body}</p>
          {result.message ? <p className="mt-2 text-sm leading-6">{result.message}</p> : null}
        </div>
      </div>
    </div>
  );
}

function MutationError({ children }: { children: string }) {
  return (
    <p
      className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-3 text-sm text-rose-900"
      role="alert"
      data-testid="status-newsletter-error"
    >
      {children}
    </p>
  );
}

export default function NewsletterPage() {
  const { mode, token } = getModeAndToken();
  const createSubscription = useCreateNewsletterSubscription();
  const confirmSubscription = useConfirmNewsletterSubscription();
  const unsubscribe = useUnsubscribeNewsletter();
  const [signupResult, setSignupResult] = useState<NewsletterRequestAcknowledgement | null>(null);
  const [actionResult, setActionResult] = useState<NewsletterRequestAcknowledgement | null>(null);

  const form = useForm<NewsletterFormValues>({
    resolver: zodResolver(newsletterSchema),
    defaultValues: {
      email: "",
      firstName: "",
      segment: "customer_updates",
      consent: false,
      website: "",
    },
  });

  const handleSignup = (values: NewsletterFormValues) => {
    const data: NewsletterSubscriptionInput = {
      email: values.email.trim(),
      ...(values.firstName.trim() ? { firstName: values.firstName.trim() } : {}),
      segment: values.segment,
      consent: true,
      ...(values.website ? { website: values.website } : {}),
      ...getAttribution(),
    };
    setSignupResult(null);
    createSubscription.mutate(
      { data },
      {
        onSuccess: (result) => setSignupResult(result),
      },
    );
  };

  const handleTokenAction = () => {
    if (!token || token.length < 32 || token.length > 200) return;
    setActionResult(null);
    const options = { data: { token } };
    const mutation = mode === "confirm" ? confirmSubscription : unsubscribe;
    mutation.mutate(options, {
      onSuccess: (result) => setActionResult(result),
    });
  };

  const tokenActionPending = confirmSubscription.isPending || unsubscribe.isPending;
  const title = mode === "confirm" ? "Confirm your address" : mode === "unsubscribe" ? "Manage your subscription" : "A little more of what matters.";
  const description = mode === "signup"
    ? "Useful updates from the people and independent services that make everyday life work."
    : mode === "confirm"
      ? "Use the secure link token in this page to confirm your newsletter request."
      : "Use the secure link token in this page to unsubscribe.";

  return (
      <div className="min-h-[100dvh] overflow-hidden bg-[#f7f5ee] text-[#242c29]">
      <div className="pointer-events-none absolute inset-x-0 top-0 h-[540px] bg-[radial-gradient(ellipse_at_82%_10%,rgba(220,235,224,0.8),transparent_44%),radial-gradient(ellipse_at_12%_4%,rgba(247,225,207,0.65),transparent_38%)]" />
      <div className="relative mx-auto flex min-h-[100dvh] max-w-7xl flex-col px-5 sm:px-8">
        <header className="flex items-center justify-between py-6 sm:py-8">
          <div className="flex items-center gap-3" data-testid="brand-nabya">
            <span className="grid h-10 w-10 place-items-center rounded-[14px] bg-[#354d3f] text-sm font-bold tracking-[-0.08em] text-[#f6f3e9]">N</span>
            <span className="font-display text-[1.3rem] font-semibold tracking-[-0.045em]">nabya</span>
          </div>
          <div className="hidden items-center gap-2 rounded-full border border-[#dce2d8] bg-[#fbfaf6]/80 px-3.5 py-2 text-xs font-medium text-[#53645a] sm:flex" data-testid="status-privacy-note">
            <LockKeyhole size={14} aria-hidden="true" />
            Your inbox, your choice
          </div>
        </header>

        <section className="grid flex-1 items-center gap-12 pb-12 pt-8 lg:grid-cols-[minmax(0,1fr)_minmax(420px,0.83fr)] lg:gap-20 lg:pb-20 lg:pt-10">
          <div className="relative max-w-xl">
            <div className="mb-6 inline-flex items-center gap-2 rounded-full border border-[#d6e2d8] bg-[#f3f7f0] px-3.5 py-2 text-[11px] font-semibold uppercase tracking-[0.13em] text-[#45634f]" data-testid="text-newsletter-kicker">
              <span className="h-1.5 w-1.5 rounded-full bg-[#bb6d4d]" />
              The NABYA note
            </div>
            <h1 className="max-w-[12ch] font-display text-[3.1rem] font-semibold leading-[0.98] tracking-[-0.065em] text-[#26372e] sm:text-[4.3rem] lg:text-[5rem]" data-testid="text-newsletter-heading">
              {title}
            </h1>
            <p className="mt-6 max-w-lg text-base leading-7 text-[#58645d] sm:text-lg sm:leading-8" data-testid="text-newsletter-intro">
              {description}
            </p>

            {mode === "signup" ? (
              <div className="mt-10 space-y-5 border-t border-[#d9ded6] pt-6">
                <div className="flex gap-4">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#e7eee5] text-[#435f4e]"><Mail size={17} aria-hidden="true" /></span>
                  <div>
                    <p className="font-display text-base font-semibold text-[#34443a]">Only the useful bits</p>
                    <p className="mt-1 max-w-md text-sm leading-6 text-[#68736b]">News, practical updates and stories for the audience you choose. No surprises.</p>
                  </div>
                </div>
                <div className="flex gap-4">
                  <span className="grid h-10 w-10 shrink-0 place-items-center rounded-full bg-[#f3e8df] text-[#9b5c41]"><ShieldCheck size={17} aria-hidden="true" /></span>
                  <div>
                    <p className="font-display text-base font-semibold text-[#34443a]">Consent stays yours</p>
                    <p className="mt-1 max-w-md text-sm leading-6 text-[#68736b]">Choose exactly what you want. You can withdraw consent at any time.</p>
                  </div>
                </div>
              </div>
            ) : (
              <div className="mt-9 max-w-md rounded-2xl border border-[#d9ded6] bg-[#fbfaf6]/80 p-5">
                <p className="text-sm leading-6 text-[#58645d]">
                  {mode === "confirm"
                    ? "Confirmation only takes effect if the confirmation service accepts this token."
                    : "Your subscription is not changed until the unsubscribe service accepts this token."}
                </p>
              </div>
            )}
          </div>

          <div className="relative mx-auto w-full max-w-[510px]">
            <div className="absolute -right-5 -top-5 hidden h-24 w-24 rounded-full border border-[#d3dfd3] sm:block" aria-hidden="true" />
            <div className="absolute -bottom-6 -left-6 hidden h-20 w-20 rounded-full bg-[#ead9c9]/60 sm:block" aria-hidden="true" />
            <div className="relative rounded-[26px] border border-[#e4e1d8] bg-[#fffefa] p-6 shadow-[0_22px_70px_-40px_rgba(39,58,46,0.35)] sm:rounded-[30px] sm:p-9">
              {mode === "signup" ? (
                <>
                  <div className="mb-7">
                    <p className="font-display text-2xl font-semibold tracking-[-0.04em] text-[#2c3d32]" data-testid="text-signup-form-title">Join the list</p>
                    <p className="mt-2 text-sm leading-6 text-[#727b72]">A couple of details, then your choice is recorded.</p>
                  </div>

                  {signupResult ? (
                    <div className="space-y-5">
                      <AcknowledgementMessage result={signupResult} intent="signup" />
                      <button
                        type="button"
                        onClick={() => { setSignupResult(null); form.reset(); }}
                        className="inline-flex min-h-11 items-center gap-2 text-sm font-semibold text-[#496b53] underline decoration-[#b7c9b8] underline-offset-4 hover:text-[#304c39]"
                        data-testid="button-signup-another"
                      >
                        Add another address <ArrowRight size={15} aria-hidden="true" />
                      </button>
                    </div>
                  ) : (
                    <Form {...form}>
                      <form onSubmit={form.handleSubmit(handleSignup)} className="space-y-5" noValidate>
                        <input
                          {...form.register("website")}
                          type="text"
                          tabIndex={-1}
                          autoComplete="off"
                          aria-hidden="true"
                          className="absolute -left-[10000px] h-px w-px overflow-hidden opacity-0"
                          data-testid="input-newsletter-website"
                        />
                        <FormField
                          control={form.control}
                          name="email"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel className="text-sm font-semibold text-[#3d4b41]">Email address</FormLabel>
                              <FormControl>
                                <Input
                                  {...field}
                                  type="email"
                                  autoComplete="email"
                                  placeholder="you@example.com"
                                  className="h-12 rounded-xl border-[#d9ded6] bg-[#fdfcf8] px-4 text-sm placeholder:text-[#a0a69e] focus-visible:ring-[#55745d]"
                                  data-testid="input-newsletter-email"
                                />
                              </FormControl>
                              <FormMessage data-testid="error-newsletter-email" />
                            </FormItem>
                          )}
                        />
                        <FormField
                          control={form.control}
                          name="firstName"
                          render={({ field }) => (
                            <FormItem>
                              <FormLabel className="text-sm font-semibold text-[#3d4b41]">First name <span className="font-normal text-[#838a81]">(optional)</span></FormLabel>
                              <FormControl>
                                <Input
                                  {...field}
                                  autoComplete="given-name"
                                  placeholder="What should we call you?"
                                  className="h-12 rounded-xl border-[#d9ded6] bg-[#fdfcf8] px-4 text-sm placeholder:text-[#a0a69e] focus-visible:ring-[#55745d]"
                                  data-testid="input-newsletter-first-name"
                                />
                              </FormControl>
                              <FormMessage data-testid="error-newsletter-first-name" />
                            </FormItem>
                          )}
                        />

                        <FormField
                          control={form.control}
                          name="segment"
                          render={({ field }) => (
                            <FormItem className="space-y-3">
                              <FormLabel className="text-sm font-semibold text-[#3d4b41]">I’d like updates for</FormLabel>
                              <FormControl>
                                <RadioGroup
                                  onValueChange={field.onChange}
                                  value={field.value}
                                  className="grid gap-2"
                                  data-testid="group-newsletter-audience"
                                >
                                  {[
                                    ["customer_updates", "Customer updates", "New services and marketplace news"],
                                    ["provider_updates", "Independent-provider updates", "Tools and news for service providers"],
                                    ["both", "Both", "The full NABYA picture"],
                                  ].map(([value, label, detail]) => (
                                    <label
                                      key={value}
                                      htmlFor={`audience-${value}`}
                                      className={`flex cursor-pointer items-start gap-3 rounded-xl border px-3.5 py-3 transition-colors ${field.value === value ? "border-[#78917a] bg-[#f2f6ef]" : "border-[#e4e5dd] bg-[#fffefa] hover:border-[#bac9ba]"}`}
                                      data-testid={`option-newsletter-${value}`}
                                    >
                                      <RadioGroupItem
                                        id={`audience-${value}`}
                                        value={value}
                                        className="mt-0.5 border-[#9ca99d] text-[#496b53]"
                                        data-testid={`radio-newsletter-${value}`}
                                      />
                                      <span className="min-w-0">
                                        <span className="block text-sm font-semibold text-[#3b4a40]">{label}</span>
                                        <span className="mt-0.5 block text-xs leading-5 text-[#788078]">{detail}</span>
                                      </span>
                                    </label>
                                  ))}
                                </RadioGroup>
                              </FormControl>
                              <FormMessage data-testid="error-newsletter-segment" />
                            </FormItem>
                          )}
                        />

                        <FormField
                          control={form.control}
                          name="consent"
                          render={({ field }) => (
                            <FormItem className="rounded-xl border border-[#eadfd5] bg-[#faf5ef] p-4">
                              <div className="flex items-start gap-3">
                                <FormControl>
                                  <Checkbox
                                    checked={field.value}
                                    onCheckedChange={field.onChange}
                                    className="mt-0.5 border-[#a5aaa0] data-[state=checked]:border-[#496b53] data-[state=checked]:bg-[#496b53]"
                                    data-testid="checkbox-newsletter-consent"
                                  />
                                </FormControl>
                                <FormLabel className="cursor-pointer text-[13px] font-normal leading-[1.65] text-[#4f5a51]">
                                  I agree to receive up to three newsletter emails per week for the audience I selected. I can withdraw consent at any time.
                                </FormLabel>
                              </div>
                              <p className="ml-7 mt-2 text-xs leading-5 text-[#777d74]">
                                This is optional and separate from marketplace registration. It does not approve providers or guarantee that services will be available.
                              </p>
                              <FormMessage className="ml-7" data-testid="error-newsletter-consent" />
                            </FormItem>
                          )}
                        />

                        {createSubscription.isError ? (
                          <MutationError>We couldn’t store your request just now. Please try again.</MutationError>
                        ) : null}
                        <Button
                          type="submit"
                          disabled={createSubscription.isPending}
                          className="group h-12 w-full rounded-xl bg-[#354d3f] text-sm font-semibold text-[#fffefa] shadow-none transition-colors hover:bg-[#293f33] disabled:opacity-65"
                          data-testid="button-newsletter-submit"
                        >
                          {createSubscription.isPending ? (
                            <span className="flex items-center gap-2" data-testid="status-newsletter-submitting">
                              <span className="h-4 w-4 animate-pulse rounded-full bg-[#b6c8b6]" /> Saving your request…
                            </span>
                          ) : (
                            <span className="flex items-center gap-2">Save my choice <ArrowRight size={16} className="transition-transform group-hover:translate-x-0.5" aria-hidden="true" /></span>
                          )}
                        </Button>
                        <p className="text-center text-xs leading-5 text-[#858a82]" data-testid="text-newsletter-pending-note">
                          New subscriptions remain pending until confirmation. No email is sent, and this form does not change an existing subscription.
                        </p>
                      </form>
                    </Form>
                  )}
                </>
              ) : (
                <div className="space-y-6">
                  <div>
                    <p className="font-display text-2xl font-semibold tracking-[-0.04em] text-[#2c3d32]" data-testid="text-token-action-title">
                      {mode === "confirm" ? "Confirm newsletter request" : "Unsubscribe from updates"}
                    </p>
                    <p className="mt-2 text-sm leading-6 text-[#727b72]">
                      {mode === "confirm" ? "This action uses the token in your link." : "This action uses the token in your link."}
                    </p>
                  </div>
                  {!token || token.length < 32 || token.length > 200 ? (
                    <MutationError>This link is missing a valid token. Please use the complete link provided to you.</MutationError>
                  ) : null}
                  {actionResult ? <AcknowledgementMessage result={actionResult} intent={mode} /> : null}
                  {(mode === "confirm" ? confirmSubscription.isError : unsubscribe.isError) ? (
                    <MutationError>We couldn’t process this link just now. Please try again.</MutationError>
                  ) : null}
                  <Button
                    type="button"
                    onClick={handleTokenAction}
                    disabled={!token || token.length < 32 || token.length > 200 || tokenActionPending}
                    className="h-12 w-full rounded-xl bg-[#354d3f] text-sm font-semibold text-[#fffefa] shadow-none hover:bg-[#293f33] disabled:opacity-60"
                    data-testid={mode === "confirm" ? "button-newsletter-confirm" : "button-newsletter-unsubscribe"}
                  >
                    {tokenActionPending ? (
                      <span data-testid="status-newsletter-token-pending">Processing…</span>
                    ) : mode === "confirm" ? "Confirm request" : "Unsubscribe"}
                  </Button>
                  <p className="text-center text-xs leading-5 text-[#858a82]" data-testid="text-token-action-disclaimer">
                    We’ll show the result returned by the service. Nothing changes unless the token is accepted.
                  </p>
                </div>
              )}
            </div>

            <div className="mt-6 flex flex-col items-center justify-between gap-3 px-2 text-xs text-[#737b72] sm:flex-row">
              <span data-testid="text-newsletter-frequency">Up to 3 emails a week, for your chosen audience.</span>
              <Link href="/privacy" className="inline-flex min-h-11 items-center gap-1 font-semibold text-[#48664f] underline decoration-[#b6c7b5] underline-offset-4 hover:text-[#304c39]" data-testid="link-newsletter-privacy">
                Privacy details <ArrowRight size={13} aria-hidden="true" />
              </Link>
            </div>
          </div>
        </section>

        <footer className="flex flex-col gap-2 border-t border-[#dce0d7] py-5 text-xs text-[#7c8379] sm:flex-row sm:items-center sm:justify-between">
          <p data-testid="text-newsletter-footer">NABYA · Australian independent services, made more connected.</p>
          <p>Consent is specific. Your choice can change.</p>
        </footer>
      </div>
      </div>
  );
}
