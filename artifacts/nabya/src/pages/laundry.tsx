import { PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { ConversionServiceView } from '@/lib/conversions';
import React, { useState } from 'react';
import { getListOrdersQueryKey, useGetBootstrap, useCreateOrder, MarketplaceProvider } from '@workspace/api-client-react';
import { Shirt, MapPin, Store, ChevronRight, CheckCircle2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';
import { CatalogEmptyState } from '@/components/catalog-empty-state';
import { openCheckoutWindow, checkoutWithSameTabFallback } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

export default function LaundryPage() {
  const { data: bootstrap, isLoading, isError, error, refetch, isFetching } = useGetBootstrap();
  const createOrder = useCreateOrder();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [selectedProvider, setSelectedProvider] = useState<MarketplaceProvider | null>(null);
  const [selectedServices, setSelectedServices] = useState<{id: string, quantity: number}[]>([]);
  const [address, setAddress] = useState<LocationValue>(() => emptyLocation());
  const [returnLocation, setReturnLocation] = useState<LocationValue>(() => emptyLocation());
  const [sameReturnAddress, setSameReturnAddress] = useState(true);
  const [step, setStep] = useState(1);
  const returnAddress = sameReturnAddress ? address : returnLocation;
  if (isError) return <WorkspaceFailure title="We couldn’t load laundry services." error={error} retry={() => void refetch()} label="Retry services" busy={isFetching} />;

  const providers = bootstrap?.marketplaceProviders?.filter(p => p.kind === 'laundry' && p.paymentSetupReady !== false) || [];
  const items = bootstrap?.marketplaceItems?.filter(i => i.kind === 'laundry' && i.providerId === selectedProvider?.id) || [];
  const serviceTotal = selectedServices.reduce(
    (acc, service) => acc + (items.find(item => item.id === service.id)?.price || 0) * service.quantity,
    0,
  ) + (selectedProvider?.deliveryFee || 0);

  const handleToggleService = (id: string, add: boolean) => {
    setSelectedServices(prev => {
      const existing = prev.find(s => s.id === id);
      if (add) {
        if (existing) return prev.map(s => s.id === id ? { ...s, quantity: s.quantity + 1 } : s);
        return [...prev, { id, quantity: 1 }];
      } else {
        if (!existing) return prev;
        if (existing.quantity > 1) return prev.map(s => s.id === id ? { ...s, quantity: s.quantity - 1 } : s);
        return prev.filter(s => s.id !== id);
      }
    });
  };

  const getQuantity = (id: string) => selectedServices.find(s => s.id === id)?.quantity || 0;

  const handleSubmit = () => {
    if (!selectedProvider || selectedProvider.bookingAvailable === false) return;
    if (!address.address.trim()) {
      toast({ title: 'Address required', description: 'Enter an Australian pickup address.', variant: 'destructive' });
      return;
    }
    if (!returnAddress.address.trim()) {
      toast({ title: 'Return address required', description: 'Enter an Australian return address.', variant: 'destructive' });
      return;
    }

    const orderItems = selectedServices.map(s => {
      const item = items.find(i => i.id === s.id);
      return { id: item!.id, name: item!.name, price: item!.price, quantity: s.quantity };
    });

    const checkoutWindow = openCheckoutWindow();
    createOrder.mutate({
      data: {
        kind: 'laundry',
        providerId: selectedProvider.id,
        providerName: selectedProvider.name,
        items: orderItems,
        address: address.address,
        pickupAddress: address.address,
        deliveryAddress: returnAddress.address,
        locations: [
          { locationType: 'customer_pickup', ...address },
          { locationType: 'provider_return', ...returnAddress },
        ],
        deliveryFee: selectedProvider.deliveryFee
      }
    }, {
       onSuccess: async (order) => {
         try {
         await checkoutWithSameTabFallback('order', order.id, checkoutWindow);
        await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
         toast({ title: 'Continue to secure Checkout', description: 'Your pickup request draft is ready for payment.' });
         } catch (err) {
           toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
         }
      },
      onError: (err) => { checkoutWindow?.close(); toast({ title: 'Failed to request', description: String(err), variant: 'destructive' }); }
    });
  };

  if (isLoading) return <PageLoading label="Loading laundry services…" />;

  return (
    <>
    <ConversionServiceView service="laundry" />
    <div className="product-surface container mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-8">
      <div className="mb-10 text-center md:text-left">
        <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-cyan-100 text-cyan-700 mb-6 shadow-sm">
          <Shirt className="w-8 h-8" />
        </div>
        <h1 className="text-4xl md:text-5xl font-display font-black tracking-tight mb-3">Laundry</h1>
        <p className="mb-3 text-sm text-muted-foreground">Pickup and return availability depend on verified provider and courier coverage at your address across Australia.</p>
        <p className="text-lg text-muted-foreground font-medium max-w-2xl">Explore laundry services offered by independent local laundromats.</p>
      </div>

      {!selectedProvider ? (
        <>
          <details className="mb-6 text-sm text-muted-foreground"><summary className="cursor-pointer font-medium">About this service</summary><div className="flex items-start gap-3 py-3">
            <Store className="w-5 h-5 flex-shrink-0" />
            NABYA is a technology platform connecting you with independent local laundromats.
          </div></details>

          {providers.length === 0 ? (
            <CatalogEmptyState
              title="No laundry providers are available right now"
              description="There are currently no approved, available laundromats with customer-visible services. Please check back later."
            />
          ) : (
            <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
              {providers.map(provider => (
              <button
                key={provider.id}
                disabled={provider.open === false || provider.bookingAvailable === false}
                onClick={() => setSelectedProvider(provider)}
                className="group text-left bg-card border border-border rounded-3xl p-6 hover:shadow-xl hover:-translate-y-1 transition-all flex flex-col"
              >
                <div className="flex justify-between items-start mb-4">
                  <div className="w-14 h-14 rounded-2xl bg-cyan-100 text-cyan-700 flex items-center justify-center group-hover:scale-110 transition-transform">
                    <Store className="w-7 h-7" />
                  </div>
                </div>
                <h3 className="text-2xl font-bold font-display mb-2">{provider.name}</h3>
                {provider.bookingAvailable === false && <p className="mb-3 text-sm text-muted-foreground">Bookings unavailable while the provider’s service area is being confirmed.</p>}
                {provider.open === false && <p className="mb-3 text-sm text-muted-foreground">Currently closed</p>}
                <p className="text-muted-foreground text-sm font-medium mb-4 line-clamp-1">{provider.categories.join(' • ')}</p>
                <div className="mt-auto flex items-center justify-between border-t border-border pt-4 text-sm font-medium">
                  <span className="flex items-center gap-1.5"><MapPin className="w-4 h-4 text-muted-foreground" /> Pick up: {provider.eta}</span>
                  <span>${provider.deliveryFee.toFixed(2)} fee</span>
                </div>
              </button>
              ))}
            </div>
          )}
        </>
      ) : step === 1 ? (
        <div className="animate-in fade-in slide-in-from-right-4 duration-300">
          <button onClick={() => setSelectedProvider(null)} className="text-sm font-bold text-muted-foreground hover:text-foreground mb-6 transition-colors">
            ← Change Provider
          </button>

          <div className="bg-card border border-border rounded-3xl p-6 md:p-8 shadow-sm">
            <h2 className="text-3xl font-display font-bold mb-2">{selectedProvider.name}</h2>
            <p className="text-muted-foreground font-medium mb-8">Select the services you need.</p>

            {items.length === 0 ? (
              <CatalogEmptyState
                title="No laundry services are listed right now"
                description={`${selectedProvider.name} is available, but does not currently have any customer-visible services.`}
              />
            ) : (
              <div className="flex flex-col gap-4">
                {items.map(item => {
                const qty = getQuantity(item.id);
                return (
                  <div key={item.id} className={`p-4 rounded-2xl border-2 transition-all flex items-center justify-between ${qty > 0 ? 'border-primary bg-primary/5' : 'border-border bg-background'}`}>
                    <div>
                      <div className="font-bold text-lg">{item.name}</div>
                      <div className="text-sm text-muted-foreground font-medium">{item.description}</div>
                      <div className="font-black mt-1">${item.price.toFixed(2)} {item.category === 'Wash & Fold' ? '/ kg' : '/ item'}</div>
                    </div>

                    {qty === 0 ? (
                      <button onClick={() => handleToggleService(item.id, true)} className="px-4 py-2 bg-primary text-primary-foreground font-bold rounded-xl shadow-sm hover:bg-primary/90 transition-colors">
                        Add
                      </button>
                    ) : (
                      <div className="flex items-center gap-3 bg-background border border-border rounded-xl p-1">
                        <button aria-label={`Remove one ${item.name}`} onClick={() => handleToggleService(item.id, false)} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted font-bold text-lg">-</button>
                        <span className="font-black w-4 text-center">{qty}</span>
                        <button aria-label={`Add one ${item.name}`} onClick={() => handleToggleService(item.id, true)} className="w-8 h-8 rounded-lg flex items-center justify-center hover:bg-muted font-bold text-lg">+</button>
                      </div>
                    )}
                  </div>
                );
                })}
              </div>
            )}

            {selectedServices.length > 0 && (
              <button
                onClick={() => setStep(2)}
                className="w-full mt-8 h-14 bg-primary text-primary-foreground font-black text-lg rounded-2xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2"
              >
                Continue <ChevronRight className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>
      ) : (
        <div className="animate-in fade-in slide-in-from-right-4 duration-300 max-w-xl mx-auto">
          <button onClick={() => setStep(1)} className="text-sm font-bold text-muted-foreground hover:text-foreground mb-6 transition-colors">
            ← Back to Services
          </button>

          <div className="bg-card border border-border rounded-3xl p-6 md:p-8 shadow-sm">
            <h2 className="text-2xl font-display font-bold mb-6">Pickup and return</h2>

            <div className="mb-6">
              <LocationInput label="Pickup address" value={address} onChange={setAddress} />
              <label className="mt-4 flex items-center gap-2 text-sm font-medium">
                <input type="checkbox" checked={sameReturnAddress} onChange={event => setSameReturnAddress(event.target.checked)} />
                Return to the pickup address
              </label>
              {!sameReturnAddress && <div className="mt-4">
                <LocationInput label="Return address" value={returnLocation} onChange={setReturnLocation} />
              </div>}
            </div>

            <div className="bg-muted p-5 rounded-2xl border border-border mb-8">
              <h3 className="font-bold mb-3 flex items-center gap-2">Order Summary</h3>
              {selectedServices.map(s => {
                const item = items.find(i => i.id === s.id);
                return (
                  <div key={s.id} className="flex justify-between font-medium text-sm mb-2">
                    <span>{s.quantity}x {item?.name}</span>
                    <span>${((item?.price || 0) * s.quantity).toFixed(2)}</span>
                  </div>
                );
              })}
              <div className="flex justify-between font-medium text-sm text-muted-foreground mt-4 pt-4 border-t border-border/50">
                <span>Pickup/Delivery Fee</span>
                <span>${selectedProvider.deliveryFee.toFixed(2)}</span>
              </div>
              <div className="flex justify-between font-black text-lg mt-2">
                <span>Total</span>
                <span>${(selectedServices.reduce((acc, s) => acc + (items.find(i => i.id === s.id)?.price || 0) * s.quantity, 0) + selectedProvider.deliveryFee).toFixed(2)}</span>
              </div>
            </div>

            <div className="mb-4">
              <ContextualDisclosure kind="checkout" serviceTotal={serviceTotal} />
            </div>

            <button
              onClick={handleSubmit}
              disabled={createOrder.isPending || !address.address.trim() || !returnAddress.address.trim()}
              className="w-full h-14 bg-primary text-primary-foreground font-black text-lg rounded-2xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2"
            >
              {createOrder.isPending ? 'Requesting...' : 'Request Pickup'}
            </button>
          </div>
        </div>
      )}
    </div>
    </>
  );
}
