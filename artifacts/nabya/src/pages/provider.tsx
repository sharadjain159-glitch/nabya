import { WorkspaceFailure, WorkspaceLinks, useWorkspaceSection } from '@/components/workspace-feedback';
import { updateFirstOffering, isActiveProviderOrder } from '@/lib/workflow-ui';
import React, { useEffect, useRef, useState } from 'react';
import { trackConversionIntent } from '@/lib/conversions';
import { trackPixelEvent } from '@/lib/meta-pixel';
import { getGetProviderAccountQueryKey, getGetProviderProfileQueryKey, getListOrdersQueryKey, useCreateProviderProfile, useDecideRequest, useGetProviderAccount, useGetProviderProfile, useListOrders, useUpdateOrderStatus, useUpdateProviderProfile, type ProviderOnboardingInput, type ProviderProfileDetail } from '@workspace/api-client-react';
import { Store } from 'lucide-react';
import { format } from 'date-fns';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { getUserScopedQueryKey } from '@/lib/queryClient';
import { useUser } from '@clerk/react';
import { Link } from 'wouter';
import { ContextualDisclosure } from '@/pages/legal';
import { OperationsQualityPanel } from '@/components/phase5-trust';
import { Phase6CredentialCenter } from '@/components/phase6-credential-center';
import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';

type ProviderFormState = {
  name: string;
  kind: ProviderOnboardingInput['kind'];
  serviceArea: string;
  contactEmail: string;
  contactPhone: string;
  isOpen: boolean;
  services: string;
  offeringName: string;
  offeringDescription: string;
  offeringCategory: string;
  offeringPrice: string;
  pharmacyComplianceAcknowledged: boolean;
  professionalCategory: NonNullable<ProviderOnboardingInput['professionalCategory']> | '';
};

const emptyProviderForm: ProviderFormState = {
  name: '',
  kind: 'food',
  serviceArea: '',
  contactEmail: '',
  contactPhone: '',
  isOpen: true,
  services: '',
  offeringName: '',
  offeringDescription: '',
  offeringCategory: '',
  offeringPrice: '',
  pharmacyComplianceAcknowledged: false,
  professionalCategory: '',
};

const onboardingCategories: Array<{ value: ProviderOnboardingInput['kind']; label: string }> = [
  { value: 'food', label: 'Food' },
  { value: 'pharmacy', label: 'Pharmacy' },
  { value: 'grocery', label: 'Grocery' },
  { value: 'parcel', label: 'Parcel' },
  { value: 'laundry', label: 'Laundry' },
  { value: 'trades', label: 'Trades' },
  { value: 'shopping', label: 'Shopping' },
];

const professionalCategories: NonNullable<ProviderOnboardingInput['professionalCategory']>[] = [
  'Plumber',
  'Electrician',
  'Cleaner',
  'Handyman',
  'Gardener',
  'Painter',
];

function getProviderStatusMessage(status: ProviderProfileDetail['status']) {
  switch (status) {
    case 'active':
      return 'Approved and active — your provider profile can accept marketplace orders.';
    case 'pending_compliance':
      return 'Pending legitimate pharmacy/provider compliance review.';
    case 'pending_review':
      return 'Pending NABYA review before marketplace orders can be accepted.';
    case 'rejected':
      return 'Rejected — this provider profile remains hidden from customers.';
    case 'suspended':
      return 'Suspended — this provider profile is not currently eligible for marketplace orders.';
    default:
      return 'Provider status unavailable. Please refresh and try again.';
  }
}

export default function ProviderPage() {
  const { user, isLoaded: isUserLoaded, isSignedIn } = useUser();
  const [workspaceSection, selectWorkspaceSection] = useWorkspaceSection(['provider-jobs', 'provider-history', 'provider-profile', 'provider-compliance'], 'provider-jobs');
  const providerAccountQueryKey = getUserScopedQueryKey(
    getGetProviderAccountQueryKey(),
    user?.id,
    'provider',
  );
  const { data: providerAccount, isLoading: loadingAccount, isError: accountError, error: providerAccountError, refetch: refetchAccount, isFetching: fetchingAccount } = useGetProviderAccount({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: providerAccountQueryKey,
      refetchOnMount: 'always',
    },
  });
  const providerProfileQueryKey = getUserScopedQueryKey(
    getGetProviderProfileQueryKey(),
    user?.id,
    'provider',
  );
  const { data: providerProfile, isLoading: loadingProfile, isError: profileError, error: profileLoadError, refetch: refetchProfile, isFetching: fetchingProfile } = useGetProviderProfile({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: providerProfileQueryKey,
      refetchOnMount: 'always',
    },
  });
  const provider = providerAccount?.provider;
  const providerOrderParams = {
    scope: 'provider' as const,
    kind: provider?.kind,
  };
  const providerOrdersQueryKey = getUserScopedQueryKey(
    getListOrdersQueryKey(providerOrderParams),
    user?.id,
    'provider',
  );
  const canManageProviderRequests =
    Boolean(provider) && !profileError &&
    (!providerProfile || providerProfile.status === 'active');

  const { data: orders, isLoading, isError: ordersError, error: providerOrdersError, refetch: refetchOrders, isFetching: fetchingOrders } = useListOrders(providerOrderParams, {
    query: {
      enabled: canManageProviderRequests,
      queryKey: providerOrdersQueryKey,
      refetchInterval: 15_000,
      refetchOnWindowFocus: true,
    },
  });
  type ProviderOrder = NonNullable<typeof orders>[number];
  type SelectedCompletedOrder = {
    order: ProviderOrder;
    ownerUserId: string;
    ownerProviderId: string;
    ownerGeneration: number;
  };
  const completedOrderOwnerGeneration = useRef(0);
  const [selectedCompletedOrder, setSelectedCompletedOrder] =
    useState<SelectedCompletedOrder | null>(null);
  const isSelectedCompletedOrderForCurrentOwner = Boolean(
    isSignedIn &&
    user?.id &&
    provider?.id &&
    selectedCompletedOrder?.ownerUserId === user.id &&
    selectedCompletedOrder.ownerProviderId === provider.id &&
    selectedCompletedOrder.ownerGeneration === completedOrderOwnerGeneration.current
  );
  const inspectableCompletedOrder = isSelectedCompletedOrderForCurrentOwner
    ? selectedCompletedOrder?.order ?? null
    : null;

  useEffect(() => {
    completedOrderOwnerGeneration.current += 1;
    setSelectedCompletedOrder(null);
  }, [isSignedIn, user?.id, provider?.id]);

  const decideRequest = useDecideRequest();
  const updateStatus = useUpdateOrderStatus();
  const createProviderProfile = useCreateProviderProfile();
  const updateProviderProfile = useUpdateProviderProfile();
  const { toast } = useToast();
  const queryClient = useQueryClient();
  const [profileForm, setProfileForm] = useState<ProviderFormState>(emptyProviderForm);

  useEffect(() => {
    if (!providerProfile) {
      setProfileForm(emptyProviderForm);
      return;
    }
    setProfileForm({
      name: providerProfile.name,
      kind: providerProfile.kind,
      serviceArea: providerProfile.serviceArea,
      contactEmail: providerProfile.contactEmail,
      contactPhone: providerProfile.contactPhone,
      isOpen: providerProfile.isOpen,
      services: providerProfile.services.join(', '),
      offeringName: providerProfile.offerings[0]?.name ?? '',
      offeringDescription: providerProfile.offerings[0]?.description ?? '',
      offeringCategory: providerProfile.offerings[0]?.category ?? '',
      offeringPrice: String(providerProfile.offerings[0]?.price ?? ''),
      pharmacyComplianceAcknowledged: providerProfile.pharmacyComplianceAcknowledged ?? false,
      professionalCategory: providerProfile.professionalCategory ?? '',
    });
  }, [user?.id, providerProfile?.providerId, providerProfile?.updatedAt]);


  const registrationAttempt = useRef<{ userId: string; id: string } | null>(null);
  const updateProfileField = <K extends keyof ProviderFormState>(
    field: K,
    value: ProviderFormState[K],
  ) => {
    if (!providerProfile && user?.id && registrationAttempt.current?.userId !== user.id) {
      try {
        registrationAttempt.current = { userId: user.id, id: crypto.randomUUID() };
        const service = field === 'kind' ? value as ProviderOnboardingInput['kind'] : profileForm.kind;
        void trackConversionIntent('ProviderRegistrationStarted', service, registrationAttempt.current.id);
      } catch { /* Optional intent never blocks form editing. */ }
    }
    setProfileForm((current) => ({ ...current, [field]: value }));
  };

  const handleProfileSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const services = profileForm.services
      .split(',')
      .map((service) => service.trim())
      .filter(Boolean);
    const payload: ProviderOnboardingInput = {
      name: profileForm.name.trim(),
      kind: profileForm.kind,
      serviceArea: profileForm.serviceArea.trim(),
      contactEmail: profileForm.contactEmail.trim(),
      contactPhone: profileForm.contactPhone.trim(),
      isOpen: profileForm.isOpen,
      services,
      offerings: updateFirstOffering(providerProfile?.offerings ?? [], {
        name: profileForm.offeringName.trim(),
        description: profileForm.offeringDescription.trim() || undefined,
        category: profileForm.offeringCategory.trim() || undefined,
        price: Number(profileForm.offeringPrice),
      }),
      ...(profileForm.kind === 'pharmacy'
        ? { pharmacyComplianceAcknowledged: profileForm.pharmacyComplianceAcknowledged }
        : {}),
      ...(profileForm.kind === 'trades' && profileForm.professionalCategory
        ? { professionalCategory: profileForm.professionalCategory }
        : {}),
    };
    const mutation = providerProfile ? updateProviderProfile : createProviderProfile;
    mutation.mutate({ data: payload }, {
      onSuccess: async () => {
        if (!providerProfile) trackPixelEvent('Lead', { content_category: payload.kind });
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: providerProfileQueryKey }),
          queryClient.invalidateQueries({ queryKey: providerAccountQueryKey }),
        ]);
        toast({
          title: providerProfile ? 'Provider profile updated' : 'Provider profile submitted',
          description: 'Your profile is pending NABYA review before it can accept marketplace orders.',
        });
      },
      onError: (err) => toast({
        title: providerProfile ? 'Unable to update provider profile' : 'Unable to create provider profile',
        description: String(err),
        variant: 'destructive',
      }),
    });
  };

  const renderProfileForm = (editing: boolean) => (
    <form onSubmit={handleProfileSubmit} className="bg-card border border-border rounded-3xl p-6 shadow-sm">
      <div className="flex items-start justify-between gap-4 mb-5">
        <div>
          <h2 className="text-xl font-display font-bold">{editing ? 'Manage your provider profile' : 'Create your provider profile'}</h2>
          <p className="text-sm text-muted-foreground mt-1">
            {editing ? 'Keep your business details and offering current.' : 'Start with the essential details for your independent business.'}
          </p>
        </div>
        <Store className="w-6 h-6 text-primary flex-shrink-0" />
      </div>

      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-bold sm:col-span-2">
          Business or provider name
          <input required minLength={2} maxLength={120} value={profileForm.name} onChange={(event) => updateProfileField('name', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Category
          <select value={profileForm.kind} disabled={editing} onChange={(event) => updateProfileField('kind', event.target.value as ProviderOnboardingInput['kind'])} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium disabled:opacity-60">
            {onboardingCategories.map((category) => <option key={category.value} value={category.value}>{category.label}</option>)}
          </select>
        </label>
        <label className="text-sm font-bold">
          Service area or location
          <input required minLength={2} maxLength={160} value={profileForm.serviceArea} onChange={(event) => updateProfileField('serviceArea', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Contact email
          <input required type="email" maxLength={254} value={profileForm.contactEmail} onChange={(event) => updateProfileField('contactEmail', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Contact phone
          <input required minLength={6} maxLength={40} value={profileForm.contactPhone} onChange={(event) => updateProfileField('contactPhone', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="flex items-center gap-3 text-sm font-bold sm:col-span-2">
          <input type="checkbox" checked={profileForm.isOpen} onChange={(event) => updateProfileField('isOpen', event.target.checked)} className="h-4 w-4 accent-primary" />
          Currently accepting customers
        </label>
        <label className="text-sm font-bold sm:col-span-2">
          Services offered <span className="font-medium text-muted-foreground">(comma-separated)</span>
          <input required value={profileForm.services} onChange={(event) => updateProfileField('services', event.target.value)} placeholder="e.g. Local delivery, custom orders" className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          First offering or catalog item
          <input required minLength={2} maxLength={100} value={profileForm.offeringName} onChange={(event) => updateProfileField('offeringName', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Price (AUD)
          <input required type="number" min="0" max="100000" step="0.01" value={profileForm.offeringPrice} onChange={(event) => updateProfileField('offeringPrice', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Offering category
          <input maxLength={80} value={profileForm.offeringCategory} onChange={(event) => updateProfileField('offeringCategory', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Offering description
          <input maxLength={500} value={profileForm.offeringDescription} onChange={(event) => updateProfileField('offeringDescription', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium" />
        </label>
        {profileForm.kind === 'trades' && (
          <label className="text-sm font-bold sm:col-span-2">
            Professional category
            <select required value={profileForm.professionalCategory} onChange={(event) => updateProfileField('professionalCategory', event.target.value as ProviderFormState['professionalCategory'])} className="mt-2 w-full rounded-xl border border-border bg-card px-4 py-3 font-medium">
              <option value="">Select your professional category</option>
              {professionalCategories.map((category) => <option key={category} value={category}>{category}</option>)}
            </select>
          </label>
        )}
        {profileForm.kind === 'pharmacy' && (
          <label className="flex items-start gap-3 text-sm font-bold sm:col-span-2">
            <input required type="checkbox" checked={profileForm.pharmacyComplianceAcknowledged} onChange={(event) => updateProfileField('pharmacyComplianceAcknowledged', event.target.checked)} className="mt-1 h-4 w-4 accent-primary" />
            <span>
              I understand this pharmacy profile requires legitimate pharmacy/provider compliance review and does not bypass pharmacist or OTC restrictions.
            </span>
          </label>
        )}
      </div>
      {editing && providerProfile && (
        <p className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm font-medium text-amber-800 dark:text-amber-200">
          Saving changes returns this profile to admin review and temporarily hides it from customers. This form edits the first offering; all other offerings are preserved.
        </p>
      )}
      <div className="mt-5">
        <ContextualDisclosure kind="provider" />
      </div>
      <button type="submit" disabled={createProviderProfile.isPending || updateProviderProfile.isPending} className="mt-6 w-full rounded-xl bg-primary px-4 py-3 font-bold text-primary-foreground shadow-sm hover:bg-primary/90 disabled:opacity-50">
        {createProviderProfile.isPending || updateProviderProfile.isPending ? 'Saving…' : editing ? 'Save provider profile' : 'Submit provider profile'}
      </button>
    </form>
  );

  const providerOrders = orders || [];

  const activeOrders = providerOrders.filter(o =>
    isActiveProviderOrder(o.status)
  );
  const completedOrders = providerOrders.filter(o => ['delivered', 'completed'].includes(o.status));

  const openCompletedOrder = (order: ProviderOrder) => {
    if (!isSignedIn || !user?.id || !provider?.id) return;
    setSelectedCompletedOrder({
      order,
      ownerUserId: user.id,
      ownerProviderId: provider.id,
      ownerGeneration: completedOrderOwnerGeneration.current,
    });
  };

  const refreshOrders = () =>
    queryClient.invalidateQueries({ queryKey: providerOrdersQueryKey });

  const handleDecide = (id: string, decision: 'accept' | 'reject' | 'review') => {
    decideRequest.mutate({ id, data: { decision } }, {
      onSuccess: async () => {
        await refreshOrders();
        toast({ title: decision === 'accept' ? 'Request accepted' : `Request ${decision}ed` });
      },
      onError: (err) => toast({ title: 'Error', description: String(err), variant: 'destructive' })
    });
  };

  const handleUpdateStatus = (id: string, status: string) => {
    updateStatus.mutate({ id, data: { status } }, {
      onSuccess: async () => {
        await refreshOrders();
        toast({ title: `Status updated to ${status}` });
      },
      onError: (err) => toast({ title: 'Error', description: String(err), variant: 'destructive' })
    });
  };

  const OrderCard = ({ order }: { order: any }) => {
    const isTrades = order.kind === 'trades';
    const isPharmacy = order.kind === 'pharmacy';
    const isLaundry = order.kind === 'laundry';
    const isParcel = order.kind === 'parcel';
    const awaitingDecision = order.status === 'pending' || order.status === 'review';

    return (
      <div data-testid={`provider-order-${order.id}`} className="bg-card border border-border rounded-2xl p-6 shadow-sm">
        <div className="flex items-center justify-between mb-4 border-b border-border pb-4">
          <div>
            <span className="text-sm font-bold text-muted-foreground uppercase tracking-wider">
              {isTrades ? 'Service Request' : 'Order'} #{order.id.slice(0,6)}
            </span>
            <div className="text-sm font-medium text-muted-foreground mt-1">{format(new Date(order.createdAt), 'h:mm a')}</div>
          </div>
          <div className="text-right">
            <div className="font-bold text-xl">${order.total.toFixed(2)}</div>
            <div className="text-xs font-medium text-muted-foreground uppercase">{order.status.replace('_', ' ')}</div>
          </div>
        </div>

        <div className="flex flex-col gap-2 mb-4">
          {order.items.map((item: any) => (
            <div key={item.id} className="flex items-center justify-between font-medium">
              <span className="flex items-center gap-2">
                <span className="w-6 h-6 bg-muted rounded flex items-center justify-center text-xs font-bold">{item.quantity}x</span>
                {item.name}
              </span>
            </div>
          ))}
        </div>

        {order.description && (
          <div className="bg-muted/50 p-3 rounded-xl border border-border/50 text-sm font-medium mb-6">
            <span className="font-bold block mb-1">Notes/Description:</span>
            {order.description}
          </div>
        )}

        {order.address && (
          <div className="bg-muted/50 p-3 rounded-xl border border-border/50 text-sm font-medium mb-6">
            <span className="font-bold block mb-1">{isTrades ? 'Job Location:' : 'Delivery/Pickup:'}</span>
            {order.address}
          </div>
        )}

        {isParcel && order.status === 'pending' ? (
          <div className="w-full py-3 rounded-xl bg-muted text-muted-foreground font-bold text-center border border-border border-dashed">
            Direct courier dispatch
          </div>
        ) : awaitingDecision ? (
          <div className="flex gap-3">
            <button
              onClick={() => handleDecide(order.id, 'reject')}
              disabled={decideRequest.isPending}
              className="flex-1 py-3 rounded-xl border border-destructive/30 text-destructive font-bold hover:bg-destructive/5 transition-colors disabled:opacity-50"
            >
              Reject
            </button>
            {isPharmacy && order.status === 'pending' && (
              <button
                onClick={() => handleDecide(order.id, 'review')}
                disabled={decideRequest.isPending}
                className="flex-1 py-3 rounded-xl bg-secondary/20 text-secondary-foreground font-bold hover:bg-secondary/30 transition-colors disabled:opacity-50"
              >
                Begin pharmacist review
              </button>
            )}
            {(!isPharmacy || order.status === 'review') && (
              <button
                onClick={() => handleDecide(order.id, 'accept')}
                disabled={decideRequest.isPending}
                className="flex-1 py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
              >
                {isPharmacy ? 'Accept OTC request' : 'Accept'}
              </button>
            )}
          </div>
        ) : order.status === 'accepted' ? (
          <button
            onClick={() => handleUpdateStatus(order.id, isTrades ? 'in_transit' : isLaundry ? 'pickup_ready' : 'preparing')}
            disabled={updateStatus.isPending}
            className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            {isTrades ? 'Head to Location' : isLaundry ? 'Ready for Customer Pickup' : 'Start Preparing'}
          </button>
        ) : isLaundry && order.status === 'at_provider' ? (
          <button
            onClick={() => handleUpdateStatus(order.id, 'preparing')}
            disabled={updateStatus.isPending}
            className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            Start Laundry Service
          </button>
        ) : order.status === 'preparing' ? (
          <button
            onClick={() => handleUpdateStatus(order.id, 'ready')}
            disabled={updateStatus.isPending}
            className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            {isLaundry ? 'Ready for Return Delivery' : 'Mark as Ready'}
          </button>
        ) : order.status === 'ready' ? (
          <div className="w-full py-3 rounded-xl bg-muted text-muted-foreground font-bold text-center border border-border border-dashed">
            Waiting for driver...
          </div>
        ) : isTrades && order.status === 'in_transit' ? (
          <button
            onClick={() => handleUpdateStatus(order.id, 'completed')}
            disabled={updateStatus.isPending}
            className="w-full py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90 transition-colors disabled:opacity-50"
          >
            Mark Job Complete
          </button>
        ) : null}
      </div>
    );
  };

  if (!isUserLoaded || (isSignedIn && (loadingAccount || loadingProfile))) {
    return <div className="p-8 text-center animate-pulse">Loading provider account...</div>;
  }

  if (!isSignedIn) {
    return (
      <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
        <div className="bg-card border border-border rounded-3xl p-8 shadow-sm text-center">
          <div className="w-14 h-14 rounded-2xl bg-primary/10 text-primary flex items-center justify-center mx-auto mb-5">
            <Store className="w-7 h-7" />
          </div>
          <h1 className="text-3xl font-display font-black tracking-tight">Independent provider access</h1>
          <p className="text-muted-foreground font-medium mt-3">Create or sign in to your NABYA account before connecting your marketplace business profile.</p>
          <div className="flex flex-col sm:flex-row gap-3 justify-center mt-7">
            <Link href="/join#website-enquiry" className="px-6 py-3 rounded-xl bg-primary text-primary-foreground font-bold shadow-sm hover:bg-primary/90">Register as a provider</Link>
            <Link href="/sign-in?returnTo=provider" className="px-6 py-3 rounded-xl border border-border bg-card font-bold hover:bg-muted/50">Sign in to provider workspace</Link>
          </div>
        </div>
      </div>
    );
  }

  if (accountError) {
    return <WorkspaceFailure title="We couldn’t verify your provider access." error={providerAccountError} retry={() => void refetchAccount()} busy={fetchingAccount} />;
  }
  if (profileError) {
    return <WorkspaceFailure title="We couldn’t load your provider profile." error={profileLoadError} retry={() => void refetchProfile()} label="Retry provider profile" busy={fetchingProfile} />;
  }

  if (!provider && providerProfile) {
    return (
      <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
        <h1 className="text-3xl font-display font-black tracking-tight break-words">{providerProfile.name}</h1>
        <p className="text-muted-foreground font-medium mt-2" role="status">
          {providerProfile.status === 'active'
            ? 'Your profile is approved. Complete your account setup before accepting marketplace orders.'
            : getProviderStatusMessage(providerProfile.status)}
        </p>
        <div className="flex flex-wrap gap-3 mt-5 mb-8">
          <Link href="/application" className="px-5 py-3 rounded-xl border border-border bg-card font-bold hover:bg-muted/50">View application status</Link>
          <Link href="/account" className="px-5 py-3 rounded-xl bg-primary text-primary-foreground font-bold hover:bg-primary/90">Complete account setup</Link>
        </div>
        {renderProfileForm(true)}
      </div>
    );
  }

  if (!provider) {
    return <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
      <h1 className="text-4xl font-display font-black tracking-tight">Provider onboarding</h1>
      <p className="mt-2 mb-8 text-muted-foreground">Create your independent provider profile. New profiles require NABYA review before accepting bookings.</p>
      {renderProfileForm(false)}
    </div>;
  }

  return (
    <div className="product-surface container mx-auto max-w-6xl px-4 py-8 pb-24 md:pb-8">
      <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 mb-8">
        <div>
          <h1 className="text-4xl font-display font-black tracking-tight">Independent Provider</h1>
          <p className="text-muted-foreground font-medium mt-1">Manage your incoming requests and services.</p>
        </div>

        <div className="bg-card border border-border rounded-xl px-4 py-3 shadow-sm min-w-64">
          <div className="font-bold">{provider.name}</div>
          <div className="text-xs uppercase tracking-wider text-muted-foreground">{provider.kind}</div>
          </div>
      </div>

      <details className="mb-5 text-sm text-muted-foreground"><summary className="cursor-pointer">About independent providers</summary><div className="flex items-start gap-3 py-3">
        <Store className="w-5 h-5 flex-shrink-0" />
        You use NABYA as an independent marketplace participant and retain full control over your accepted requests. Your employment or contractor status depends on the actual arrangement and applicable law.
      </div></details>

      <WorkspaceLinks active={workspaceSection} onSelect={selectWorkspaceSection} sections={[{ id: 'provider-jobs', label: 'Requests' }, { id: 'provider-history', label: 'Completed work' }, { id: 'provider-profile', label: 'Profile & services' }, { id: 'provider-compliance', label: 'Compliance' }]} />
      {ordersError && <WorkspaceFailure title="We couldn’t load provider requests." error={providerOrdersError} retry={() => void refetchOrders()} label="Retry jobs" busy={fetchingOrders} />}
      {isLoading && <p role="status" className="py-5">Loading requests…</p>}

      <div id="provider-jobs" className={`scroll-mt-24 grid grid-cols-1 gap-8 ${ordersError || isLoading ? "hidden" : ""}`}>
        <div hidden={workspaceSection !== 'provider-jobs'}>
          <h2 className="text-2xl font-bold font-display mb-4">Active Requests</h2>
          {activeOrders.length === 0 ? (
            <div className="bg-card border border-border rounded-2xl p-8 text-center text-muted-foreground font-medium border-dashed">
              No active requests. New bookings will appear here when customers choose your services.
            </div>
          ) : (
            <div className="flex flex-col gap-6">
              {activeOrders.map(order => <OrderCard key={order.id} order={order} />)}
            </div>
          )}
        </div>

        <div hidden={workspaceSection !== 'provider-history'}>
          <h2 id="provider-history" className="scroll-mt-24 text-2xl font-bold font-display mb-4">Completed order history</h2>
          <div className="flex flex-col gap-4">
            {completedOrders.length === 0 ? (
               <div className="bg-card border border-border rounded-2xl p-8 text-center text-muted-foreground font-medium border-dashed">
                 No completed orders yet
               </div>
            ) : completedOrders.map(order => (
              <button
                key={order.id}
                type="button"
                aria-haspopup="dialog"
                aria-label={`Inspect completed ${order.kind === 'trades' ? 'job' : 'order'} ${order.id}`}
                data-testid={`button-inspect-completed-order-${order.id}`}
                onClick={() => openCompletedOrder(order)}
                className="w-full rounded-xl border border-border bg-card p-4 text-left shadow-sm transition-colors hover:bg-muted/40 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
                  <span>
                    <span className="block font-bold">{order.kind === 'trades' ? 'Job' : 'Order'} #{order.id.slice(0, 6)}</span>
                    <span className="block text-xs font-medium text-muted-foreground">
                      Placed {format(new Date(order.createdAt), 'MMM d, yyyy h:mm a')}
                    </span>
                    <span className="mt-1 block text-xs font-bold capitalize text-secondary-foreground">{order.status}</span>
                  </span>
                  <span className="sm:text-right">
                    <span className="block text-sm font-bold text-foreground">
                      Earned amount (recorded): {typeof order.providerEarnings === 'number' ? `$${order.providerEarnings.toFixed(2)}` : 'Not available'}
                    </span>
                    <span className="block text-xs text-muted-foreground">
                      Provider commission (recorded): {order.providerCommission != null ? `A$${order.providerCommission.toFixed(2)}` : 'Unavailable'}.
                      {' '}{order.providerCommissionBase ?? 'Historical quoted basis retained; no repricing'}.
                    </span>
                    <span className="mt-1 block text-xs font-medium text-muted-foreground">Payout not confirmed</span>
                    <span className="mt-2 block text-xs font-bold text-primary">Inspect completed order</span>
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>
      {providerProfile && (
        <details hidden={workspaceSection !== 'provider-profile'} open={workspaceSection === 'provider-profile'} id="provider-profile" className="mb-8 scroll-mt-24 rounded-xl border border-border p-5"><summary className="cursor-pointer font-semibold">Profile & services</summary><div className="mt-5">
          <div className="mb-4 rounded-2xl border border-secondary/30 bg-secondary/10 p-4 text-sm font-medium text-secondary-foreground">
            <span className="font-bold">Onboarding status: </span>
            {getProviderStatusMessage(providerProfile.status)}
          </div>
          {renderProfileForm(true)}
        </div></details>
      )}

      <div hidden={workspaceSection !== 'provider-compliance'} id="provider-compliance" className="scroll-mt-24"><Phase6CredentialCenter
        subjectType="provider"
        tradeCategory={providerProfile?.professionalCategory}
      />
      <OperationsQualityPanel
        subjectType="provider"
        subjectId={provider.id}
        serviceType={provider.kind}
      /></div>
      <Dialog
        open={inspectableCompletedOrder !== null}
        onOpenChange={(open) => {
          if (!open) setSelectedCompletedOrder(null);
        }}
      >
        {inspectableCompletedOrder && (
          <DialogContent
            className="w-[calc(100%-2rem)] max-h-[90dvh] overflow-y-auto overscroll-contain text-left sm:max-w-xl"
            data-testid={`dialog-completed-order-${inspectableCompletedOrder.id}`}
          >
            <DialogHeader>
              <DialogTitle>
                Completed {inspectableCompletedOrder.kind === 'trades' ? 'job' : 'order'} details
              </DialogTitle>
              <DialogDescription>
                Reference {inspectableCompletedOrder.id} · {inspectableCompletedOrder.status} · placed {format(new Date(inspectableCompletedOrder.createdAt), 'MMM d, yyyy h:mm a')}
              </DialogDescription>
            </DialogHeader>

            <section aria-label="Completed order items" data-testid={`completed-order-items-${inspectableCompletedOrder.id}`}>
              <h3 className="mb-3 font-bold">Items and services</h3>
              <div className="flex flex-col gap-2">
                {inspectableCompletedOrder.items.map((item, index) => (
                  <div key={`${item.id}-${index}`} className="flex items-start justify-between gap-4 text-sm">
                    <span>{item.quantity} × {item.name}</span>
                    <span className="whitespace-nowrap">${(item.quantity * item.price).toFixed(2)}</span>
                  </div>
                ))}
              </div>
            </section>

            {inspectableCompletedOrder.description && (
              <div className="rounded-xl border border-border/50 bg-muted/50 p-3 text-sm">
                <span className="font-bold">Service notes: </span>
                {inspectableCompletedOrder.description}
              </div>
            )}

            <dl className="border-t border-border pt-4 text-sm">
              <div className="flex justify-between gap-4">
                <dt>Subtotal</dt>
                <dd className="font-medium">${inspectableCompletedOrder.subtotal.toFixed(2)}</dd>
              </div>
              <div className="mt-2 flex justify-between gap-4">
                <dt>Full delivery fee</dt>
                <dd className="font-medium">${inspectableCompletedOrder.deliveryFee.toFixed(2)}</dd>
              </div>
              <div className="mt-3 flex justify-between gap-4 text-base font-black">
                <dt>Order total</dt>
                <dd>${inspectableCompletedOrder.total.toFixed(2)}</dd>
              </div>
              <div className="mt-4 flex justify-between gap-4 border-t border-border pt-3 font-bold">
                <dt>Recorded provider earnings (earned amount)</dt>
                <dd>
                  {typeof inspectableCompletedOrder.providerEarnings === 'number'
                    ? `$${inspectableCompletedOrder.providerEarnings.toFixed(2)}`
                    : 'Not available'}
                </dd>
              </div>
            </dl>

            <div
              role="status"
              className="rounded-xl border border-amber-500/30 bg-amber-500/10 p-4 text-sm"
              data-testid={`completed-order-payout-status-${inspectableCompletedOrder.id}`}
            >
              <p className="font-bold">Payout status: Not confirmed</p>
              <p className="mt-1 text-muted-foreground">
                Recorded earnings show the amount on this order; they do not prove a Stripe transfer or bank payout.
                No verified payout status is available in this provider order record.
              </p>
            </div>

            <DialogFooter>
              <DialogClose asChild>
                <button
                  type="button"
                  className="rounded-lg border border-border px-4 py-2 text-sm font-bold hover:bg-muted"
                  data-testid={`button-close-completed-order-${inspectableCompletedOrder.id}`}
                >
                  Close details
                </button>
              </DialogClose>
            </DialogFooter>
          </DialogContent>
        )}
      </Dialog>
    </div>
  );
}
