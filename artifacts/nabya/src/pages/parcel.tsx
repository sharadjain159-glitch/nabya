import { Link } from 'wouter';
import { findParcelOffering } from '@/lib/catalog-workflows';
import { ConversionServiceView } from '@/lib/conversions';
import React, { useState } from 'react';
import { getListOrdersQueryKey, useGetBootstrap, useCreateOrder, MarketplaceProvider } from '@workspace/api-client-react';
import { Package, ChevronRight, CheckCircle2, Box, Truck, MapPin } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';
import { openCheckoutWindow, checkoutWithSameTabFallback } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

export default function ParcelPage() {
  const { data: bootstrap, isLoading, isError, error, refetch } = useGetBootstrap();
  const createOrder = useCreateOrder();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [pickupLocation, setPickupLocation] = useState<LocationValue>(() => emptyLocation());
  const [deliveryLocation, setDeliveryLocation] = useState<LocationValue>(() => emptyLocation());
  const [size, setSize] = useState('small');
  const [description, setDescription] = useState('');
  const [step, setStep] = useState(1);
  const [providerId, setProviderId] = useState('');
  if (isError) return <div role="alert" className="p-8 text-center text-destructive">We couldn’t load parcel services. {error instanceof Error ? error.message : 'Please try again.'}<button type="button" onClick={() => void refetch()} className="ml-3 underline">Try again</button></div>;

  const providers = bootstrap?.marketplaceProviders.filter(provider => provider.paymentSetupReady !== false) || [];
  const parcelProviders = providers.filter(p => p.kind === 'parcel');
  const parcelProvider = parcelProviders.find(p => p.id === providerId) || parcelProviders[0];
  const parcelItems = bootstrap?.marketplaceItems?.filter(item => item.kind === 'parcel' && item.providerId === parcelProvider?.id) || [];

  const sizes = [
    { id: 'small', name: 'Small', desc: 'Fits in a shoebox', icon: Box },
    { id: 'medium', name: 'Medium', desc: 'Fits in a backpack', icon: Package },
    { id: 'large', name: 'Large', desc: 'Fits in a car trunk', icon: Truck },
  ];

  const selectedSizeInfo = sizes.find(s => s.id === size);
  const selectedParcelItem = findParcelOffering(parcelItems, size);
  const estimate = (selectedParcelItem?.price ?? 0) + (parcelProvider?.deliveryFee || 0);


  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (step === 1) {
      if (!pickupLocation.address || !deliveryLocation.address) {
        toast({ title: 'Addresses required', variant: 'destructive' });
        return;
      }
      setStep(2);
      return;
    }

    if (!parcelProvider || !selectedParcelItem) {
      toast({ title: 'Parcel service unavailable', variant: 'destructive' });
      return;
    }

    const checkoutWindow = openCheckoutWindow();
    createOrder.mutate({
      data: {
        kind: 'parcel',
        providerId: parcelProvider.id,
        providerName: parcelProvider.name,
        items: [{ id: selectedParcelItem.id, name: selectedParcelItem.name, price: selectedParcelItem.price, quantity: 1 }],
        address: deliveryLocation.address,
        pickupAddress: pickupLocation.address,
        deliveryAddress: deliveryLocation.address,
        locations: [
          { locationType: 'sender_pickup', ...pickupLocation },
          { locationType: 'recipient_delivery', ...deliveryLocation },
        ],
        deliveryFee: parcelProvider.deliveryFee,
        description,
        parcelSize: size
      }
    }, {
       onSuccess: async (order) => {
         try {
         await checkoutWithSameTabFallback('order', order.id, checkoutWindow);
        await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
         toast({ title: 'Continue to secure Checkout', description: 'Your courier request draft is ready for payment.' });
         } catch (err) {
           toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
         }
      },
      onError: (err) => { checkoutWindow?.close(); toast({ title: 'Failed to request courier', description: String(err), variant: 'destructive' }); }
    });
  };

  if (isLoading) return <div className="p-8 text-center animate-pulse">Loading...</div>;

  return (
    <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
      <ConversionServiceView service="parcel" />
      <div className="mb-10 text-center md:text-left">
        <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-blue-100 text-blue-700 mb-6 shadow-sm">
          <Package className="w-8 h-8" />
        </div>
        <h1 className="text-4xl md:text-5xl font-display font-black tracking-tight mb-3">Send a Parcel</h1>
        <p className="text-lg text-muted-foreground font-medium max-w-xl">Reliable local couriers to deliver your items safely across the city.</p>
      </div>

      <details className="mb-6 text-sm text-muted-foreground"><summary className="cursor-pointer font-medium">About this service</summary><div className="flex items-start gap-3 py-3">
        <Truck className="w-5 h-5 flex-shrink-0" />
        NABYA operates as a technology platform. Deliveries are fulfilled by independent courier partners.
      </div></details>

      {!parcelProvider ? (
        <div className="text-center py-20 bg-card rounded-3xl border border-border border-dashed flex flex-col items-center justify-center">
          <Package className="w-12 h-12 text-muted-foreground mb-4" />
          <h3 className="text-xl font-bold font-display">Parcel Service Unavailable</h3>
          <p className="text-muted-foreground font-medium mt-2">No parcel service is currently ready to accept bookings. Please check again later.</p>
          <div className="mt-6 flex flex-wrap justify-center gap-3">
            <Link href="/" className="rounded-xl bg-primary px-5 py-3 font-semibold text-primary-foreground">Explore other services</Link>
            <Link href="/join" className="rounded-xl border border-border px-5 py-3 font-semibold">Become a partner</Link>
          </div>
        </div>
      ) : (
        <form onSubmit={handleSubmit} className="bg-card border border-border rounded-3xl p-6 md:p-8 shadow-sm">
        {step === 1 ? (
          <div className="flex flex-col gap-6 animate-in fade-in slide-in-from-right-4 duration-300">
            <h2 className="text-2xl font-bold font-display flex items-center gap-2">Where to?</h2>
            {parcelProviders.length > 1 && (
              <label className="text-sm font-bold">
                Parcel service
                <select
                  value={parcelProvider?.id || ''}
                  onChange={e => setProviderId(e.target.value)}
                  className="mt-2 w-full rounded-xl border border-border bg-background px-4 py-3 font-medium"
                >
                  {parcelProviders.map(provider => (
                    <option key={provider.id} value={provider.id}>{provider.name}</option>
                  ))}
                </select>
              </label>
            )}

            <div className="relative flex flex-col gap-4">
              <div className="absolute left-6 top-6 bottom-6 w-0.5 bg-border z-0" />

              <div className="relative z-10 bg-background border border-border rounded-2xl p-4 flex items-center gap-4 focus-within:ring-2 focus-within:ring-primary focus-within:border-transparent transition-all shadow-sm">
                <div className="w-4 h-4 rounded-full bg-foreground border-[3px] border-card flex-shrink-0" />
                <LocationInput label="Pickup address" value={pickupLocation} onChange={setPickupLocation} placeholder="Pickup address" />
              </div>

              <div className="relative z-10 bg-background border border-border rounded-2xl p-4 flex items-center gap-4 focus-within:ring-2 focus-within:ring-primary focus-within:border-transparent transition-all shadow-sm">
                <div className="w-4 h-4 bg-primary border-[3px] border-card flex-shrink-0" />
                <LocationInput label="Delivery address" value={deliveryLocation} onChange={setDeliveryLocation} placeholder="Delivery address" />
              </div>
            </div>

            <button type="submit" className="mt-4 w-full h-14 bg-primary text-primary-foreground font-black text-lg rounded-2xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2">
              Continue <ChevronRight className="w-5 h-5" />
            </button>
          </div>
        ) : (
          <div className="flex flex-col gap-6 animate-in fade-in slide-in-from-right-4 duration-300">
            <div className="flex items-center justify-between mb-2">
              <h2 className="text-2xl font-bold font-display">Package Details</h2>
              <button type="button" onClick={() => setStep(1)} className="text-sm font-bold text-muted-foreground hover:text-foreground">Edit route</button>
            </div>

            <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
              {sizes.map(s => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => setSize(s.id)}
                  aria-pressed={size === s.id}
                  disabled={!findParcelOffering(parcelItems, s.id)}
                  className={`flex flex-col items-center text-center p-4 rounded-2xl border-2 transition-all ${size === s.id ? 'border-primary bg-primary/5 shadow-sm scale-[1.02]' : 'border-border bg-background hover:border-border/80'}`}
                >
                  <s.icon className={`w-8 h-8 mb-3 ${size === s.id ? 'text-primary' : 'text-muted-foreground'}`} />
                  <div className="font-bold text-base mb-1">{s.name}</div>
                  <div className="text-xs text-muted-foreground font-medium mb-3">{s.desc}</div>
                  <div className="mt-auto font-black text-lg">{findParcelOffering(parcelItems, s.id) ? `$${findParcelOffering(parcelItems, s.id)!.price.toFixed(2)}` : 'Unavailable'}</div>
                </button>
              ))}
            </div>

            <div className="mt-2">
              <label className="block text-sm font-bold mb-2">What are you sending? (Optional)</label>
              <textarea
                placeholder="e.g. A pair of keys, documents, fragile gift..."
                maxLength={2000}
                value={description}
                onChange={e => setDescription(e.target.value)}
                className="w-full bg-background border border-border rounded-xl p-4 focus:outline-none focus:ring-2 focus:ring-primary min-h-[100px] resize-none font-medium"
              />
            </div>

            <div className="bg-primary/5 border border-primary/20 rounded-2xl p-5 mt-2">
              <div className="flex justify-between items-center mb-2">
                <span className="font-bold text-muted-foreground">Estimated Cost</span>
                <span className="text-2xl font-black text-primary">${estimate.toFixed(2)}</span>
              </div>
              <p className="text-xs font-medium text-muted-foreground flex items-center gap-1">
                <CheckCircle2 className="w-3 h-3 text-primary" /> Courier availability is checked at Checkout. Acceptance is confirmed before pickup.
              </p>
            </div>

            <ContextualDisclosure kind="checkout" serviceTotal={estimate} />

            <button
              type="submit"
              disabled={createOrder.isPending || !selectedParcelItem}
              className="w-full h-14 bg-primary text-primary-foreground font-black text-lg rounded-2xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2"
            >
              {createOrder.isPending ? 'Requesting...' : 'Request Courier'}
            </button>
          </div>
        )}
      </form>
      )}
    </div>
  );
}