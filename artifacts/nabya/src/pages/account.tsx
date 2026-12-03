import { PageHeading, PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import React, { useEffect, useState, useRef } from 'react';
import { useUser, useAuth, useClerk, SignOutButton } from '@clerk/react';
import { User, LogOut, Settings, CreditCard, Shield, HelpCircle, Store, Truck, ListOrdered } from 'lucide-react';
import { Link } from 'wouter';
import {
  getGetDriverAccountQueryKey,
  getGetProviderAccountQueryKey,
  useGetDriverAccount,
  useGetProviderAccount,
} from '@workspace/api-client-react';
import { getUserScopedQueryKey } from '@/lib/queryClient';

export default function AccountPage() {
  const { user, isSignedIn, isLoaded } = useUser();
  const { getToken } = useAuth();
  const { openUserProfile } = useClerk();
  const driverAccountQueryKey = getUserScopedQueryKey(
    getGetDriverAccountQueryKey(),
    user?.id,
    'courier',
  );
  const providerAccountQueryKey = getUserScopedQueryKey(
    getGetProviderAccountQueryKey(),
    user?.id,
    'provider',
  );
  const { data: driverAccount, isLoading: loadingDriverAccount } = useGetDriverAccount({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: driverAccountQueryKey,
    },
  });
  const { data: providerAccount, isLoading: loadingProviderAccount } = useGetProviderAccount({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: providerAccountQueryKey,
    },
  });
  const [stripeStatus, setStripeStatus] = useState<{
    type: string;
    status: string;
    stripeAccountId: string | null;
    chargesEnabled: boolean;
    payoutsEnabled: boolean;
    detailsSubmitted: boolean;
    bankPayoutEvidence?: Array<{
      payoutReference: string; mode: string; status: string; amountCents: number;
      currency: string; observedAt: string; arrivalDate: string | null; failureCode: string | null;
    }>;
  } | null>(null);
  const [stripeLoading, setStripeLoading] = useState(false);
  const [stripeError, setStripeError] = useState('');
  const statusIdentity = useRef(user?.id);
  statusIdentity.current = user?.id;

  const loadStripeStatus = async () => {
    if (!isSignedIn) return;
    const requestedIdentity = user?.id;
    setStripeLoading(true);
    setStripeError('');
    try {
      const response = await fetch('/api/stripe/connect/status', {
        headers: { Authorization: `Bearer ${await getToken()}` },
        credentials: 'include',
      });
      if (requestedIdentity !== statusIdentity.current) return;
      if (response.status === 403) {
        setStripeStatus(null);
        return;
      }
      const payload = await response.json();
      if (requestedIdentity !== statusIdentity.current) return;
      if (!response.ok) throw new Error(payload.error || 'Unable to load Stripe status');
      setStripeStatus(payload);
    } catch (error) {
      if (requestedIdentity === statusIdentity.current) setStripeError(error instanceof Error ? error.message : 'Unable to load Stripe status');
    } finally {
      if (requestedIdentity === statusIdentity.current) setStripeLoading(false);
    }
  };

  useEffect(() => {
    setStripeStatus(null);
    setStripeError('');
    void loadStripeStatus();
  }, [isSignedIn, user?.id]);

  useEffect(() => {
    if (!isSignedIn) return;
    const params = new URLSearchParams(window.location.search);
    const sessionId = params.get('session_id');
    if (params.get('payment') !== 'success' || !sessionId) return;
    void (async () => fetch('/api/stripe/checkout/reconcile', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await getToken()}` },
      body: JSON.stringify({ sessionId }),
    }))().then((response) => {
      if (response.ok) {
        window.history.replaceState(null, '', '/account?payment=success');
      }
    });
  }, [isSignedIn, user?.id]);

  const beginStripeOnboarding = async () => {
    const onboardingWindow = window.open('about:blank', '_blank');
    if (!onboardingWindow) {
      setStripeError('Your browser blocked the Stripe onboarding window. Allow pop-ups and try again.');
      return;
    }
    onboardingWindow.opener = null;
    setStripeLoading(true);
    setStripeError('');
    try {
      const response = await fetch('/api/stripe/connect/account-link', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${await getToken()}` },
        body: JSON.stringify({}),
      });
      const payload = await response.json();
      if (!response.ok) throw new Error(payload.error || 'Unable to start Stripe onboarding');
      if (typeof payload.url !== 'string') throw new Error('Stripe did not return an onboarding link');
      onboardingWindow.location.href = payload.url;
      onboardingWindow.focus();
      setStripeLoading(false);
    } catch (error) {
      onboardingWindow.close();
      setStripeError(error instanceof Error ? error.message : 'Unable to start Stripe onboarding');
      setStripeLoading(false);
    }
  };
  const hasAdminAccess =
    user?.publicMetadata?.role === 'admin' ||
    user?.publicMetadata?.nabyaAdmin === true;
  const accessLabels = ['Customer'];
  if (hasAdminAccess) accessLabels.push('Admin');
  if (driverAccount?.driver) accessLabels.push('Courier');
  if (providerAccount?.provider) accessLabels.push('Provider');
  const loadingAccess =
    Boolean(isSignedIn) && (loadingDriverAccount || loadingProviderAccount);
  // Every authenticated account is also a customer, regardless of
  // provider/courier ownership.
  const showMyOrders = Boolean(isSignedIn);

  if (!isLoaded) return <PageLoading label="Loading account…" />;
  if (!isSignedIn) return <div className="product-surface container mx-auto max-w-2xl px-4 py-12"><PageHeading title="Your NABYA account" description="Sign in to manage your details, bookings and payments." /><Link href="/sign-in" className="inline-flex rounded-lg bg-primary px-5 py-3 font-semibold text-primary-foreground">Sign in</Link></div>;

  return (
    <div className="product-surface container mx-auto max-w-6xl px-4 py-8 pb-24 md:pb-8">
      <PageHeading title="Account" description="Your details, payments and workspace settings." />
      <div className="account-workspace"><aside>

      <div className="account-identity">
        <div className="account-identity-avatar">
          {user?.firstName?.charAt(0) || <User className="w-8 h-8" />}
        </div>
        <div className="min-w-0 flex-1 break-words">
          <h2 className="text-2xl font-bold font-display">
            {user?.fullName || user?.primaryEmailAddress?.emailAddress || ''}
          </h2>
          <p className="text-muted-foreground font-medium">
            {user?.primaryEmailAddress?.emailAddress || ''}
          </p>
          <div className="mt-2 inline-flex items-center px-2.5 py-1 rounded-full bg-muted text-xs font-bold uppercase tracking-wider text-muted-foreground">
            Account access: {loadingAccess ? 'Checking…' : accessLabels.join(' · ')}
          </div>
          <div className="account-profile-tools"><button type="button" onClick={() => openUserProfile()}>Edit profile & security</button></div>
        </div>
      </div>
      </aside><section aria-label="Account tools">
      {stripeError && <WorkspaceFailure title="Payment setup could not be checked" error={new Error(stripeError)} retry={() => void loadStripeStatus()} label="Retry payment setup" busy={stripeLoading} />}
      {stripeStatus && (
        <div className="account-payment">
          <div className="flex items-start gap-4">
            <div className="w-10 h-10 rounded-xl bg-primary/10 text-primary flex items-center justify-center shrink-0">
              <CreditCard className="w-5 h-5" />
            </div>
            <div className="min-w-0 flex-1 break-words">
              <h2 className="font-display font-bold text-lg">Payment setup & earnings</h2>
              <p className="mt-2 text-sm text-muted-foreground">Payment setup and bank payout status are shown separately.</p>

              <p className="text-sm text-muted-foreground mt-1">
                Set up your Stripe account to receive provider or courier earnings. Completing payment setup does not replace provider or courier approval.
              </p>
              {stripeStatus ? (
                <div className="mt-4 flex flex-wrap items-center gap-3">
                  <span className="rounded-full bg-muted px-3 py-1 text-xs font-bold uppercase tracking-wider">
                    {stripeStatus.status.replace('_', ' ')}
                  </span>
                  <span className="text-xs text-muted-foreground">
                    {stripeStatus.chargesEnabled && stripeStatus.payoutsEnabled
                      ? 'Payment setup complete'
                      : 'Payment setup details still required'}
                  </span>
                </div>
              ) : (
                <p className="mt-4 text-sm font-medium text-muted-foreground">Not connected</p>
              )}
              {stripeError && (
                <p className="mt-3 text-sm text-destructive">{stripeError}</p>
              )}
              <button
                type="button"
                onClick={() => void beginStripeOnboarding()}
                disabled={stripeLoading}
                className="mt-4 rounded-xl bg-primary px-4 py-2.5 text-sm font-bold text-primary-foreground disabled:opacity-60"
              >
                {stripeLoading ? 'Opening secure onboarding…' : stripeStatus?.status === 'active' ? 'Review payment details' : 'Set up payments'}
              </button>
              <details className="mt-4 border-t border-border pt-2"><summary className="text-sm font-medium cursor-pointer">Bank payout history</summary>              <div className="mt-3 text-sm" aria-label="Recorded bank payout evidence">
                <p>Stripe bank-payout status is separate from transfers and recorded earnings. Bank arrival is not verified here.</p>
                {!stripeStatus.bankPayoutEvidence?.length ? <p className="mt-2">No verified Stripe bank-payout observations recorded.</p> :
                  <ul className="mt-2 space-y-2">{stripeStatus.bankPayoutEvidence.map(payout => (
                    <li key={`${payout.mode}:${payout.payoutReference}`}>
                      {payout.mode.toUpperCase()} · {payout.payoutReference} · {(payout.amountCents / 100).toLocaleString('en-AU', {style: 'currency', currency: 'AUD'})} · Stripe status: {payout.status}
                      {payout.failureCode && <span> · Failure: {payout.failureCode}</span>}
                      <span className="block text-muted-foreground">Observed {new Date(payout.observedAt).toLocaleString('en-AU')}; not a bank statement confirmation.</span>
                    </li>
                  ))}</ul>}
              </div></details>
            </div>
          </div>
        </div>
      )}

      <div className="account-links">
        {hasAdminAccess && <Link href="/admin" className="flex items-center gap-4 px-4 py-4 font-semibold">Administration</Link>}
        {showMyOrders && (
          <Link href="/orders" className="flex items-center gap-4 bg-card border border-border rounded-2xl p-4 hover:bg-muted/50 transition-colors text-left group">
            <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary border border-primary/10">
              <ListOrdered className="w-5 h-5" />
            </div>
            <span className="font-bold flex-1">My Orders</span>
          </Link>
        )}
        <Link href="/provider" className="flex items-center gap-4 bg-card border border-border rounded-2xl p-4 hover:bg-muted/50 transition-colors text-left group">
          <div className="w-10 h-10 rounded-xl bg-primary/10 flex items-center justify-center text-primary border border-primary/10">
            <Store className="w-5 h-5" />
          </div>
          <span className="font-bold flex-1">Provider account</span>
        </Link>
        <Link href="/driver" className="flex items-center gap-4 bg-card border border-border rounded-2xl p-4 hover:bg-muted/50 transition-colors text-left group">
          <div className="w-10 h-10 rounded-xl bg-secondary/20 flex items-center justify-center text-secondary-foreground border border-secondary/20">
            <Truck className="w-5 h-5" />
          </div>
          <span className="font-bold flex-1">Courier account</span>
        </Link>
        {[
          { icon: Settings, label: 'Preferences', href: '/preferences' },
          { icon: CreditCard, label: 'Payment Methods', href: '/payment-methods' },
          { icon: Shield, label: 'Privacy & Security', href: '/privacy-security' },
          { icon: HelpCircle, label: 'Help & Support', href: '/contact' },
        ].map((item) => (
          <Link key={item.href} href={item.href} className="flex items-center gap-4 bg-card border border-border rounded-2xl p-4 hover:bg-muted/50 transition-colors text-left group">
            <div className="w-10 h-10 rounded-xl bg-muted flex items-center justify-center text-foreground group-hover:bg-background transition-colors border border-border/50">
              <item.icon className="w-5 h-5" />
            </div>
            <span className="font-bold flex-1">{item.label}</span>
          </Link>
        ))}

        <SignOutButton>
          <button className="flex items-center gap-4 bg-card border border-destructive/20 rounded-2xl p-4 hover:bg-destructive/5 transition-colors text-left text-destructive mt-4 group">
            <div className="w-10 h-10 rounded-xl bg-destructive/10 flex items-center justify-center group-hover:bg-destructive/20 transition-colors">
              <LogOut className="w-5 h-5" />
            </div>
            <span className="font-bold flex-1">Log out</span>
          </button>
        </SignOutButton>
      </div></section></div>
    </div>
  );
}
