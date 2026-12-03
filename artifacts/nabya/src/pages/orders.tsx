import { matchesBookingSearch } from '@/lib/booking-search';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { waitingForOrder } from '@/lib/catalog-workflows';
import React, { useEffect, useRef, useState } from 'react';
import {
  getListOrdersQueryKey,
  getListRidesQueryKey,
  useListOrders,
  useListRides,
  customFetch,
} from '@workspace/api-client-react';
import { Package, Bike, ArrowRight, Clock, MapPin, CheckCircle2 } from 'lucide-react';
import { useQueryClient } from '@tanstack/react-query';
import { format } from 'date-fns';
import { getUserScopedQueryKey } from '@/lib/queryClient';
import { useUser } from '@clerk/react';
import { Link } from 'wouter';
import { loadCustomerPreferences } from '@/lib/customer-preferences';
import { TrackingCard } from '@/components/tracking';
import { CustomerExperiencePanel } from '@/components/phase5-trust';
import { canContinueCheckout } from '@/lib/payment-retry';
import { canRequestCancellation } from '@/lib/cancellation-request';
import { completionBanner, completionKey, indexCompletions, type OwnCompletion } from '@/lib/completion-ui';
import { redirectToCheckout } from '@/lib/checkout-redirect';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

const previousOrderStatuses = new Set(['delivered', 'completed', 'cancelled', 'rejected']);
const receiptPaymentStatuses = new Set(['paid', 'partially_refunded', 'refunded', 'disputed']);

type CustomerReceipt = {
  documentType: string;
  intermediary: { name: string; role: string; abn: string; email: string };
  suppliedBy: { name: string; abn?: string };
  deliveryDriver?: { name: string };
  transaction: { reference: string; date: string; service: string; description: string };
  pricing: { currency: string; subtotal?: number; deliveryFee?: number; fare?: number; serviceTotal: number; customerFee: number; total: number; originalTotalPaid?: number; refundedAmount?: number; netPaid?: number };
  payment: { status: string; disputedAmount?: number; disputeStatus?: string };
};

export default function OrdersPage() {
  const queryClient = useQueryClient();
  const [cancellingDraft, setCancellingDraft] = useState<string | null>(null);
  const [draftMessage, setDraftMessage] = useState<{key:string; text:string} | null>(null);
  const [tab, setTab] = useState<'orders' | 'rides'>('orders');
  const [selectedReceipt, setSelectedReceipt] = useState<{
    key: string;
    kind: 'order' | 'ride';
    id: string;
    ownerId: string;
    value: CustomerReceipt | null;
  } | null>(null);
  const [loadingReceipt, setLoadingReceipt] = useState<string | null>(null);
  const [receiptError, setReceiptError] = useState<string | null>(null);
  const receiptRequestId = useRef(0);
  const [completions, setCompletions] = useState<Map<string, OwnCompletion>>(new Map());
  const [completionMessage, setCompletionMessage] = useState<{ key: string; text: string } | null>(null);
  const [reporting, setReporting] = useState<{ key: string; reason: string } | null>(null);
  const [completionBusy, setCompletionBusy] = useState(false);
  const [cancelRequest, setCancelRequest] = useState<{ id: string; nonce: number } | undefined>(undefined);
  const [checkoutKey, setCheckoutKey] = useState<string | null>(null);
  const [checkoutError, setCheckoutError] = useState<{ key: string; message: string } | null>(null);
  const [checkoutFallback, setCheckoutFallback] = useState<{ key: string; url: string } | null>(null);
  const { user, isLoaded, isSignedIn } = useUser();
  const [bookingSearch, setBookingSearch] = useState('');
  const currentUserIdRef = useRef<string | null>(null);
  currentUserIdRef.current = isSignedIn && user?.id ? user.id : null;
  const isSelectedReceiptForCurrentUser = Boolean(
    currentUserIdRef.current &&
    selectedReceipt?.ownerId === currentUserIdRef.current
  );

  useEffect(() => {
    if (!user?.id) return;
    setTab(loadCustomerPreferences(user.id).defaultOrdersView);
  }, [user?.id]);

  useEffect(() => {
    setBookingSearch('');
    receiptRequestId.current += 1;
    setSelectedReceipt(null);
    setReceiptError(null);
    setLoadingReceipt(null);
  }, [isSignedIn, user?.id]);

  const customerOrderParams = { scope: 'customer' as const };
  const customerRideParams = { scope: 'customer' as const };
  const customerOrdersQueryKey = getUserScopedQueryKey(
    getListOrdersQueryKey(customerOrderParams),
    user?.id,
    'customer',
  );
  const customerRidesQueryKey = getUserScopedQueryKey(
    getListRidesQueryKey(customerRideParams),
    user?.id,
    'customer',
  );
  const { data: orders, isLoading: loadingOrders, isError: ordersError, error: orderError, refetch: refetchOrders, isFetching: fetchingOrders } = useListOrders(customerOrderParams, {
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: customerOrdersQueryKey,
      refetchInterval: 15_000,
      refetchOnWindowFocus: true,
    },
  });
  const { data: rides, isLoading: loadingRides, isError: ridesError, error: rideError, refetch: refetchRides, isFetching: fetchingRides } = useListRides(customerRideParams, {
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: customerRidesQueryKey,
      refetchInterval: 15_000,
      refetchOnWindowFocus: true,
    },
  });
  const currentOrders = (orders ?? []).filter((order) => !previousOrderStatuses.has(order.status) && matchesBookingSearch(order, bookingSearch));
  const previousOrders = (orders ?? []).filter((order) => previousOrderStatuses.has(order.status) && matchesBookingSearch(order, bookingSearch));
  const visibleRides = (rides ?? []).filter(ride => matchesBookingSearch(ride, bookingSearch));
  const orderSections = [
    { title: 'Current orders', emptyMessage: 'No current orders', items: currentOrders },
    { title: 'Previous orders', emptyMessage: 'No previous orders', items: previousOrders },
  ];

  const loadReceipt = async (kind: 'order' | 'ride', id: string) => {
    const ownerId = currentUserIdRef.current;
    if (!ownerId) return;
    const key = `${kind}:${id}`;
    const requestId = ++receiptRequestId.current;
    setSelectedReceipt({ key, kind, id, ownerId, value: null });
    setLoadingReceipt(key);
    setReceiptError(null);
    try {
      const value = await customFetch<CustomerReceipt>(`/api/${kind === 'order' ? 'orders' : 'rides'}/${encodeURIComponent(id)}/receipt`);
      if (receiptRequestId.current === requestId && currentUserIdRef.current === ownerId) {
        setSelectedReceipt({ key, kind, id, ownerId, value });
      }
    } catch (error) {
      if (receiptRequestId.current === requestId && currentUserIdRef.current === ownerId) {
        setReceiptError(error instanceof Error ? error.message : 'Unable to load the receipt.');
      }
    } finally {
      if (receiptRequestId.current === requestId && currentUserIdRef.current === ownerId) {
        setLoadingReceipt(null);
      }
    }
  };

  const closeReceipt = () => {
    receiptRequestId.current += 1;
    setSelectedReceipt(null);
    setReceiptError(null);
    setLoadingReceipt(null);
  };

  const continueCheckout = async (kind: 'order' | 'ride', id: string) => {
    const key = `${kind}:${id}`;
    setCheckoutKey(key);
    setCheckoutError(null);
    setCheckoutFallback(null);
    try {
      const checkoutUrl = await redirectToCheckout(kind, id);
      if (checkoutUrl) setCheckoutFallback({ key, url: checkoutUrl });
      setCheckoutKey(null);
    } catch (error) {
      setCheckoutError({
        key,
        message: error instanceof Error ? error.message : 'Unable to start Checkout.',
      });
      setCheckoutKey(null);
    }
  };

  const loadCompletions = async () => {
    try {
      const result = await customFetch<{ completions: OwnCompletion[] }>('/api/completions/mine');
      setCompletions(indexCompletions(result.completions));
    } catch {
      // The confirmation prompt is additive; the order list keeps working without it.
    }
  };

  useEffect(() => {
    if (!isSignedIn) return;
    void loadCompletions();
    const timer = window.setInterval(() => void loadCompletions(), 30_000);
    return () => window.clearInterval(timer);
  }, [isSignedIn]);

  const submitCompletion = async (kind: 'order' | 'ride', id: string, action: 'confirm-completion' | 'report-problem', reason?: string) => {
    const key = completionKey(kind, id);
    setCompletionBusy(true);
    setCompletionMessage(null);
    try {
      await customFetch(`/api/${kind === 'order' ? 'orders' : 'rides'}/${encodeURIComponent(id)}/${action}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(reason === undefined ? {} : { reason }),
      });
      setReporting(null);
      setCompletionMessage({ key, text: action === 'confirm-completion' ? 'Thanks for confirming.' : 'Your report was sent to NABYA.' });
      await loadCompletions();
    } catch (error) {
      setCompletionMessage({ key, text: error instanceof Error ? error.message : 'That did not go through. Please try again.' });
    } finally {
      setCompletionBusy(false);
    }
  };

  const renderCompletion = (kind: 'order' | 'ride', id: string) => {
    const key = completionKey(kind, id);
    const completion = completions.get(key);
    const note = completionMessage?.key === key ? completionMessage.text : null;
    if (!completion) return note ? <p role="status" className="mb-3 text-sm font-medium">{note}</p> : null;
    const banner = completionBanner(completion);
    return (
      <div className="mb-3 rounded-xl border border-border bg-muted/40 p-4">
        <div className="text-sm font-bold">{banner.title}</div>
        <p className="mt-1 text-sm text-muted-foreground">{banner.detail}</p>
        {(banner.canConfirm || banner.canReport) && (
          <div className="mt-3 flex flex-wrap gap-2">
            {banner.canConfirm && (
              <button
                type="button"
                className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground disabled:opacity-50"
                disabled={completionBusy}
                onClick={() => void submitCompletion(kind, id, 'confirm-completion')}
              >
                Confirm it went well
              </button>
            )}
            {banner.canReport && reporting?.key !== key && (
              <button
                type="button"
                className="rounded-lg border border-border px-4 py-2 text-sm font-bold disabled:opacity-50"
                disabled={completionBusy}
                onClick={() => setReporting({ key, reason: '' })}
              >
                Report a problem
              </button>
            )}
          </div>
        )}
        {reporting?.key === key && (
          <div className="mt-3">
            <label className="text-sm font-bold" htmlFor={`report-${key}`}>What went wrong?</label>
            <textarea
              id={`report-${key}`}
              className="mt-1 w-full rounded-lg border border-border bg-background px-3 py-2 text-sm"
              rows={3}
              maxLength={500}
              value={reporting.reason}
              onChange={(event) => setReporting({ key, reason: event.target.value })}
            />
            <div className="mt-2 flex gap-2">
              <button
                type="button"
                className="rounded-lg bg-destructive px-4 py-2 text-sm font-bold text-destructive-foreground disabled:opacity-50"
                disabled={completionBusy || !reporting.reason.trim()}
                onClick={() => void submitCompletion(kind, id, 'report-problem', reporting.reason.trim())}
              >
                Send report
              </button>
              <button type="button" className="rounded-lg border border-border px-4 py-2 text-sm font-bold" onClick={() => setReporting(null)}>Cancel</button>
            </div>
          </div>
        )}
        {note && <p role="status" className="mt-2 text-sm font-medium">{note}</p>}
      </div>
    );
  };

  const renderCancelDraft = (kind: 'order' | 'ride', id: string) => {
    const key = `${kind}:${id}`;
    return <div className="mb-3">
      <button type="button" disabled={cancellingDraft !== null || checkoutKey !== null} className="rounded-lg border border-border px-4 py-2 text-sm font-bold disabled:opacity-50"
        onClick={async () => {
          setCancellingDraft(key);
          setDraftMessage(null);
          try {
            await customFetch(`/api/${kind}s/${encodeURIComponent(id)}/status`, {
              method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({status:'cancelled'}), responseType:'json',
            });
            setDraftMessage({key, text:'Draft cancelled.'});
          } catch (cause) {
            setDraftMessage({key, text:cause instanceof Error ? cause.message : 'Cancellation could not be confirmed. Refresh and request admin review.'});
          } finally {
            await Promise.all([
              queryClient.invalidateQueries({queryKey:customerOrdersQueryKey}),
              queryClient.invalidateQueries({queryKey:customerRidesQueryKey}),
            ]);
            setCancellingDraft(null);
          }
        }}>{cancellingDraft === key ? 'Checking payment…' : 'Cancel draft'}</button>
    </div>;
  };

  const renderRequestCancellation = (id: string) => (
    <div className="mb-3">
      <button
        type="button"
        className="rounded-lg border border-border px-4 py-2 text-sm font-bold hover:bg-muted"
        onClick={() => setCancelRequest({ id, nonce: Date.now() })}
      >
        Request cancellation
      </button>
      <p className="mt-1 text-xs text-muted-foreground">
        Sent to NABYA for review. Any refund is decided by an admin; nothing is cancelled automatically.
      </p>
    </div>
  );

  const renderContinueCheckout = (kind: 'order' | 'ride', id: string) => {
    const key = `${kind}:${id}`;
    return (
      <div className="mb-3">
        <button
          type="button"
          className="rounded-lg bg-primary px-4 py-2 text-sm font-bold text-primary-foreground hover:bg-primary/90 disabled:pointer-events-none disabled:opacity-50"
          onClick={() => void continueCheckout(kind, id)}
          disabled={checkoutKey !== null}
        >
          {checkoutKey === key ? 'Opening Secure Checkout…' : 'Continue to Secure Checkout'}
        </button>
        {checkoutError?.key === key && (
          <p role="alert" className="mt-2 text-sm font-medium text-destructive">
            Checkout couldn’t be started. {checkoutError.message}
          </p>
        )}
        {checkoutFallback?.key === key && (
          <p role="status" className="mt-2 text-sm">
            Secure Checkout is ready. If a new tab didn’t open,{' '}
            <a
              href={checkoutFallback.url}
              target="_blank"
              rel="noopener noreferrer"
              className="font-bold text-primary underline"
            >
              open it here
            </a>.
          </p>
        )}
      </div>
    );
  };

  if (!isLoaded) return <div className="p-8 text-center animate-pulse">Loading orders...</div>;
  if (!isSignedIn) return (
    <div className="product-surface container mx-auto max-w-xl px-4 py-16 pb-24 text-center">
      <Package className="mx-auto mb-5 h-12 w-12 text-primary" />
      <h1 className="font-display text-3xl font-black">Sign in to view your orders</h1>
      <p className="mt-3 text-muted-foreground">Your order history is only available to the account that placed it.</p>
      <Link href="/sign-in" className="mt-7 inline-block rounded-xl bg-primary px-6 py-3 font-bold text-primary-foreground">Sign in</Link>
    </div>
  );

  return (
    <div className="product-surface container mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-8">
      {draftMessage && <p role="status" className="mb-4 text-sm font-medium">{draftMessage.text}</p>}
      <h1 className="text-4xl font-display font-black tracking-tight mb-2">
        My Orders
      </h1>
      <p className="text-muted-foreground font-medium mb-8">
        Track current orders and revisit previous orders from your account.
      </p>
      <label className="mb-5 block max-w-xl text-sm font-medium" htmlFor="booking-search">Find a booking
        <input id="booking-search" type="search" value={bookingSearch} onChange={event => setBookingSearch(event.target.value)} placeholder="Provider, item, address or booking reference" className="mt-2 w-full rounded-lg border border-border bg-card px-4 py-3" />
      </label>
      {/* Custom Tabs */}
      <div className="flex gap-2 p-1 bg-muted rounded-xl mb-8 w-fit overflow-x-auto max-w-full no-scrollbar">
        <button
          aria-pressed={tab === 'orders'}
          onClick={() => setTab('orders')}
          className={`px-6 py-2.5 rounded-lg text-sm font-bold transition-all whitespace-nowrap ${tab === 'orders' ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
        >
          Orders & Services
        </button>
        <button
          aria-pressed={tab === 'rides'}
          onClick={() => setTab('rides')}
          className={`px-6 py-2.5 rounded-lg text-sm font-bold transition-all whitespace-nowrap ${tab === 'rides' ? 'bg-card shadow-sm text-foreground' : 'text-muted-foreground hover:text-foreground'}`}
        >
          Rides
        </button>
      </div>

      {tab === 'orders' && (
        <div className="flex flex-col gap-4">
          {loadingOrders ? (
            <div className="text-center py-12 text-muted-foreground font-medium animate-pulse">Loading orders...</div>
          ) : ordersError ? (
            <WorkspaceFailure title="We couldn’t load your orders." error={orderError} retry={() => void refetchOrders()} label="Retry orders" busy={fetchingOrders} />
          ) : (orders?.length === 0 || (bookingSearch.trim() && currentOrders.length + previousOrders.length === 0)) ? (
            <div className="text-center py-20 bg-card rounded-3xl border border-border border-dashed flex flex-col items-center justify-center">
              <Package className="w-12 h-12 text-muted-foreground mb-4" />
              <h3 className="text-xl font-bold font-display">{bookingSearch.trim() ? 'No matching orders' : 'No orders yet'}</h3>
              <p className="text-muted-foreground font-medium mt-2">
                When you place an order, it will appear here.
              </p>
            </div>
          ) : (
            orderSections.map((section) => (
              <section key={section.title || 'activity'} className="flex flex-col gap-4">
                {section.title && (
                  <div className="flex items-center justify-between">
                    <h2 className="text-2xl font-display font-black">{section.title}</h2>
                    <span className="text-sm font-bold text-muted-foreground">{section.items.length}</span>
                  </div>
                )}
                {section.items.length === 0 ? (
                  <div className="bg-muted/40 border border-dashed border-border rounded-2xl p-6 text-center text-muted-foreground font-medium">
                    {section.emptyMessage}
                  </div>
                ) : section.items.map((order) => (
              <div key={order.id} data-testid={`customer-order-${order.id}`} className="bg-card border border-border rounded-2xl p-6 shadow-sm flex flex-col md:flex-row gap-6 hover:shadow-md transition-shadow">
                <div className="flex-1">
                  <div className="flex items-center gap-3 mb-4 flex-wrap">
                    <div className="px-3 py-1 bg-muted rounded-full text-xs font-bold uppercase tracking-wider text-muted-foreground">
                      {order.kind}
                    </div>
                    <span className="text-sm font-medium text-muted-foreground">
                      {format(new Date(order.createdAt), 'MMM d, h:mm a')}
                    </span>

                    <span className={`ml-auto px-3 py-1 rounded-full text-xs font-bold capitalize ${
                      ['delivered', 'completed'].includes(order.status) ? 'bg-secondary/20 text-secondary-foreground' :
                      order.status === 'cancelled' ? 'bg-destructive/10 text-destructive' :
                      'bg-primary/10 text-primary'
                    }`}>
                      {order.status === 'awaiting_payment' ? 'Payment required' : order.status.replace('_', ' ')}
                    </span>
                  </div>

                  <h3 className="text-2xl font-bold font-display mb-2">{order.providerName}</h3>
                  {order.status === 'awaiting_payment' && (
                    <div className="text-sm font-medium text-muted-foreground mb-2">
                      Payment required — this draft is not actionable until Checkout is completed.
                    </div>
                  )}
                  {renderCompletion('order', order.id)}
                  {canContinueCheckout(order) && renderContinueCheckout('order', order.id)}
                  {order.status === 'awaiting_payment' && renderCancelDraft('order', order.id)}
                  {order.status === 'rejected' && ['paid', 'partially_refunded', 'disputed'].includes(order.paymentStatus ?? '') && <p className="mb-3 text-sm font-medium text-amber-700">The provider rejected this order. Admin payment review is required; no refund has been confirmed.</p>}
                  {canRequestCancellation(order) && renderRequestCancellation(order.id)}
                  {order.kind === 'trades' && order.tradeCategory && (
                    <div className="text-sm font-bold text-amber-700 mb-1">{order.tradeCategory}</div>
                  )}
                  <div className="text-sm text-muted-foreground font-medium mb-2">
                    {order.items.map(i => `${i.quantity}x ${i.name}`).join(', ')}
                  </div>

                  {(order.kind === 'parcel' || order.kind === 'trades') && (
                    <div className="text-sm text-muted-foreground font-medium mb-4 bg-muted/50 p-3 rounded-lg border border-border/50">
                      {order.description && <div className="mb-1"><span className="font-bold">Notes:</span> {order.description}</div>}
                      {order.pickupAddress && <div><span className="font-bold">Pickup:</span> {order.pickupAddress}</div>}
                    </div>
                  )}

                  <div className="font-bold text-lg">${order.total.toFixed(2)}</div>
                    {receiptPaymentStatuses.has(order.paymentStatus ?? '') ? (
                      <button
                        type="button"
                        className="mt-4 w-fit rounded-lg border border-border px-3 py-2 text-sm font-bold text-primary hover:bg-muted"
                        data-testid={`button-view-receipt-${order.id}`}
                        onClick={() => void loadReceipt('order', order.id)}
                        disabled={loadingReceipt === `order:${order.id}`}
                      >
                        {loadingReceipt === `order:${order.id}` ? 'Loading receipt…' : 'View receipt'}
                      </button>
                    ) : (
                      <div className="mt-4 text-sm font-medium text-muted-foreground">Receipt available after payment.</div>
                    )}
                </div>

                  {order.status !== 'awaiting_payment' &&
                   !['delivered', 'completed', 'cancelled', 'rejected'].includes(order.status) && (
                  <div className="w-full md:w-64 bg-muted rounded-xl p-4 flex flex-col justify-center">
                    <div className="flex items-center gap-3 mb-3">
                      <Clock className="w-5 h-5 text-primary" />
                      <span className="font-bold">In progress</span>
                    </div>
                    {order.driver ? (
                      <div className="flex items-center gap-3 bg-card p-3 rounded-lg border border-border">
                        <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold">
                          {order.driver.firstName[0]}
                        </div>
                        <div>
                          <div className="font-bold text-sm">{order.driver.firstName}</div>
                          <div className="text-xs text-muted-foreground font-medium">{order.driver.vehicle}</div>
                        </div>
                      </div>
                    ) : (
                      <div className="text-sm text-muted-foreground font-medium">
                         {waitingForOrder(order.kind, order.status)}
                      </div>
                     )}
                     {order.driver &&
                      order.status !== 'awaiting_payment' &&
                      !['delivered', 'completed', 'cancelled', 'rejected'].includes(order.status) && (
                        <TrackingCard resourceType="order" resourceId={order.id} />
                      )}
                   </div>
                 )}
              </div>
                ))}
              </section>
            ))
          )}
        </div>
      )}

      {tab === 'rides' && (
        <div className="flex flex-col gap-4">
          {loadingRides ? (
            <div className="text-center py-12 text-muted-foreground font-medium animate-pulse">Loading rides...</div>
          ) : ridesError ? (
            <WorkspaceFailure title="We couldn’t load your rides." error={rideError} retry={() => void refetchRides()} label="Retry rides" busy={fetchingRides} />
          ) : visibleRides.length === 0 ? (
            <div className="text-center py-20 bg-card rounded-3xl border border-border border-dashed flex flex-col items-center justify-center">
              <Bike className="w-12 h-12 text-muted-foreground mb-4" />
              <h3 className="text-xl font-bold font-display">{bookingSearch.trim() ? 'No matching rides' : 'No rides yet'}</h3>
              <p className="text-muted-foreground font-medium mt-2">When you request a ride, it will appear here.</p>
            </div>
          ) : (
            rides?.map((ride) => (
              <div key={ride.id} data-testid={`customer-ride-${ride.id}`} className="bg-card border border-border rounded-2xl p-6 shadow-sm flex flex-col md:flex-row gap-6 hover:shadow-md transition-shadow">
                <div className="flex-1 flex flex-col">
                  <div className="flex items-center justify-between mb-6">
                    <span className="text-sm font-medium text-muted-foreground">Ride #{ride.id.slice(0,8)}</span>
                    <span className={`px-3 py-1 rounded-full text-xs font-bold capitalize ${
                      ride.status === 'completed' ? 'bg-secondary/20 text-secondary-foreground' :
                      ride.status === 'cancelled' ? 'bg-destructive/10 text-destructive' :
                      'bg-primary/10 text-primary'
                    }`}>
                      {ride.status.replace('_', ' ')}
                    </span>
                  </div>

                  {renderCompletion('ride', ride.id)}
                  {canContinueCheckout(ride) && renderContinueCheckout('ride', ride.id)}
                  {ride.status === 'awaiting_payment' && renderCancelDraft('ride', ride.id)}
                  {canRequestCancellation(ride) && renderRequestCancellation(ride.id)}
                  <div className="relative flex flex-col gap-4 flex-1">
                    <div className="absolute left-2.5 top-3 bottom-3 w-0.5 bg-border z-0" />

                    <div className="relative z-10 flex items-center gap-4">
                      <div className="w-5 h-5 rounded-full bg-foreground border-4 border-card flex-shrink-0" />
                      <span className="font-bold">{ride.pickup}</span>
                    </div>

                    <div className="relative z-10 flex items-center gap-4">
                      <div className="w-5 h-5 bg-primary border-4 border-card flex-shrink-0" />
                      <span className="font-bold">{ride.destination}</span>
                    </div>
                  </div>
                </div>

                <div className="w-full md:w-56 flex flex-col items-end justify-between border-t md:border-t-0 md:border-l border-border pt-4 md:pt-0 md:pl-6">
                  <div className="text-right mb-4">
                    <div className="font-bold text-2xl">${ride.fare.toFixed(2)}</div>
                    <div className="text-sm text-muted-foreground font-medium">{ride.distance}km • {ride.duration}</div>
                   {receiptPaymentStatuses.has(ride.paymentStatus ?? '') ? (
                     <button
                       type="button"
                       className="mt-4 rounded-lg border border-border px-3 py-2 text-sm font-bold text-primary hover:bg-muted"
                        data-testid={`button-view-receipt-${ride.id}`}
                       onClick={() => void loadReceipt('ride', ride.id)}
                       disabled={loadingReceipt === `ride:${ride.id}`}
                     >
                       {loadingReceipt === `ride:${ride.id}` ? 'Loading receipt…' : 'View receipt'}
                     </button>
                   ) : (
                     <div className="mt-4 text-sm font-medium text-muted-foreground">Receipt available after payment.</div>
                   )}
                  </div>

                  {ride.driver && (
                    <div className="w-full flex items-center gap-3 bg-muted p-3 rounded-xl border border-border/50">
                      <div className="w-10 h-10 rounded-full bg-primary/20 flex items-center justify-center text-primary font-bold">
                        {ride.driver.firstName[0]}
                      </div>
                      <div className="flex-1 text-left">
                        <div className="font-bold text-sm">{ride.driver.firstName}</div>
                        <div className="text-xs text-muted-foreground font-medium flex items-center gap-1">
                          <CheckCircle2 className="w-3 h-3 text-secondary-foreground" /> {ride.driver.rating.toFixed(1)}
                        </div>
                      </div>
                    </div>
                  )}
                   {ride.driver && !['completed', 'cancelled'].includes(ride.status) && (
                     <TrackingCard resourceType="ride" resourceId={ride.id} />
                   )}

                </div>
              </div>
            ))
          )}
        </div>
      )}
      <details open={Boolean(cancelRequest)} className="mt-8 border-t border-border pt-3"><summary className="cursor-pointer font-semibold">Help, cancellations & reviews</summary><CustomerExperiencePanel
        preselect={cancelRequest}
        transactions={[
          ...(orders ?? []).map((order) => ({
            id: order.id,
            transactionType: 'order' as const,
            serviceType: order.kind,
            label: `${order.kind} · ${order.providerName} · ${order.id}`,
            status: order.status,
            paymentStatus: order.paymentStatus ?? 'not_started',
            reviewSubjectType: 'provider' as const,
          })),
          ...(rides ?? []).map((ride) => ({
            id: ride.id,
            transactionType: 'ride' as const,
            serviceType: 'rides',
            label: `Ride · ${ride.pickup} to ${ride.destination} · ${ride.id}`,
            status: ride.status,
            paymentStatus: ride.paymentStatus ?? 'not_started',
            reviewSubjectType: 'driver' as const,
          })),
        ]}
      /></details>
      <Dialog
        open={isSelectedReceiptForCurrentUser}
        onOpenChange={(open) => {
          if (!open) closeReceipt();
        }}
      >
        {isSelectedReceiptForCurrentUser && selectedReceipt && (
          <DialogContent
            className="w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto overscroll-contain text-left sm:max-w-xl"
            data-testid="dialog-customer-receipt"
          >
          <DialogHeader>
            <DialogTitle>Customer receipt</DialogTitle>
            <DialogDescription>
              Your receipt is available only to the account that placed this order or ride.
            </DialogDescription>
          </DialogHeader>
          {selectedReceipt?.value ? (
            <div data-testid={`receipt-details-${selectedReceipt.id}`}>
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-black uppercase tracking-wider text-primary">{selectedReceipt.value.documentType}</p>
                  <h2 className="mt-1 text-2xl font-display font-black">{selectedReceipt.value.intermediary.name} — {selectedReceipt.value.intermediary.role}</h2>
                  <p className="text-sm text-muted-foreground">{selectedReceipt.value.intermediary.abn} · {selectedReceipt.value.intermediary.email}</p>
                </div>
              </div>
              <div className="mt-6 grid gap-4 text-sm md:grid-cols-2">
                <div>
                  <p className="font-bold">Service supplied by</p>
                  <p>{selectedReceipt.value.suppliedBy.name}</p>
                  {selectedReceipt.value.suppliedBy.abn && <p className="text-muted-foreground">ABN {selectedReceipt.value.suppliedBy.abn}</p>}
                  {selectedReceipt.value.deliveryDriver && <p className="mt-1 text-muted-foreground">Delivery driver: {selectedReceipt.value.deliveryDriver.name}</p>}
                </div>
                <div>
                  <p className="font-bold">Transaction</p>
                  <p>Reference: {selectedReceipt.value.transaction.reference}</p>
                  <p>Date: {format(new Date(selectedReceipt.value.transaction.date), 'MMM d, yyyy h:mm a')}</p>
                  <p>{selectedReceipt.value.transaction.description}</p>
                </div>
              </div>
              <div className="mt-6 border-t border-border pt-4 text-sm">
                {selectedReceipt.value.pricing.subtotal !== undefined && <div className="flex justify-between"><span>Subtotal</span><span>${selectedReceipt.value.pricing.subtotal.toFixed(2)}</span></div>}
                {selectedReceipt.value.pricing.deliveryFee !== undefined && <div className="flex justify-between"><span>Delivery fee</span><span>${selectedReceipt.value.pricing.deliveryFee.toFixed(2)}</span></div>}
                {selectedReceipt.value.pricing.fare !== undefined && <div className="flex justify-between"><span>Ride fare</span><span>${selectedReceipt.value.pricing.fare.toFixed(2)}</span></div>}
                <div className="flex justify-between"><span>Service total</span><span>${selectedReceipt.value.pricing.serviceTotal.toFixed(2)}</span></div>
                <div className="flex justify-between"><span>NABYA customer fee</span><span>${selectedReceipt.value.pricing.customerFee.toFixed(2)}</span></div>
                <div className="mt-2 flex justify-between text-base font-black"><span>Original total paid ({selectedReceipt.value.pricing.currency})</span><span>${(selectedReceipt.value.pricing.originalTotalPaid ?? selectedReceipt.value.pricing.total).toFixed(2)}</span></div>
                {selectedReceipt.value.pricing.refundedAmount !== undefined && <div className="flex justify-between"><span>Refunded</span><span>-${selectedReceipt.value.pricing.refundedAmount.toFixed(2)}</span></div>}
                {selectedReceipt.value.pricing.netPaid !== undefined && <div className="flex justify-between font-bold"><span>Net paid</span><span>${selectedReceipt.value.pricing.netPaid.toFixed(2)}</span></div>}
                {selectedReceipt.value.payment.disputedAmount !== undefined && <div className="flex justify-between text-amber-700"><span>Disputed ({selectedReceipt.value.payment.disputeStatus})</span><span>${selectedReceipt.value.payment.disputedAmount.toFixed(2)}</span></div>}
                <div className="mt-2 text-muted-foreground">Payment status: <span className="font-bold capitalize">{selectedReceipt.value.payment.status.replaceAll('_', ' ')}</span></div>
              </div>
            </div>
          ) : receiptError ? (
            <div role="alert" className="rounded-xl border border-destructive/30 bg-destructive/10 p-4 text-sm font-medium text-destructive">
              We couldn’t load that receipt. {receiptError}
              {selectedReceipt && (
                <button
                  type="button"
                  className="ml-2 font-bold underline"
                  data-testid="button-retry-customer-receipt"
                  onClick={() => void loadReceipt(selectedReceipt.kind, selectedReceipt.id)}
                >
                  Try again
                </button>
              )}
            </div>
          ) : (
            <p role="status" className="py-8 text-center text-sm font-medium text-muted-foreground">
              Loading receipt…
            </p>
          )}
          <DialogFooter>
            <DialogClose asChild>
              <button
                type="button"
                className="rounded-lg border border-border px-4 py-2 text-sm font-bold hover:bg-muted"
                data-testid="button-close-customer-receipt"
              >
                Close receipt
              </button>
            </DialogClose>
          </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}