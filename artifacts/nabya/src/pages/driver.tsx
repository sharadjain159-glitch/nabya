import { WorkspaceFailure, WorkspaceLinks, useWorkspaceSection } from '@/components/workspace-feedback';
import React, { useEffect, useState } from 'react';
import { getGetDriverAccountQueryKey, getListOrdersQueryKey, getListRidesQueryKey, useCreateDriverProfile, useDecideRequest, useGetDriverAccount, useListOrders, useListRides, useUpdateDriverAvailability, useUpdateDriverProfile, useUpdateOrderStatus, useUpdateRideStatus, type DriverOnboardingInput } from '@workspace/api-client-react';
import { Truck, MapPin, Navigation, Settings } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { getUserScopedQueryKey } from '@/lib/queryClient';
import { useUser } from '@clerk/react';
import { Link } from 'wouter';
import { OperationsQualityPanel } from '@/components/phase5-trust';
import { ContextualDisclosure } from '@/pages/legal';
import { WorkerComplianceCenter } from '@/components/worker-compliance-center';
import { Phase6CredentialCenter } from '@/components/phase6-credential-center';
import { NavigationLinks, WorkerTrackingControls } from '@/components/tracking';
import { isDriverActiveRide, isDriverIncomingRide, rideNextDriverStatus } from '@/lib/ride-status';

const driverServiceOptions: Array<{ value: DriverOnboardingInput['services'][number]; label: string }> = [
  { value: 'food', label: 'Food delivery' },
  { value: 'pharmacy', label: 'Pharmacy delivery' },
  { value: 'grocery', label: 'Grocery delivery' },
  { value: 'parcel', label: 'Parcel delivery' },
  { value: 'laundry', label: 'Laundry pickup & return' },
  { value: 'shopping', label: 'Shopping delivery' },
  { value: 'rides', label: 'Passenger rides' },
];

const emptyDriverForm: DriverOnboardingInput = {
  name: '',
  serviceArea: '',
  contactEmail: '',
  contactPhone: '',
  vehicle: '',
  registration: '',
  services: [],
  available: true,
  transportRequirementsAcknowledged: false,
};

function driverStatusMessage(status: string) {
  switch (status) {
    case 'active':
      return 'Approved and active — you can receive jobs matching your selected capabilities.';
    case 'pending_review':
      return 'Pending NABYA review. You will not receive delivery or ride requests until approval.';
    case 'rejected':
      return 'This profile was not approved. Update the details below before resubmitting.';
    case 'suspended':
      return 'This profile is suspended and cannot receive marketplace work.';
    default:
      return 'Courier or driver status unavailable. Please refresh and try again.';
  }
}

export default function DriverPage() {
  const { user, isLoaded: isUserLoaded, isSignedIn } = useUser();
  const [workspaceSection, selectWorkspaceSection] = useWorkspaceSection(['courier-jobs', 'courier-profile', 'courier-compliance'], 'courier-jobs');
  const driverAccountQueryKey = getUserScopedQueryKey(
    getGetDriverAccountQueryKey(),
    user?.id,
    'courier',
  );
  const { data: driverAccount, isLoading: loadingAccount, isError: accountError, error: driverAccountError, refetch: refetchAccount, isFetching: fetchingAccount } = useGetDriverAccount({
    query: {
      enabled: Boolean(isSignedIn),
      queryKey: driverAccountQueryKey,
    },
  });
  const driver = driverAccount?.driver;
  const driverProfile = driverAccount?.profile;
  const canManageDriverJobs =
    Boolean(driver) && (!driverProfile || driverProfile.status === 'active');
  const driverOrderParams = { scope: 'driver' as const };
  const driverOrdersQueryKey = getUserScopedQueryKey(
    getListOrdersQueryKey(driverOrderParams),
    user?.id,
    'courier',
  );
  const driverRideParams = { scope: 'driver' as const };
  const driverRidesQueryKey = getUserScopedQueryKey(
    getListRidesQueryKey(driverRideParams),
    user?.id,
    'courier',
  );
  const { data: orders, isLoading: loadingOrders, isError: ordersError, error: driverOrdersError, refetch: refetchOrders, isFetching: fetchingOrders } = useListOrders(driverOrderParams, {
    query: {
      enabled: canManageDriverJobs,
      queryKey: driverOrdersQueryKey,
      refetchInterval: 15_000,
      refetchOnWindowFocus: true,
    },
  });
  const { data: rides, isLoading: loadingRides, isError: ridesError, error: driverRidesError, refetch: refetchRides, isFetching: fetchingRides } = useListRides(driverRideParams, {
    query: {
      enabled: canManageDriverJobs,
      queryKey: driverRidesQueryKey,
      refetchInterval: 15_000,
      refetchOnWindowFocus: true,
    },
  });
  const claimDelivery = useDecideRequest();
  const updateOrder = useUpdateOrderStatus();
  const updateRide = useUpdateRideStatus();
  const createDriverProfile = useCreateDriverProfile();
  const updateDriverProfile = useUpdateDriverProfile();
  const updateDriverAvailability = useUpdateDriverAvailability();
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const [isAvailable, setIsAvailable] = useState(true);
  const [showProfileEditor, setShowProfileEditor] = useState(false);
  const [driverForm, setDriverForm] = useState<DriverOnboardingInput>(emptyDriverForm);
  const capabilities = driver?.services.filter(service => service !== 'rides') || [];

  useEffect(() => {
    if (!driverProfile) {
      setDriverForm(emptyDriverForm);
      setIsAvailable(emptyDriverForm.available);
      return;
    }
    setDriverForm({
      name: driverProfile.name,
      serviceArea: driverProfile.serviceArea,
      contactEmail: driverProfile.contactEmail,
      contactPhone: driverProfile.contactPhone,
      vehicle: driverProfile.vehicle,
      registration: driverProfile.registration,
      services: driverProfile.services,
      available: driverProfile.available,
      transportRequirementsAcknowledged:
        driverProfile.transportRequirementsAcknowledged,
    });
    setIsAvailable(driverProfile.available);
  }, [user?.id, driverProfile?.driverId, driverProfile?.updatedAt]);

  const updateDriverForm = <K extends keyof DriverOnboardingInput>(
    field: K,
    value: DriverOnboardingInput[K],
  ) => setDriverForm(current => ({ ...current, [field]: value }));

  const toggleDriverService = (service: DriverOnboardingInput['services'][number]) => {
    setDriverForm(current => ({
      ...current,
      services: current.services.includes(service)
        ? current.services.filter(candidate => candidate !== service)
        : [...current.services, service],
    }));
  };

  const handleDriverProfileSubmit = (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const mutation = driverProfile ? updateDriverProfile : createDriverProfile;
    mutation.mutate({ data: driverForm }, {
      onSuccess: async () => {
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: driverAccountQueryKey }),
          queryClient.invalidateQueries({ queryKey: driverOrdersQueryKey }),
          queryClient.invalidateQueries({ queryKey: driverRidesQueryKey }),
        ]);
        setShowProfileEditor(false);
        toast({
          title: driverProfile ? 'Courier profile updated' : 'Courier profile submitted',
          description: 'The profile is pending NABYA review before it can receive marketplace work.',
        });
      },
      onError: error => toast({
        title: driverProfile ? 'Unable to update courier profile' : 'Unable to create courier profile',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      }),
    });
  };

  const handleAvailabilityChange = () => {
    const next = !isAvailable;
    if (!driverProfile) {
      setIsAvailable(next);
      return;
    }
    updateDriverAvailability.mutate({ data: { available: next } }, {
      onSuccess: async () => {
        setIsAvailable(next);
        await Promise.all([
          queryClient.invalidateQueries({ queryKey: driverAccountQueryKey }),
          queryClient.invalidateQueries({ queryKey: driverOrdersQueryKey }),
          queryClient.invalidateQueries({ queryKey: driverRidesQueryKey }),
        ]);
        toast({ title: next ? 'You are online' : 'You are offline' });
      },
      onError: error => toast({
        title: 'Unable to update availability',
        description: error instanceof Error ? error.message : String(error),
        variant: 'destructive',
      }),
    });
  };

  const renderDriverProfileForm = (editing: boolean) => (
    <form onSubmit={handleDriverProfileSubmit} className="rounded-3xl border border-border bg-card p-6 shadow-sm">
      <div className="mb-5">
        <h2 className="font-display text-xl font-black">{editing ? 'Manage your courier or driver profile' : 'Create your courier or driver profile'}</h2>
        <p className="mt-2 text-sm text-muted-foreground">Select only the services you can genuinely and safely perform. Trades are managed through provider onboarding, not courier onboarding.</p>
      </div>
      <div className="grid gap-4 sm:grid-cols-2">
        <label className="text-sm font-bold sm:col-span-2">
          Full name or operating name
          <input required minLength={2} maxLength={120} value={driverForm.name} onChange={event => updateDriverForm('name', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold sm:col-span-2">
          Service area
          <input required minLength={2} maxLength={160} value={driverForm.serviceArea} onChange={event => updateDriverForm('serviceArea', event.target.value)} placeholder="e.g. Brisbane CBD and inner suburbs" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Contact email
          <input required type="email" maxLength={254} value={driverForm.contactEmail} onChange={event => updateDriverForm('contactEmail', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Contact phone
          <input required minLength={6} maxLength={40} value={driverForm.contactPhone} onChange={event => updateDriverForm('contactPhone', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Vehicle
          <input required minLength={2} maxLength={120} value={driverForm.vehicle} onChange={event => updateDriverForm('vehicle', event.target.value)} placeholder="e.g. Cargo bike or Toyota Corolla" className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium" />
        </label>
        <label className="text-sm font-bold">
          Vehicle registration
          <input required minLength={2} maxLength={40} value={driverForm.registration} onChange={event => updateDriverForm('registration', event.target.value)} className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium uppercase" />
        </label>
        <fieldset className="sm:col-span-2">
          <legend className="text-sm font-bold">Service capabilities</legend>
          <div className="mt-3 grid gap-2 sm:grid-cols-2">
            {driverServiceOptions.map(option => (
              <label key={option.value} className="flex items-center gap-3 rounded-xl border border-border bg-background px-4 py-3 text-sm font-semibold">
                <input type="checkbox" checked={driverForm.services.includes(option.value)} onChange={() => toggleDriverService(option.value)} className="h-4 w-4 accent-primary" />
                {option.label}
              </label>
            ))}
          </div>
        </fieldset>
        <label className="flex items-center gap-3 text-sm font-bold sm:col-span-2">
          <input type="checkbox" checked={driverForm.available} onChange={event => updateDriverForm('available', event.target.checked)} className="h-4 w-4 accent-primary" />
          Available to receive matching work after approval
        </label>
        <label className="flex items-start gap-3 text-sm font-bold sm:col-span-2">
          <input required type="checkbox" checked={driverForm.transportRequirementsAcknowledged} onChange={event => updateDriverForm('transportRequirementsAcknowledged', event.target.checked)} className="mt-1 h-4 w-4 accent-primary" />
          <span>I understand NABYA does not verify requirements through this checkbox. Identity, vehicle, registration, insurance, delivery and any rideshare requirements must be reviewed outside the app before approval.</span>
        </label>
      </div>
      {editing && driverProfile?.status === 'active' && (
        <p className="mt-4 rounded-xl border border-amber-500/30 bg-amber-500/10 p-3 text-sm font-medium text-amber-800 dark:text-amber-200">
          Saving changes will temporarily pause new jobs while the profile returns to admin review.
        </p>
      )}
      {driverForm.services.length === 0 && (
        <p role="alert" className="mt-4 text-sm font-bold text-destructive">Select at least one service capability.</p>
      )}
      <div className="mt-5"><ContextualDisclosure kind="courier" /></div>
      <button type="submit" disabled={driverForm.services.length === 0 || createDriverProfile.isPending || updateDriverProfile.isPending} className="mt-6 w-full rounded-xl bg-primary py-3 font-bold text-primary-foreground disabled:opacity-50">
        {createDriverProfile.isPending || updateDriverProfile.isPending ? 'Saving…' : editing ? 'Save and resubmit profile' : 'Submit profile for review'}
      </button>
    </form>
  );

  if (!isUserLoaded || loadingAccount) {
    return <div className="p-8 text-center animate-pulse">Loading jobs...</div>;
  }

  if (!isSignedIn) {
    return (
      <div className="product-surface container mx-auto max-w-xl px-4 py-16 pb-24 text-center">
        <div className="mx-auto mb-6 flex h-16 w-16 items-center justify-center rounded-2xl bg-primary/10 text-primary">
          <Truck className="h-8 w-8" />
        </div>
        <h1 className="font-display text-3xl font-black">Deliver with NABYA</h1>
        <p className="mt-3 text-muted-foreground">Create an account or sign in to connect your courier profile and receive eligible jobs securely.</p>
        <div className="mt-8 flex flex-col gap-3 sm:flex-row sm:justify-center">
          <Link href="/sign-up" className="rounded-xl bg-primary px-6 py-3 font-bold text-primary-foreground">Create account</Link>
          <Link href="/sign-in" className="rounded-xl border border-border bg-card px-6 py-3 font-bold">Sign in</Link>
        </div>
      </div>
    );
  }

  if (accountError) {
    return <WorkspaceFailure title="We couldn’t verify your courier access." error={driverAccountError} retry={() => void refetchAccount()} busy={fetchingAccount} />;
  }

  if (!driver) {
    return (
      <div className="product-surface container mx-auto max-w-xl px-4 py-12 pb-24">
        {driverProfile ? (
          <>
            <div className="mb-5 rounded-2xl border border-border bg-card p-5">
              <div className="flex items-start justify-between gap-4">
                <div>
                  <p className="text-xs font-black uppercase tracking-wider text-primary">{driverProfile.status.replace('_', ' ')}</p>
                  <h1 className="mt-2 font-display text-2xl font-black">{driverProfile.name}</h1>
                  <p className="mt-2 text-sm text-muted-foreground">{driverStatusMessage(driverProfile.status)}</p>
                </div>
                <Truck className="h-7 w-7 shrink-0 text-primary" />
              </div>
            </div>
            {renderDriverProfileForm(true)}
          </>
        ) : (
          <>
            {renderDriverProfileForm(false)}

          </>
        )}
      </div>
    );
  }

  const eligibleOrders = (ordersError ? undefined : orders)?.filter(o => driver.services.includes(o.kind)) || [];

  const availableOrders = eligibleOrders.filter(o => !o.driver);
  const assignedOrders = eligibleOrders.filter(o =>
    Boolean(o.driver) &&
    !['picked_up', 'in_transit', 'return_picked_up', 'returning', 'delivered', 'completed'].includes(o.status)
  );
  const availableRides = (ridesError ? undefined : rides)?.filter(r => isDriverIncomingRide(r, driver.id)) || [];

  const activeOrders = eligibleOrders.filter(o =>
    Boolean(o.driver) &&
    ['picked_up', 'in_transit', 'return_picked_up', 'returning'].includes(o.status)
  );
  const activeRides = (ridesError ? undefined : rides)?.filter(r => isDriverActiveRide(r, driver.id)) || [];

  const handleClaimOrder = (id: string) => {
    claimDelivery.mutate({ id, data: { decision: 'accept' } }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: driverOrdersQueryKey });
        toast({ title: 'Delivery accepted' });
      },
      onError: (e) => toast({ title: 'Error', description: String(e), variant: 'destructive' })
    });
  };

  const handleOrderStatus = (id: string, status: string, message: string) => {
    updateOrder.mutate({ id, data: { status } }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: driverOrdersQueryKey });
        toast({ title: message });
      },
      onError: (e) => toast({ title: 'Error', description: String(e), variant: 'destructive' })
    });
  };

  const handleAcceptRide = (id: string) => {
    updateRide.mutate({ id, data: { status: 'accepted' } }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: driverRidesQueryKey });
        toast({ title: 'Ride accepted' });
      },
      onError: (e) => toast({ title: 'Error', description: String(e), variant: 'destructive' })
    });
  };

  const handleRideStatus = (id: string, status: string) => {
    updateRide.mutate({ id, data: { status } }, {
      onSuccess: async () => {
        await queryClient.invalidateQueries({ queryKey: driverRidesQueryKey });
        toast({ title: `Ride ${status}` });
      },
      onError: (e) => toast({ title: 'Error', description: String(e), variant: 'destructive' })
    });
  };

  return (
    <div className="product-surface container mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-8">
      <div className="flex flex-col gap-4 mb-8">
        <div className="flex items-start justify-between gap-4 border-b border-border pb-5">
          <div className="flex items-center gap-4">
            <div className={`w-12 h-12 rounded-xl flex items-center justify-center ${isAvailable ? 'bg-primary/20 text-primary' : 'bg-muted text-muted-foreground'}`}>
              <Truck className="w-6 h-6" />
            </div>
            <div>
              <h1 className="text-xl font-bold font-display">Courier Dashboard</h1>
              <p className="text-sm font-medium text-muted-foreground">{driver.name} · {isAvailable ? 'Online & looking for jobs' : 'Offline'}</p>
            </div>
          </div>

          <div className="flex items-center gap-3">
            <button aria-label="Service capabilities" aria-expanded={workspaceSection === 'courier-profile'} onClick={() => selectWorkspaceSection(workspaceSection === 'courier-profile' ? 'courier-jobs' : 'courier-profile')} className="p-2 text-muted-foreground hover:text-foreground bg-muted rounded-full transition-colors">
              <Settings className="w-5 h-5" />
            </button>
            <button
              role="switch"
              aria-label="Available for jobs"
              aria-checked={isAvailable}
              onClick={handleAvailabilityChange}
              disabled={updateDriverAvailability.isPending}
              className={`relative w-16 h-8 rounded-full transition-colors ${isAvailable ? 'bg-primary' : 'bg-muted border border-border'}`}
            >
              <div className={`absolute top-1 bottom-1 w-6 bg-white rounded-full transition-transform shadow-sm ${isAvailable ? 'translate-x-9' : 'translate-x-1'}`} />
            </button>
          </div>
        </div>

        {workspaceSection === 'courier-profile' && (
          <div id="courier-profile" className="border-b border-border py-5">
            <h3 className="font-bold font-display mb-3">Service Capabilities</h3>
            <p className="text-sm text-muted-foreground font-medium mb-4">Jobs are matched on the verified service capabilities attached to your courier profile.</p>
            <div className="flex flex-wrap gap-2">
              {capabilities.map(cap => (
                <span
                  key={cap}
                  className="rounded-xl border border-primary/30 bg-primary/10 px-4 py-2 text-sm font-bold capitalize text-primary"
                >
                  {cap}
                </span>
              ))}
            </div>
            <div className="mt-4 pt-4 border-t border-border flex items-center gap-2 text-xs font-medium text-muted-foreground">
              <Navigation className="w-4 h-4" /> Rides are managed separately through passenger requests.
            </div>
            {driverProfile && (
              <button type="button" onClick={() => setShowProfileEditor(current => !current)} className="mt-4 w-full rounded-xl border border-border px-4 py-3 text-sm font-bold hover:bg-muted">
                {showProfileEditor ? 'Close profile editor' : 'Edit operational profile'}
              </button>
            )}
          </div>
        )}
        {showProfileEditor && driverProfile && renderDriverProfileForm(true)}

      </div>

      <WorkspaceLinks active={workspaceSection} onSelect={selectWorkspaceSection} sections={[{id: 'courier-jobs', label: 'Jobs'}, {id: 'courier-profile', label: 'Profile & capabilities'}, {id: 'courier-compliance', label: 'Compliance'}]} />
      {(ordersError || ridesError) && <WorkspaceFailure title="We couldn’t load courier jobs." error={driverOrdersError || driverRidesError} retry={() => { void refetchOrders(); void refetchRides(); }} label="Retry jobs" busy={fetchingOrders || fetchingRides} />}
      {(loadingOrders || loadingRides) && <p role="status">Loading jobs…</p>}
      <div hidden={workspaceSection !== 'courier-jobs'} id="courier-jobs" className={`scroll-mt-24 ${ordersError || ridesError || loadingOrders || loadingRides ? 'hidden' : ''}`}>
      {!isAvailable ? (
        <div className="text-center py-20 bg-muted/50 rounded-3xl border border-border border-dashed">
          <Truck className="w-12 h-12 text-muted-foreground mx-auto mb-4 opacity-50" />
          <h2 className="text-2xl font-display font-bold">You are offline</h2>
          <p className="text-muted-foreground font-medium mt-2">Go online to receive delivery and ride requests.</p>
        </div>
      ) : (
        <div className="flex flex-col gap-8">

          {/* Active Jobs */}
          {(assignedOrders.length > 0 || activeOrders.length > 0 || activeRides.length > 0) && (
            <div>
              <h2 className="text-xl font-bold font-display mb-4 flex items-center gap-2">
                <div className="w-2.5 h-2.5 rounded-full bg-accent animate-pulse" /> Current Jobs
              </h2>
              <div className="flex flex-col gap-4">
                {assignedOrders.map(order => (
                  <div key={order.id} data-testid={`driver-order-${order.id}`} className="bg-primary/5 border border-primary/20 rounded-2xl p-5 flex flex-col">
                    <div className="flex justify-between items-start mb-3">
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wider text-primary mb-1">Your {order.kind} delivery • {order.status}</div>
                        <h3 className="font-bold">{order.providerName}</h3>
                        <p className="text-sm font-medium text-muted-foreground">Order {order.id}</p>
                      </div>
                      <div className="text-right">
                        <div className="font-bold text-lg text-primary">${(order.driverEarnings ?? 0).toFixed(2)}</div>
                        {order.courierCommission !== undefined && (
                          <div className="text-xs text-muted-foreground">
                            {order.courierCommissionLabel ?? 'NABYA courier commission'}: ${order.courierCommission.toFixed(2)}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex items-center gap-2 text-sm text-muted-foreground mb-4">
                      <MapPin className="w-4 h-4" /> {order.pickupAddress || order.address}
                    </div>
                    <button
                      onClick={() =>
                        handleOrderStatus(
                          order.id,
                          order.kind === 'laundry' && order.status === 'ready' ? 'return_picked_up' : 'picked_up',
                          order.kind === 'laundry' && order.status === 'ready' ? 'Laundry collected for return' : 'Order picked up',
                        )
                      }
                      disabled={!['pending', 'pickup_ready', 'ready'].includes(order.status) || updateOrder.isPending}
                      className="mt-auto w-full py-2.5 bg-primary/10 text-primary font-bold rounded-xl hover:bg-primary hover:text-white transition-colors disabled:opacity-50"
                    >
                      {order.kind === 'laundry' && order.status === 'ready'
                        ? 'Confirm Return Pickup'
                        : ['pending', 'pickup_ready', 'ready'].includes(order.status)
                          ? 'Confirm Pickup'
                          : 'Waiting for provider'}
                    </button>
                  </div>
                ))}
                {activeOrders.map(order => (
                  <div key={order.id} data-testid={`driver-order-${order.id}`} className="bg-primary/5 border border-primary/20 rounded-2xl p-6 relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-32 h-32 bg-primary/10 rounded-full blur-[40px] pointer-events-none" />
                    <div className="flex justify-between items-start mb-4 relative z-10">
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wider text-primary mb-1">Delivery • In Progress</div>
                        <h3 className="text-xl font-bold">{order.providerName}</h3>
                        <p className="text-sm font-medium text-muted-foreground">Order {order.id}</p>
                        <p className="text-sm font-medium text-muted-foreground">{order.items.length} items • {order.kind}</p>
                      </div>
                      <div className="text-right">
                        <div className="font-bold text-xl text-primary">${(order.driverEarnings ?? 0).toFixed(2)}</div>
                        {order.courierCommission !== undefined && (
                          <div className="text-xs text-muted-foreground">
                            {order.courierCommissionLabel ?? 'NABYA courier commission'}: ${order.courierCommission.toFixed(2)}
                          </div>
                        )}
                      </div>
                    </div>
                    <div className="flex flex-col gap-3 mb-4 relative z-10">
                      {order.pickupAddress && (
                        <div className="flex items-center gap-3 bg-card p-3 rounded-xl border border-border">
                          <span className="font-bold text-xs uppercase text-muted-foreground w-12">From</span>
                          <div className="font-medium text-sm">{order.pickupAddress}</div>
                        </div>
                      )}
                      <div className="flex items-center gap-3 bg-card p-3 rounded-xl border border-border">
                        <span className="font-bold text-xs uppercase text-muted-foreground w-12">To</span>
                        <div className="font-medium text-sm">{order.address}</div>
                      </div>
                    </div>
                    <button
                      onClick={() => {
                        const next =
                          order.status === 'picked_up'
                            ? order.kind === 'laundry' ? 'at_provider' : 'in_transit'
                            : order.status === 'return_picked_up'
                              ? 'returning'
                              : 'delivered';
                        const message =
                          next === 'at_provider' ? 'Laundry delivered to provider' :
                          next === 'in_transit' ? 'Delivery is in transit' :
                          next === 'returning' ? 'Laundry return is in transit' :
                          'Order delivered!';
                        handleOrderStatus(order.id, next, message);
                      }}
                      disabled={updateOrder.isPending}
                      className="w-full py-3 bg-primary text-primary-foreground font-bold rounded-xl shadow-sm hover:bg-primary/90 transition-colors relative z-10 disabled:opacity-50"
                    >
                      {order.status === 'picked_up'
                        ? order.kind === 'laundry' ? 'Deliver to Laundry Provider' : 'Start Delivery'
                        : order.status === 'return_picked_up'
                          ? 'Start Return Delivery'
                          : 'Complete Delivery'}
                    </button>
                    <NavigationLinks resourceType="order" resourceId={order.id} />
                    <WorkerTrackingControls
                      resourceType="order"
                      resourceId={order.id}
                      state={order.status === 'picked_up' ? 'in_transit' : 'approaching_destination'}
                    />
                  </div>
                ))}

                {activeRides.map(ride => (
                  <div key={ride.id} className="bg-secondary/10 border border-secondary/20 rounded-2xl p-6 relative overflow-hidden">
                    <div className="absolute top-0 right-0 w-32 h-32 bg-secondary/20 rounded-full blur-[40px] pointer-events-none" />
                    <div className="flex justify-between items-start mb-4 relative z-10">
                      <div>
                        <div className="text-xs font-bold uppercase tracking-wider text-secondary-foreground mb-1">Ride • {ride.status}</div>
                        <h3 className="text-xl font-bold">{ride.distance}km Ride</h3>
                      </div>
                      <div className="text-right">
                        <div className="font-bold text-xl text-secondary-foreground">${(ride.driverEarnings ?? 0).toFixed(2)}</div>
                        <div className="text-xs text-muted-foreground">Ride commission (recorded): {ride.rideCommission != null ? `A$${ride.rideCommission.toFixed(2)}` : 'Unavailable'} — fare only, excluding customer fee.</div>
                      </div>
                    </div>

                    <div className="relative flex flex-col gap-3 mb-6 flex-1 bg-card p-4 rounded-xl border border-border">
                      <div className="absolute left-6 top-6 bottom-6 w-0.5 bg-border z-0" />
                      <div className="relative z-10 flex items-center gap-3">
                        <div className="w-3 h-3 rounded-full bg-foreground border-[3px] border-card flex-shrink-0" />
                        <span className="font-medium text-sm">{ride.pickup}</span>
                      </div>
                      <div className="relative z-10 flex items-center gap-3">
                        <div className="w-3 h-3 bg-secondary-foreground border-[3px] border-card flex-shrink-0" />
                        <span className="font-medium text-sm">{ride.destination}</span>
                      </div>
                    </div>
                    <NavigationLinks resourceType="ride" resourceId={ride.id} />
                    <WorkerTrackingControls
                      resourceType="ride"
                      resourceId={ride.id}
                      state={rideNextDriverStatus(ride.status) === 'trip started' ? 'approaching_pickup' : 'in_transit'}
                    />

                    {rideNextDriverStatus(ride.status) === 'trip started' ? (
                      <button
                        onClick={() => handleRideStatus(ride.id, 'trip started')}
                        disabled={updateRide.isPending}
                        className="w-full py-3 bg-secondary text-secondary-foreground font-bold rounded-xl shadow-sm hover:bg-secondary/90 transition-colors relative z-10 disabled:opacity-50"
                      >
                        Passenger Picked Up
                      </button>
                    ) : (
                      <button
                        onClick={() => handleRideStatus(ride.id, 'trip completed')}
                        disabled={updateRide.isPending}
                        className="w-full py-3 bg-secondary text-secondary-foreground font-bold rounded-xl shadow-sm hover:bg-secondary/90 transition-colors relative z-10 disabled:opacity-50"
                      >
                        Complete Ride
                      </button>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Incoming Requests */}
          <div>
            <h2 className="text-xl font-bold font-display mb-4">Available Deliveries & Nearby Rides</h2>

            {availableOrders.length === 0 && availableRides.length === 0 && (
              <div className="text-center py-12 bg-card rounded-2xl border border-border border-dashed">
                <Navigation className="w-8 h-8 text-muted-foreground mx-auto mb-3" />
                <p className="font-medium text-muted-foreground">No new requests right now. Keep driving!</p>
              </div>
            )}

            <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
              {availableOrders.map(order => (
                <div key={order.id} data-testid={`driver-order-${order.id}`} className="bg-card border border-border rounded-2xl p-5 hover:border-primary/50 transition-colors flex flex-col">
                  <div className="flex justify-between items-start mb-3">
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-1">{order.kind} • Available</div>
                      <h3 className="font-bold">{order.providerName}</h3>
                      <p className="text-sm font-medium text-muted-foreground">Order {order.id}</p>
                    </div>
                    <div className="text-right">
                      <div className="font-bold text-lg text-primary">${(order.driverEarnings ?? 0).toFixed(2)}</div>
                      {order.courierCommission !== undefined && (
                        <div className="text-xs text-muted-foreground">
                          {order.courierCommissionLabel ?? 'NABYA courier commission'}: ${order.courierCommission.toFixed(2)}
                        </div>
                      )}
                    </div>
                  </div>
                  <p className="text-sm text-muted-foreground mb-4">Pickup and delivery addresses are shown after acceptance.</p>
                  <button
                    onClick={() => handleClaimOrder(order.id)}
                    disabled={claimDelivery.isPending}
                    className="mt-auto w-full py-2.5 bg-primary/10 text-primary font-bold rounded-xl hover:bg-primary hover:text-white transition-colors disabled:opacity-50"
                  >
                    Accept Delivery
                  </button>
                </div>
              ))}

              {availableRides.map(ride => (
                <div key={ride.id} className="bg-card border border-border rounded-2xl p-5 hover:border-secondary/50 transition-colors flex flex-col">
                  <div className="flex justify-between items-start mb-3">
                    <div>
                      <div className="text-xs font-bold uppercase tracking-wider text-muted-foreground mb-1">Ride Request</div>
                      <h3 className="font-bold">{ride.duration} est.</h3>
                    </div>
                    <div className="text-right">
                      <div className="font-bold text-lg text-secondary-foreground">${(ride.driverEarnings ?? 0).toFixed(2)}</div>
                      <div className="text-xs text-muted-foreground">Ride commission (recorded): {ride.rideCommission != null ? `A$${ride.rideCommission.toFixed(2)}` : 'Unavailable'} — fare only.</div>
                    </div>
                  </div>

                    <div className="flex flex-col gap-1 text-sm text-muted-foreground mb-4 font-medium">
                      <div className="flex items-center gap-2"><div className="w-2 h-2 rounded-full bg-foreground" /> Pickup and destination shown after acceptance</div>
                      <div>{ride.distance}km estimated distance</div>
                    </div>

                  <button
                    onClick={() => handleAcceptRide(ride.id)}
                    disabled={updateRide.isPending}
                    className="mt-auto w-full py-2.5 bg-secondary/20 text-secondary-foreground font-bold rounded-xl hover:bg-secondary hover:text-secondary-foreground transition-colors disabled:opacity-50"
                  >
                    Accept Ride
                  </button>
                </div>
              ))}
            </div>
          </div>

        </div>
      )}
      </div>
      <div hidden={workspaceSection !== 'courier-compliance'}><details open id="courier-compliance" className="my-6 scroll-mt-24 rounded-xl border border-border p-5"><summary className="cursor-pointer font-semibold">Compliance & documents</summary>      {(driver || driverProfile) && <WorkerComplianceCenter />}
      {(driver || driverProfile) && <Phase6CredentialCenter subjectType="courier" />}</details>
      <OperationsQualityPanel
        subjectType="driver"
        subjectId={driver.id}
        serviceType="rides"
      /></div>
    </div>
  );
}