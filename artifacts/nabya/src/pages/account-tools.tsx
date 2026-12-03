import React, { type ReactNode, useEffect, useState } from 'react';
import { SignOutButton, useUser } from '@clerk/react';
import {
  ArrowLeft,
  CheckCircle2,
  CreditCard,
  ExternalLink,
  LockKeyhole,
  LogOut,
  Settings,
  ShieldCheck,
} from 'lucide-react';
import { Link } from 'wouter';
import {
  DEFAULT_CUSTOMER_PREFERENCES,
  loadCustomerPreferences,
  saveCustomerPreferences,
  type CustomerPreferences,
} from '@/lib/customer-preferences';

function AccountToolPage({
  title,
  description,
  icon,
  children,
}: {
  title: string;
  description: string;
  icon: ReactNode;
  children: ReactNode;
}) {
  const { isLoaded, isSignedIn } = useUser();

  if (!isLoaded) {
    return <div className="p-8 text-center font-medium text-muted-foreground">Loading account…</div>;
  }

  if (!isSignedIn) {
    return (
      <div className="product-surface container mx-auto max-w-xl px-4 py-16 pb-24 text-center">
        <LockKeyhole className="mx-auto mb-5 h-12 w-12 text-primary" />
        <h1 className="font-display text-3xl font-black">Sign in to manage your account</h1>
        <p className="mt-3 text-muted-foreground">These settings are available only to the signed-in account.</p>
        <Link href="/sign-in" className="mt-7 inline-flex rounded-xl bg-primary px-6 py-3 font-bold text-primary-foreground">
          Sign in
        </Link>
      </div>
    );
  }

  return (
    <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
      <Link href="/account" className="mb-6 inline-flex items-center gap-2 text-sm font-bold text-primary hover:underline">
        <ArrowLeft className="h-4 w-4" />
        Back to account
      </Link>
      <header className="mb-8 flex items-start gap-4">
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          {icon}
        </div>
        <div>
          <h1 className="font-display text-4xl font-black tracking-tight">{title}</h1>
          <p className="mt-2 font-medium text-muted-foreground">{description}</p>
        </div>
      </header>
      {children}
    </div>
  );
}

export function PreferencesPage() {
  const { user } = useUser();
  const [preferences, setPreferences] = useState<CustomerPreferences>(
    DEFAULT_CUSTOMER_PREFERENCES,
  );
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!user?.id) return;
    setPreferences(loadCustomerPreferences(user.id));
  }, [user?.id]);

  const save = (event: React.FormEvent) => {
    event.preventDefault();
    if (!user?.id) return;
    saveCustomerPreferences(user.id, preferences);
    setSaved(true);
  };

  return (
    <AccountToolPage
      title="Preferences"
      description="Choose how your customer account opens common NABYA views."
      icon={<Settings className="h-6 w-6" />}
    >
      <form onSubmit={save} className="rounded-3xl border border-border bg-card p-6 shadow-sm">
        <fieldset>
          <legend className="font-display text-xl font-bold">Default My Orders view</legend>
          <p className="mt-2 text-sm text-muted-foreground">
            This preference is stored only in this browser for your signed-in NABYA account.
          </p>
          <div className="mt-5 grid gap-3 sm:grid-cols-2">
            {[
              { value: 'orders' as const, label: 'Orders & Services', detail: 'Food, pharmacy, grocery, parcel, laundry, trades and shopping.' },
              { value: 'rides' as const, label: 'Rides', detail: 'Open your passenger ride history first.' },
            ].map((option) => (
              <label key={option.value} className="flex cursor-pointer gap-3 rounded-2xl border border-border p-4 has-[:checked]:border-primary has-[:checked]:bg-primary/5">
                <input
                  type="radio"
                  name="defaultOrdersView"
                  value={option.value}
                  checked={preferences.defaultOrdersView === option.value}
                  onChange={() => {
                    setPreferences({ defaultOrdersView: option.value });
                    setSaved(false);
                  }}
                  className="mt-1 accent-primary"
                />
                <span>
                  <span className="block font-bold">{option.label}</span>
                  <span className="mt-1 block text-sm text-muted-foreground">{option.detail}</span>
                </span>
              </label>
            ))}
          </div>
        </fieldset>
        <div className="mt-6 flex flex-wrap items-center gap-3">
          <button type="submit" className="rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground hover:bg-primary/90">
            Save preference
          </button>
          {saved && (
            <span role="status" className="inline-flex items-center gap-2 text-sm font-bold text-emerald-700">
              <CheckCircle2 className="h-4 w-4" />
              Saved on this device
            </span>
          )}
        </div>
      </form>
    </AccountToolPage>
  );
}

export function PaymentMethodsPage() {
  return (
    <AccountToolPage
      title="Payment Methods"
      description="Manage how you pay through secure Stripe Checkout."
      icon={<CreditCard className="h-6 w-6" />}
    >
      <section className="rounded-3xl border border-border bg-card p-6 shadow-sm">
        <h2 className="mt-4 font-display text-2xl font-bold">Managed securely through Stripe Checkout</h2>
        <p className="mt-3 leading-7 text-muted-foreground">
          NABYA does not collect or display full card numbers, security codes or payment credentials. Payment details are entered on Stripe’s hosted Checkout page when you choose to pay.
        </p>
        <div className="mt-5 rounded-2xl border border-dashed border-border bg-muted/40 p-4">
          <p className="font-bold">Saved payment-method management is not available yet.</p>
          <p className="mt-1 text-sm text-muted-foreground">
            Choose or enter your payment method securely during Checkout. NABYA does not store your card details.
          </p>
        </div>
        <div className="mt-6 flex flex-wrap gap-3">
          <Link href="/orders" className="rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground">
            View my orders
          </Link>
          <Link href="/fees" className="inline-flex items-center gap-2 rounded-xl border border-border px-5 py-3 text-sm font-bold hover:bg-muted">
            Fees and commission
            <ExternalLink className="h-4 w-4" />
          </Link>
        </div>
      </section>
    </AccountToolPage>
  );
}

export function PrivacySecurityPage() {
  return (
    <AccountToolPage
      title="Privacy & Security"
      description="Review how NABYA protects account access and where to exercise privacy choices."
      icon={<ShieldCheck className="h-6 w-6" />}
    >
      <div className="grid gap-4">
        <section className="rounded-3xl border border-border bg-card p-6 shadow-sm">
          <h2 className="font-display text-xl font-bold">Authentication security</h2>
          <p className="mt-2 leading-7 text-muted-foreground">
            Sign-in and session security are handled by Clerk. NABYA does not weaken or bypass Clerk authentication on this page.
          </p>
          <SignOutButton>
            <button className="mt-5 inline-flex items-center gap-2 rounded-xl border border-destructive/30 px-5 py-3 text-sm font-bold text-destructive hover:bg-destructive/5">
              <LogOut className="h-4 w-4" />
              Log out of this device
            </button>
          </SignOutButton>
        </section>
        <section className="rounded-3xl border border-border bg-card p-6 shadow-sm">
          <h2 className="font-display text-xl font-bold">Privacy choices and requests</h2>
          <p className="mt-2 leading-7 text-muted-foreground">
            Review what information NABYA may process, or use the existing support channel for an access, correction or deletion request.
          </p>
          <div className="mt-5 flex flex-wrap gap-3">
            <Link href="/privacy" className="rounded-xl bg-primary px-5 py-3 text-sm font-bold text-primary-foreground">
              Read privacy policy
            </Link>
            <Link href="/contact" className="rounded-xl border border-border px-5 py-3 text-sm font-bold hover:bg-muted">
              Contact & Support
            </Link>
          </div>
        </section>
      </div>
    </AccountToolPage>
  );
}