import { PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { ratingLabel } from '@/lib/catalog-workflows';
import { ConversionServiceView } from '@/lib/conversions';
import React, { useState } from 'react';
import { getListOrdersQueryKey, useGetBootstrap, useCreateOrder } from '@workspace/api-client-react';
import { useAppContext } from '@/lib/app-context';
import { Star, Clock, ChevronLeft, Plus, Minus, ShoppingBag, MapPin, Pill, ShieldAlert } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';

import { CatalogEmptyState } from '@/components/catalog-empty-state';
import { openCheckoutWindow, checkoutWithSameTabFallback } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

export default function PharmacyPage() {
  const { data: bootstrap, isLoading, isError, error, refetch, isFetching } = useGetBootstrap();
  const [selectedPharmacy, setSelectedPharmacy] = useState<string | null>(null);
  const { cart, addToCart, removeFromCart, clearCart } = useAppContext();
  const queryClient = useQueryClient();
  const [isCartOpen, setIsCartOpen] = useState(false);
  const [address, setAddress] = useState<LocationValue>(() => emptyLocation());
  const { toast } = useToast();

  const createOrder = useCreateOrder();

  if (isLoading) return <PageLoading label="Loading pharmacies…" />;
  if (isError) return <WorkspaceFailure title="We couldn’t load pharmacy providers." error={error} retry={() => void refetch()} label="Retry services" busy={isFetching} />;

  const pharmacies = bootstrap?.pharmacies.filter(provider => provider.paymentSetupReady !== false) ?? [];
  const pharmacy = pharmacies.find(p => p.id === selectedPharmacy);
  const products = bootstrap?.products.filter(p => p.pharmacyId === selectedPharmacy) ?? [];

  const cartTotal = cart.items.reduce((acc, item) => acc + (item.price * item.quantity), 0);
  const cartPharmacy = pharmacies.find(p => p.id === cart.providerId);
  const deliveryFee = cartPharmacy?.deliveryFee || 0;
  const total = cartTotal + deliveryFee;
  const cartIsOtcEligible = cart.kind !== 'pharmacy' ||
    cart.items.every((item) => item.otc === true);

  const handleAddToCart = (item: NonNullable<typeof products>[number]) => {
    if (item.otc !== true) {
      toast({
        title: 'Unavailable in OTC checkout',
        description: 'Prescription-required and unclassified products cannot be requested through NABYA’s OTC marketplace.',
        variant: 'destructive',
      });
      return;
    }
    if (!pharmacy) return;
    addToCart(item, pharmacy.id, pharmacy.name, 'pharmacy');
  };

  const handleCheckout = () => {
    if (!cart.providerId || !cart.providerName) return;
    if (!cartPharmacy?.open) { toast({title:'Pharmacy is closed',description:'Choose an open pharmacy before checkout.',variant:'destructive'}); return; }
    if (!address.address.trim()) {
      toast({ title: 'Delivery address required', description: 'Enter an Australian delivery address.', variant: 'destructive' });
      return;
    }
    if (!cartIsOtcEligible) {
      toast({
        title: 'OTC checkout blocked',
        description: 'Remove any prescription-required or unclassified product before submitting this request.',
        variant: 'destructive',
      });
      return;
    }

    const checkoutWindow = openCheckoutWindow();
    createOrder.mutate({
      data: {
        kind: 'pharmacy',
        providerId: cart.providerId,
        providerName: cart.providerName,
        items: cart.items.map(i => ({ id: i.id, name: i.name, price: i.price, quantity: i.quantity })),
        address: address.address,
        deliveryAddress: address.address,
        locations: [{ locationType: 'customer_delivery', ...address }],
        deliveryFee,
      }
    }, {
       onSuccess: async (order) => {
         try {
         await checkoutWithSameTabFallback('order', order.id, checkoutWindow);
        await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
        clearCart();
        setIsCartOpen(false);
         toast({ title: 'Continue to secure Checkout', description: 'Your request draft is ready for payment.' });
         } catch (err) {
           toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
         }
      },
      onError: (err) => {
        checkoutWindow?.close();
        toast({ title: 'Failed to submit request', description: String(err), variant: 'destructive' });
      }
    });
  };

  return (
    <>
    <ConversionServiceView service="pharmacy" />
    <div className="product-surface flex flex-col min-h-screen pb-24 md:pb-0 bg-[#F9FBF9] dark:bg-background">
      {/* Legal Notice */}
      <div className="bg-secondary/30 border-b border-secondary p-3 text-center text-xs font-medium text-secondary-foreground flex items-center justify-center gap-2">
        <ShieldAlert className="w-4 h-4" />
        NABYA is an intermediary technology marketplace—not a pharmacy, pharmacist, prescriber or dispensing service. NABYA does not approve products or make clinical decisions.
      </div>

      {!selectedPharmacy ? (
        <div className="product-surface container mx-auto max-w-6xl px-4 py-8">
          <h1 className="text-4xl font-display font-black tracking-tight mb-2 text-[#1B4332] dark:text-foreground">OTC & Pharmacy Essentials</h1>
          <p className="text-muted-foreground font-medium mb-8">Request eligible over-the-counter and non-prescription products from independent pharmacies.</p>



          {pharmacies.length === 0 ? (
            <CatalogEmptyState
              title="No pharmacy providers are available right now"
              description="There are currently no approved, available pharmacies with customer-visible OTC or non-prescription products. Please check back later."
            />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {pharmacies.map((pharm) => (
              <button type="button"
                key={pharm.id}
                onClick={() => setSelectedPharmacy(pharm.id)}
                className="group text-left cursor-pointer flex flex-col p-6 gap-4 bg-card rounded-3xl border border-border shadow-sm hover:shadow-xl transition-all hover:-translate-y-1 relative overflow-hidden"
              >


                <div className="w-12 h-12 rounded-xl bg-secondary/10 text-secondary-foreground flex items-center justify-center mb-2">
                  <Pill className="w-6 h-6" />
                </div>

                <div>
                  <h3 className="text-2xl font-bold font-display group-hover:text-secondary-foreground transition-colors">{pharm.name}</h3>
                  <div className="flex items-center gap-3 mt-2 text-sm font-medium text-muted-foreground">
                    <span className="flex items-center gap-1"><Star className="w-4 h-4 text-accent fill-accent" /> {ratingLabel(pharm.rating)}</span>
                    <span className="flex items-center gap-1"><Clock className="w-4 h-4" /> {pharm.deliveryTime}</span>
                  </div>
                </div>

                <div className="mt-auto pt-4 flex flex-wrap gap-2 text-xs font-medium">
                  {pharm.categories.slice(0,3).map(cat => (
                    <span key={cat} className="bg-secondary/10 text-secondary-foreground px-2 py-1 rounded-md">{cat}</span>
                  ))}
                </div>

                <div className="absolute bottom-6 right-6 font-bold text-sm text-secondary-foreground group-hover:translate-x-1 transition-transform">
                  Shop &rarr;
                </div>
              </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col">
          {/* Pharmacy Header */}
          <div className="bg-[#1B4332] text-white pt-6 pb-12 px-4 relative overflow-hidden">
            <div className="absolute top-0 right-0 w-64 h-64 bg-white/5 rounded-full blur-[50px]" />
            <button
              aria-label="Back to pharmacies" onClick={() => setSelectedPharmacy(null)}
              className="w-10 h-10 bg-white/10 hover:bg-white/20 backdrop-blur-md rounded-full flex items-center justify-center text-white transition-colors border border-white/20 mb-6"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>

            <div className="product-surface container mx-auto max-w-4xl relative z-10">
              <h1 className="text-4xl md:text-5xl font-display font-black text-white mb-4">{pharmacy?.name}</h1>
              <div className="flex flex-wrap items-center gap-4 text-white/90 font-medium">
                <span className="flex items-center gap-1 bg-white/10 px-3 py-1.5 rounded-lg border border-white/10">
                  <Star className="w-4 h-4 text-accent fill-accent" /> {ratingLabel(pharmacy?.rating)}
                </span>
                <span className="flex items-center gap-1 bg-white/10 px-3 py-1.5 rounded-lg border border-white/10">
                  <Clock className="w-4 h-4" /> {pharmacy?.deliveryTime}
                </span>
                <span className="bg-white/10 px-3 py-1.5 rounded-lg border border-white/10">
                  ${pharmacy?.deliveryFee.toFixed(2)} delivery
                </span>
              </div>
            </div>
          </div>

          <div className="product-surface container mx-auto max-w-4xl px-4 -mt-8 relative z-20">
            <div className="bg-card border border-border shadow-lg rounded-3xl p-6">
              <h2 className="text-xl font-display font-bold mb-6 flex items-center gap-2">
                Available Products
              </h2>

              {products.length === 0 ? (
                <CatalogEmptyState
                  title="No eligible products are listed right now"
                  description={`${pharmacy?.name ?? 'This pharmacy'} is available, but does not currently have customer-visible OTC or non-prescription products.`}
                />
              ) : (
                <div className="flex flex-col divide-y divide-border">
                  {products.map((item) => (
                  <div key={item.id} className="flex gap-4 py-6 first:pt-0 last:pb-0">
                    <div className="flex-1">
                      <div className="flex items-center gap-2 mb-1">
                        <h4 className="font-bold text-lg">{item.name}</h4>
                        {item.otc !== true && <span className="bg-destructive/10 text-destructive text-[10px] font-bold uppercase px-2 py-0.5 rounded-full">Unavailable in OTC checkout</span>}
                      </div>
                      <p className="text-muted-foreground text-sm leading-relaxed mb-3 max-w-lg">{item.description}</p>
                      <span className="bg-muted text-muted-foreground text-xs font-medium px-2 py-1 rounded-md">{item.category}</span>
                    </div>

                    <div className="flex flex-col items-end justify-between min-w-[80px]">
                      <span className="font-bold text-lg text-foreground">${item.price.toFixed(2)}</span>
                      <button
                        onClick={() => handleAddToCart(item)}
                        disabled={!pharmacy?.open || item.otc !== true}
                        className="h-10 px-4 rounded-xl bg-secondary text-secondary-foreground font-bold shadow-sm hover:bg-secondary/90 transition-all disabled:opacity-50 flex items-center gap-1"
                      >
                        Add
                      </button>
                    </div>
                  </div>
                  ))}
                </div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Floating Cart Button */}
      {cart.items.length > 0 && cart.kind === 'pharmacy' && !isCartOpen && (
        <div className="fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-50 w-full max-w-md px-4">
          <button
            onClick={() => setIsCartOpen(true)}
            className="w-full bg-[#1B4332] text-white p-4 rounded-2xl shadow-xl flex items-center justify-between font-bold hover:bg-[#1B4332]/90 transition-all hover:-translate-y-1 active:scale-[0.98]"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-white/20 flex items-center justify-center">
                {cart.items.reduce((a, c) => a + c.quantity, 0)}
              </div>
              <span>Review Request</span>
            </div>
            <span>${cartTotal.toFixed(2)}</span>
          </button>
        </div>
      )}

      {/* Cart Modal */}
      <Dialog open={isCartOpen} onOpenChange={setIsCartOpen}>
        <DialogContent aria-describedby={undefined} className="flex w-[calc(100%-1rem)] max-w-md max-h-[calc(100dvh-1rem)] flex-col gap-0 overflow-hidden rounded-2xl p-0">
            <div className="shrink-0 p-4 pr-12 sm:p-6 sm:pr-12 border-b border-border bg-secondary/10">
              <DialogTitle className="text-2xl font-display font-bold text-[#1B4332] dark:text-foreground">Review Request</DialogTitle>

            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-4 sm:p-6 flex flex-col gap-6">
              <div className="bg-secondary/20 p-4 rounded-xl text-sm text-secondary-foreground font-medium flex gap-3">
                <ShieldAlert className="w-5 h-5 shrink-0 mt-0.5" />
                <p>This request is limited to eligible OTC and non-prescription products. The independent pharmacy decides whether products may be supplied; NABYA does not approve, prescribe, dispense or make clinical decisions.</p>
              </div>

              <div>
                <div className="flex flex-col gap-4">
                  {cart.items.map((item) => (
                    <div key={item.id} className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="flex items-center gap-2 bg-muted rounded-full px-2 py-1">
                          <button aria-label={`Decrease ${item.name} quantity`} onClick={() => removeFromCart(item.id)} className="text-muted-foreground hover:text-foreground"><Minus className="w-4 h-4" /></button>
                          <span className="font-bold text-sm w-4 text-center">{item.quantity}</span>
                           <button onClick={() => addToCart(item, cart.providerId!, cart.providerName!, 'pharmacy')} disabled={!cartPharmacy?.open || item.otc !== true} aria-label={`Increase ${item.name} quantity`} className="text-muted-foreground hover:text-foreground disabled:opacity-40"><Plus className="w-4 h-4" /></button>
                        </div>
                        <span className="font-medium">{item.name}</span>
                      </div>
                      <span className="font-bold">${(item.price * item.quantity).toFixed(2)}</span>
                    </div>
                  ))}
                </div>
              </div>

              <div className="border-t border-border pt-6">
                <LocationInput label="Delivery address" value={address} onChange={setAddress} />
              </div>

              <div className="border-t border-border pt-6 flex flex-col gap-2">
                <div className="flex justify-between text-sm font-medium text-muted-foreground">
                  <span>Subtotal</span>
                  <span>${cartTotal.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-sm font-medium text-muted-foreground">
                  <span>Delivery Fee</span>
                  <span>${deliveryFee.toFixed(2)}</span>
                </div>
                <div className="flex justify-between text-xl font-display font-black mt-2">
                  <span>Estimated service total</span>
                  <span className="text-foreground">${total.toFixed(2)}</span>
                </div>
              </div>
              <div className="mb-4">
                <ContextualDisclosure kind="pharmacy" serviceTotal={total} />
              </div>
            </div>

            <div className="shrink-0 p-4 sm:p-6 bg-card border-t border-border">
              <button
                onClick={handleCheckout}
                disabled={createOrder.isPending || cart.items.length === 0 || !cartIsOtcEligible || !cartPharmacy?.open}
                className="w-full h-14 bg-[#1B4332] text-white font-bold rounded-2xl shadow-md hover:bg-[#1B4332]/90 transition-all active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none"
              >
                {createOrder.isPending ? 'Submitting...' : 'Submit Request'}
              </button>
            </div>
        </DialogContent>
      </Dialog>
    </div>
    </>
  );
}
