import { Dialog, DialogContent, DialogTitle } from '@/components/ui/dialog';
import { PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { canAddRetailItem, retailCartError } from '@/lib/order-limits';
import { CatalogImage } from '@/components/catalog-image';
import { ratingLabel } from '@/lib/catalog-workflows';
import { ConversionServiceView } from '@/lib/conversions';
import React, { useEffect, useRef, useState } from 'react';
import { useGetBootstrap, useCreateOrder } from '@workspace/api-client-react';
import { useAppContext } from '@/lib/app-context';
import { Star, Clock, ChevronLeft, Plus, Minus, ShoppingBag, MapPin } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { getListOrdersQueryKey } from '@workspace/api-client-react';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';
import { CatalogEmptyState } from '@/components/catalog-empty-state';
import { redirectToCheckout } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

export default function FoodPage() {
  const { data: bootstrap, isLoading, isError, error, refetch, isFetching } = useGetBootstrap();
  const [selectedRestaurant, setSelectedRestaurant] = useState<string | null>(() => new URLSearchParams(window.location.search).get('restaurant'));
  const { cart, addToCart, removeFromCart, clearCart } = useAppContext();
  const [isCartOpen, setIsCartOpen] = useState(false);
  const cartButtonRef = useRef<HTMLButtonElement>(null);
  const [address, setAddress] = useState<LocationValue>(() => emptyLocation());
  const [pendingOrder, setPendingOrder] = useState<{ id: string; signature: string } | null>(null);
  const [checkoutFallback, setCheckoutFallback] = useState<string | null>(null);
  const [checkoutPending, setCheckoutPending] = useState(false);
  const { toast } = useToast();
  const queryClient = useQueryClient();

  const createOrder = useCreateOrder();

  useEffect(() => {
    if (bootstrap && selectedRestaurant && !bootstrap.restaurants.some(provider => provider.id === selectedRestaurant && provider.paymentSetupReady !== false)) setSelectedRestaurant(null);
  }, [bootstrap, selectedRestaurant]);

  if (isLoading) return <PageLoading label="Loading food providers…" />;
  if (isError) return <WorkspaceFailure title="We couldn’t load food providers." error={error} retry={() => void refetch()} label="Retry services" busy={isFetching} />;

  const restaurants = bootstrap?.restaurants.filter(provider => provider.paymentSetupReady !== false) ?? [];
  const restaurant = restaurants.find(r => r.id === selectedRestaurant);
  const menu = bootstrap?.menu.filter(m => m.restaurantId === selectedRestaurant) ?? [];

  const cartTotal = cart.items.reduce((acc, item) => acc + (item.price * item.quantity), 0);
  const cartRestaurant = restaurants.find(r => r.id === cart.providerId);
  const deliveryFee = cartRestaurant?.deliveryFee || 0;
  const total = cartTotal + deliveryFee;

  const startCheckout = async (orderId: string, checkoutWindow: Window | null) => {
    setCheckoutPending(true);
    try {
      const url = await redirectToCheckout('order', orderId, checkoutWindow);
      setCheckoutFallback(url);
      await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
      clearCart();
      setPendingOrder(null);
      setIsCartOpen(false);
      toast({ title: 'Continue to secure Checkout', description: 'Your order draft is ready for payment.' });
    } catch (err) {
      toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
    } finally {
      setCheckoutPending(false);
    }
  };

  const handleCheckout = () => {
    if (!cart.providerId || !cart.providerName) return;
    if (!cartRestaurant?.open) { toast({title:'Provider is closed',description:'Choose an open provider before checkout.',variant:'destructive'}); return; }
    const limitError = retailCartError('food', cart.items, deliveryFee);
    if (limitError) { toast({title:'Order limit',description:limitError,variant:'destructive'}); return; }
    if (!address.address.trim()) {
      toast({ title: 'Delivery address required', description: 'Enter an Australian delivery address.', variant: 'destructive' });
      return;
    }

    // Preserve this draft on retry rather than creating another order.
    const signature = JSON.stringify({
      providerId: cart.providerId,
      items: cart.items.map(({ id, quantity }) => ({ id, quantity })),
      address,
    });
    const checkoutWindow = window.open('about:blank', '_blank');
    setCheckoutFallback(null);
    if (pendingOrder?.signature === signature) {
      void startCheckout(pendingOrder.id, checkoutWindow);
      return;
    }
    createOrder.mutate({
      data: {
        kind: 'food',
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
        setPendingOrder({ id: order.id, signature });
        await startCheckout(order.id, checkoutWindow);
      },
      onError: (err) => {
        checkoutWindow?.close();
        toast({ title: 'Failed to place order', description: String(err), variant: 'destructive' });
      }
    });
  };

  return (
    <div className="product-surface flex flex-col min-h-screen pb-24 md:pb-0">
      <ConversionServiceView service="food" />
      {checkoutFallback && (
        <div role="status" className="product-surface container mx-auto max-w-6xl px-4 py-3">
          Secure Checkout is ready. If a new tab didn’t open,{' '}
          <a href={checkoutFallback} target="_blank" rel="noopener noreferrer" className="font-bold underline">
            open Stripe Checkout
          </a>.
        </div>
      )}
      {!selectedRestaurant ? (
        <div className="product-surface container mx-auto max-w-6xl px-4 py-8">
          <h1 className="text-4xl font-display font-black tracking-tight mb-2">Food Delivery</h1>
          <p className="text-muted-foreground font-medium mb-8">Local favorites, delivered to your door.</p>

          {restaurants.length === 0 ? (
            <CatalogEmptyState
              title="No food providers are available right now"
              description="There are currently no approved, available restaurants with customer-visible menus. Please check back later."
            />
          ) : (
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6">
              {restaurants.map((restaurant) => (
              <button type="button"
                key={restaurant.id}
                onClick={() => setSelectedRestaurant(restaurant.id)}
                className="catalog-provider group cursor-pointer flex flex-col gap-4 bg-card rounded-3xl border border-border overflow-hidden hover:shadow-xl transition-all hover:-translate-y-1"
              >
                <div className="catalog-media w-full aspect-[16/10] relative">
                  <CatalogImage src={restaurant.image} alt={restaurant.name} className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500" />


                </div>
                <div className="p-5 pt-2">
                  <h3 className="text-xl font-bold font-display group-hover:text-primary transition-colors">{restaurant.name}</h3>
                  <div className="mt-2 flex flex-wrap gap-3 text-xs text-muted-foreground"><span>{ratingLabel(restaurant.rating)}</span><span>{restaurant.deliveryTime}</span></div>
                  <p className="text-muted-foreground text-sm font-medium mt-1 truncate">{restaurant.categories.join(" • ")}</p>
                  <div className="flex items-center gap-2 mt-4 text-sm font-medium">
                    <span className="bg-muted text-muted-foreground px-2 py-1 rounded-md border border-border/50">${restaurant.deliveryFee.toFixed(2)} delivery</span>
                    {!restaurant.open && <span className="bg-destructive/10 text-destructive px-2 py-1 rounded-md">Closed</span>}
                  </div>
                </div>
              </button>
              ))}
            </div>
          )}
        </div>
      ) : (
        <div className="flex flex-col">
          {/* Restaurant Header */}
          <div className="relative h-64 md:h-80 w-full">
            <CatalogImage src={restaurant?.image} alt={restaurant?.name ?? "Provider"} className="w-full h-full object-cover" />
            <div className="absolute inset-0 bg-gradient-to-t from-black/80 via-black/40 to-black/10" />
            <button
              aria-label="Back to food providers" onClick={() => setSelectedRestaurant(null)}
              className="absolute top-4 left-4 w-10 h-10 bg-background/20 hover:bg-background/40 backdrop-blur-md rounded-full flex items-center justify-center text-white transition-colors border border-white/20"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>

            <div className="absolute bottom-0 left-0 w-full p-6 container mx-auto max-w-4xl">
              <h1 className="text-4xl md:text-5xl font-display font-black text-white">{restaurant?.name}</h1>
              <div className="flex items-center gap-4 mt-3 text-white/90 font-medium">
                <span className="flex items-center gap-1 bg-white/20 backdrop-blur-md px-2.5 py-1 rounded-lg">
                  <Star className="w-4 h-4 text-accent fill-accent" /> {ratingLabel(restaurant?.rating)}
                </span>
                <span className="flex items-center gap-1 bg-white/20 backdrop-blur-md px-2.5 py-1 rounded-lg">
                  <Clock className="w-4 h-4" /> {restaurant?.deliveryTime}
                </span>
                <span>{restaurant?.categories.join(" • ")}</span>
              </div>
            </div>
          </div>

          <div className="product-surface container mx-auto max-w-4xl px-4 py-8 relative">
            {menu.length === 0 ? (
              <CatalogEmptyState
                title="No menu items are listed right now"
                description={`${restaurant?.name ?? 'This restaurant'} is available, but does not currently have a customer-visible menu.`}
              />
            ) : (
              <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                {menu.map((item) => (
                <div key={item.id} className="flex gap-4 p-4 bg-card border border-border rounded-2xl shadow-sm hover:shadow-md transition-shadow">
                  <div className="flex-1 flex flex-col justify-between">
                    <div>
                      <h4 className="font-bold text-lg leading-tight">{item.name}</h4>
                      <p className="text-muted-foreground text-sm mt-1 line-clamp-2">{item.description}</p>
                    </div>
                    <div className="flex items-center justify-between mt-4">
                      <span className="font-bold text-primary">${item.price.toFixed(2)}</span>
                      <button
                        onClick={() => addToCart(item, restaurant!.id, restaurant!.name, 'food')}
                        disabled={!restaurant?.open || !canAddRetailItem('food', cart.providerId === restaurant?.id ? cart.items : [], item, restaurant?.deliveryFee)} aria-label={`Add ${item.name}`}
                        className="w-8 h-8 rounded-full bg-primary/10 text-primary flex items-center justify-center hover:bg-primary hover:text-white transition-colors disabled:opacity-50"
                      >
                        <Plus className="w-5 h-5" />
                      </button>
                    </div>
                  </div>
                  <div className="w-24 h-24 rounded-xl overflow-hidden shrink-0 bg-muted">
                    <CatalogImage src={item.image} alt={item.name} className="w-full h-full object-cover" />
                  </div>
                </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Floating Cart Button */}
      {cart.items.length > 0 && cart.kind === 'food' && !isCartOpen && (
        <div className="fixed bottom-20 md:bottom-6 left-1/2 -translate-x-1/2 z-50 w-full max-w-md px-4">
          <button
            ref={cartButtonRef}
            onClick={() => setIsCartOpen(true)}
            className="w-full bg-primary text-primary-foreground p-4 rounded-2xl shadow-xl flex items-center justify-between font-bold hover:bg-primary/90 transition-all hover:-translate-y-1 active:scale-[0.98]"
          >
            <div className="flex items-center gap-3">
              <div className="w-8 h-8 rounded-full bg-black/20 flex items-center justify-center">
                {cart.items.reduce((a, c) => a + c.quantity, 0)}
              </div>
              <span>View Cart</span>
            </div>
            <span>${cartTotal.toFixed(2)}</span>
          </button>
        </div>
      )}

      {/* Cart Modal */}
      {isCartOpen && (
        <Dialog open={isCartOpen} onOpenChange={setIsCartOpen}>
          <DialogContent aria-describedby={undefined} onCloseAutoFocus={event => { event.preventDefault(); cartButtonRef.current?.focus(); }} className="product-surface flex w-[calc(100%-1rem)] max-w-md max-h-[calc(100dvh-1rem)] flex-col gap-0 overflow-hidden rounded-xl p-0">
            <div className="shrink-0 p-5 pr-12 border-b border-border">
              <DialogTitle className="text-xl font-display font-semibold">Your Order</DialogTitle>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto p-5 flex flex-col gap-5">
              <div>
                <h3 className="text-sm font-bold uppercase tracking-wider text-muted-foreground mb-4">Items from {cart.providerName}</h3>
                <div className="flex flex-col gap-4">
                  {cart.items.map((item) => (
                    <div key={item.id} className="flex items-center justify-between">
                      <div className="flex items-center gap-3">
                        <div className="flex items-center gap-2 bg-muted rounded-full px-2 py-1">
                          <button aria-label={`Decrease ${item.name} quantity`} onClick={() => removeFromCart(item.id)} className="text-muted-foreground hover:text-foreground"><Minus className="w-4 h-4" /></button>
                          <span className="font-bold text-sm w-4 text-center">{item.quantity}</span>
                          <button onClick={() => addToCart(item, cart.providerId!, cart.providerName!, 'food')} disabled={!cartRestaurant?.open || !canAddRetailItem('food', cart.items, item, deliveryFee)} aria-label={`Increase ${item.name} quantity`} className="text-muted-foreground hover:text-foreground"><Plus className="w-4 h-4" /></button>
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
                  <span>Service total</span>
                  <span className="text-primary">${total.toFixed(2)}</span>
                </div>
              </div>
            </div>

            <div className="p-6 bg-card border-t border-border">
              <div className="mb-4">
                <details className="service-limits"><summary>Order limits</summary><p>Up to 10 per item, 50 units and A$500 service value per order.</p></details><ContextualDisclosure kind="checkout" serviceTotal={total} />
              </div>
              <button
                onClick={handleCheckout}
                disabled={createOrder.isPending || checkoutPending || cart.items.length === 0 || !cartRestaurant?.open}
                className="w-full h-14 bg-primary text-primary-foreground font-bold rounded-2xl shadow-md hover:bg-primary/90 transition-all active:scale-[0.98] disabled:opacity-50 disabled:pointer-events-none"
              >
                {createOrder.isPending || checkoutPending ? 'Processing...' : 'Place Order'}
              </button>
            </div>
          </DialogContent>
        </Dialog>
      )}
    </div>
  );
}
