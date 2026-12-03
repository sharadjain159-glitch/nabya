import { PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { canAddRetailItem, retailCartError } from '@/lib/order-limits';
import { ratingLabel } from '@/lib/catalog-workflows';
import React, { useState } from 'react';
import { ConversionServiceView } from '@/lib/conversions';
import { getListOrdersQueryKey, useGetBootstrap, useCreateOrder, MarketplaceProvider, MarketplaceItem } from '@workspace/api-client-react';
import { useAppContext } from '@/lib/app-context';
import { ShoppingBag, ChevronLeft, Plus, Minus, Star, MapPin, Store, CreditCard, CheckCircle2 } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';
import { CatalogEmptyState } from '@/components/catalog-empty-state';
import { openCheckoutWindow, checkoutWithSameTabFallback } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

export function MarketplaceBrowse({ kind, title, subtitle, icon: Icon, colorClass, textClass }: any) {
  const { data: bootstrap, isLoading, isError, error, refetch, isFetching } = useGetBootstrap();
  const { cart, addToCart, removeFromCart, clearCart } = useAppContext();
  const { toast } = useToast();
  const createOrder = useCreateOrder();
  const queryClient = useQueryClient();

  const [selectedProvider, setSelectedProvider] = useState<MarketplaceProvider | null>(null);
  const [isCheckout, setIsCheckout] = useState(false);
  const [deliveryLocation, setDeliveryLocation] = useState<LocationValue>(() => emptyLocation());

  const providers = bootstrap?.marketplaceProviders?.filter(p => p.kind === kind && p.paymentSetupReady !== false) || [];
  const items = bootstrap?.marketplaceItems?.filter(i => i.kind === kind && i.providerId === selectedProvider?.id) || [];

  // Group items by category
  const categories = Array.from(new Set(items.map(i => i.category)));

  const handleCheckout = () => {
    if (!cart.providerId || cart.items.length === 0) return;
    if (!selectedProvider?.open) { toast({title:'Provider is closed',description:'Choose an open provider before checkout.',variant:'destructive'}); return; }
    const limitError = retailCartError(kind, cart.items, selectedProvider.deliveryFee);
    if (limitError) { toast({title:'Order limit',description:limitError,variant:'destructive'}); return; }

    const address = deliveryLocation.address.trim();
    if (!address) {
      toast({ title: 'Delivery address required', description: 'Enter an Australian delivery address before checkout.', variant: 'destructive' });
      return;
    }
    const subtotal = cart.items.reduce((acc, item) => acc + item.price * item.quantity, 0);
    const provider = providers.find(p => p.id === cart.providerId);
    const deliveryFee = provider?.deliveryFee || 0;

    const checkoutWindow = openCheckoutWindow();
    createOrder.mutate({
      data: {
        kind: kind as any,
        providerId: cart.providerId,
        providerName: cart.providerName || '',
        items: cart.items.map(i => ({ id: i.id, name: i.name, price: i.price, quantity: i.quantity })),
        address,
        deliveryAddress: address,
        locations: [{
          locationType: 'customer_delivery',
          address,
          latitude: deliveryLocation.latitude,
          longitude: deliveryLocation.longitude,
          jurisdictionCode: deliveryLocation.jurisdictionCode,
          source: deliveryLocation.source,
        }],
        deliveryFee
      }
    }, {
      onSuccess: async (order) => {
        try {
          await checkoutWithSameTabFallback('order', order.id, checkoutWindow);
          await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
          clearCart();
          toast({ title: 'Continue to secure Checkout', description: 'Your order draft is ready for payment.' });
        } catch (err) {
          toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
        }
      },
      onError: (err) => {
        checkoutWindow?.close();
        toast({ title: 'Checkout failed', description: String(err), variant: 'destructive' });
      }
    });
  };

  if (isLoading) return <PageLoading label="Loading services…" />;
  if (isError) return <WorkspaceFailure title={`We couldn’t load ${title.toLowerCase()}.`} error={error} retry={() => void refetch()} label="Retry services" busy={isFetching} />;

  if (isCheckout) {
    const provider = providers.find(p => p.id === cart.providerId);
    const subtotal = cart.items.reduce((acc, item) => acc + item.price * item.quantity, 0);
    const deliveryFee = provider?.deliveryFee || 0;
    const total = subtotal + deliveryFee;

    return (
      <div className="product-surface container mx-auto max-w-2xl px-4 py-8 pb-24 md:pb-8">
        <ConversionServiceView service={kind} />
        <button onClick={() => setIsCheckout(false)} className="flex items-center text-muted-foreground hover:text-foreground mb-6 font-bold transition-colors">
          <ChevronLeft className="w-5 h-5 mr-1" /> Back to shopping
        </button>

        <h1 className="text-3xl font-display font-black tracking-tight mb-8">Checkout</h1>

        <div className="bg-card border border-border rounded-3xl p-6 shadow-sm mb-6">
          <h2 className="text-xl font-bold font-display mb-4 flex items-center gap-2">
            <Store className={`w-5 h-5 ${textClass}`} /> {cart.providerName}
          </h2>

          <div className="flex flex-col gap-4 mb-6">
            {cart.items.map(item => (
              <div key={item.id} className="flex justify-between items-center">
                <div className="flex items-center gap-3">
                  <div className="w-8 h-8 rounded-lg bg-muted flex items-center justify-center font-bold text-sm">
                    {item.quantity}x
                  </div>
                  <span className="font-medium">{item.name}</span>
                </div>
                <span className="font-bold">${(item.price * item.quantity).toFixed(2)}</span>
              </div>
            ))}
          </div>

          <div className="border-t border-border pt-4 flex flex-col gap-2">
            <div className="flex justify-between text-muted-foreground font-medium">
              <span>Subtotal</span>
              <span>${subtotal.toFixed(2)}</span>
            </div>
            <div className="flex justify-between text-muted-foreground font-medium">
              <span>Delivery Fee</span>
              <span>${deliveryFee.toFixed(2)}</span>
            </div>
            <div className="flex justify-between text-xl font-black mt-2 pt-2 border-t border-border border-dashed">
              <span>Service total</span>
              <span>${total.toFixed(2)}</span>
            </div>
          </div>
        </div>

        <div className="bg-card border border-border rounded-3xl p-6 shadow-sm mb-8">
          <h3 className="font-bold mb-4 flex items-center gap-2"><MapPin className="w-5 h-5 text-muted-foreground" /> Delivery Address</h3>
          <LocationInput label="Delivery address" value={deliveryLocation} onChange={setDeliveryLocation} />
        </div>

        <div className="mb-4">
          <details className="service-limits"><summary>Order limits</summary><p>Up to 10 per item, 50 units and A$500 service value per order.</p></details><ContextualDisclosure kind="checkout" serviceTotal={total} />
        </div>

        <button
          onClick={handleCheckout}
          disabled={createOrder.isPending || !deliveryLocation.address.trim()}
          className="w-full h-14 rounded-2xl bg-primary text-primary-foreground font-black text-lg shadow-md hover:bg-primary/90 transition-all flex items-center justify-center gap-2"
        >
          {createOrder.isPending ? 'Processing...' : (
            <><CreditCard className="w-6 h-6" /> Place Order • ${total.toFixed(2)}</>
          )}
        </button>
      </div>
    );
  }

  if (selectedProvider) {
    return (
      <div className="flex flex-col md:flex-row h-[calc(100vh-72px)] overflow-hidden">
        <ConversionServiceView service={kind} />
        <div className="flex-1 overflow-y-auto pb-24 md:pb-0 relative scroll-smooth">
          <div className={`h-48 md:h-64 ${colorClass} relative p-6 flex items-end`}>
            <button
              aria-label="Back to providers" onClick={() => setSelectedProvider(null)}
              className="absolute top-6 left-6 w-10 h-10 bg-background/50 backdrop-blur-md rounded-full flex items-center justify-center hover:bg-background transition-colors"
            >
              <ChevronLeft className="w-6 h-6" />
            </button>
            <div className="absolute inset-0 bg-gradient-to-t from-background/90 via-background/20 to-transparent" />
            <div className="relative z-10 w-full">
              <div className="flex items-center gap-3 mb-2">
                <div className={`px-3 py-1 bg-background rounded-full text-xs font-bold uppercase tracking-wider shadow-sm flex items-center gap-1 ${textClass}`}>
                  <Icon className="w-3.5 h-3.5" /> {title}
                </div>
                <div className="flex items-center gap-1 text-sm font-bold bg-background/80 backdrop-blur-md px-2 py-1 rounded-full shadow-sm">
                  <Star className="w-3.5 h-3.5 text-accent fill-accent" /> {ratingLabel(selectedProvider.rating)}
                </div>
              </div>
              <h1 className="text-4xl md:text-5xl font-display font-black tracking-tight">{selectedProvider.name}</h1>
              {!selectedProvider.open && <p role="status" className="mt-2 font-bold">Closed — ordering is unavailable</p>}
              <div className="flex items-center gap-4 mt-3 text-sm font-medium text-muted-foreground">
                <span className="flex items-center gap-1"><MapPin className="w-4 h-4" /> {selectedProvider.eta} min</span>
                <span>•</span>
                <span>${selectedProvider.deliveryFee.toFixed(2)} delivery</span>
              </div>
            </div>
          </div>

          <div className="product-surface container mx-auto p-4 md:p-8">
            <div className="bg-muted p-4 rounded-2xl border border-border mb-8 text-sm font-medium text-muted-foreground flex items-center gap-3">
              <Store className="w-5 h-5 flex-shrink-0" />
              NABYA is a technology platform connecting you with independent local businesses. This store is operated by {selectedProvider.name}.
            </div>

            {items.length === 0 ? (
              <CatalogEmptyState
                title={`No ${title.toLowerCase()} items are listed right now`}
                description={`${selectedProvider.name} is available, but does not currently have any customer-visible items in this category.`}
              />
            ) : categories.map(category => (
              <div key={category} className="mb-10">
                <h2 className="text-2xl font-bold font-display mb-6 capitalize">{category}</h2>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  {items.filter(i => i.category === category).map(item => {
                    const cartItem = cart.items.find(i => i.id === item.id);
                    return (
                      <div key={item.id} className="bg-card border border-border rounded-2xl p-4 flex flex-col justify-between hover:shadow-md transition-shadow">
                        <div>
                          <h3 className="font-bold text-lg leading-tight mb-1">{item.name}</h3>
                          <p className="text-muted-foreground text-sm font-medium line-clamp-2 mb-3">{item.description}</p>
                        </div>
                        <div className="flex items-center justify-between mt-auto pt-3 border-t border-border/50">
                          <span className="font-black text-lg">${item.price.toFixed(2)}</span>

                          {cartItem ? (
                            <div className="flex items-center gap-3 bg-muted rounded-full p-1 border border-border">
                              <button aria-label={`Decrease ${item.name} quantity`} onClick={() => removeFromCart(item.id)} className="w-8 h-8 bg-background rounded-full flex items-center justify-center shadow-sm hover:text-destructive transition-colors">
                                <Minus className="w-4 h-4" />
                              </button>
                              <span className="font-bold w-4 text-center">{cartItem.quantity}</span>
                              <button onClick={() => addToCart(item, selectedProvider.id, selectedProvider.name, kind)} disabled={!selectedProvider.open || !canAddRetailItem(kind, cart.providerId === selectedProvider.id ? cart.items : [], item, selectedProvider.deliveryFee)} aria-label={`Add ${item.name}`} className="w-8 h-8 bg-background rounded-full flex items-center justify-center shadow-sm text-primary transition-colors">
                                <Plus className="w-4 h-4" />
                              </button>
                            </div>
                          ) : (
                            <button
                              onClick={() => addToCart(item, selectedProvider.id, selectedProvider.name, kind)} disabled={!selectedProvider.open || !canAddRetailItem(kind, cart.providerId === selectedProvider.id ? cart.items : [], item, selectedProvider.deliveryFee)} aria-label={`Add ${item.name}`}
                              className="px-4 py-2 bg-primary/10 text-primary hover:bg-primary hover:text-primary-foreground font-bold rounded-full transition-colors text-sm flex items-center gap-1"
                            >
                              <Plus className="w-4 h-4" /> Add
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* Desktop Cart Sidebar / Mobile Floating Cart */}
        {cart.items.length > 0 && cart.kind === kind && (
          <div className="mx-4 rounded-xl md:mx-0 md:rounded-none md:w-96 bg-card border border-border flex flex-col md:h-full fixed md:static inset-x-0 bottom-20 z-30 shadow-sm md:shadow-none">
            <div className="hidden p-4 border-b border-border bg-card md:flex items-center justify-between">
              <h3 className="font-display font-bold text-xl flex items-center gap-2">
                <ShoppingBag className="w-5 h-5" /> Your Cart
              </h3>
              <div className="text-sm font-bold text-muted-foreground">{cart.providerName}</div>
            </div>

            <div className="flex-1 overflow-y-auto p-4 hidden md:block">
              {cart.items.map(item => (
                <div key={item.id} className="flex justify-between items-center mb-4">
                  <div className="flex-1">
                    <div className="font-medium text-sm">{item.name}</div>
                    <div className="font-bold">${(item.price * item.quantity).toFixed(2)}</div>
                  </div>
                  <div className="flex items-center gap-2 bg-muted rounded-full p-1 ml-4 border border-border">
                    <button aria-label={`Decrease ${item.name} quantity`} onClick={() => removeFromCart(item.id)} className="w-6 h-6 bg-background rounded-full flex items-center justify-center shadow-sm">
                      <Minus className="w-3 h-3" />
                    </button>
                    <span className="font-bold text-sm w-3 text-center">{item.quantity}</span>
                    <button onClick={() => addToCart(item, selectedProvider.id, selectedProvider.name, kind)} disabled={!selectedProvider.open || !canAddRetailItem(kind, cart.providerId === selectedProvider.id ? cart.items : [], item, selectedProvider.deliveryFee)} aria-label={`Add ${item.name}`} className="w-6 h-6 bg-background rounded-full flex items-center justify-center shadow-sm">
                      <Plus className="w-3 h-3" />
                    </button>
                  </div>
                </div>
              ))}
            </div>

            <div className="p-4 bg-card border-t border-border">
              <button
                onClick={() => setIsCheckout(true)}
                className="w-full h-14 bg-primary text-primary-foreground font-black text-lg rounded-2xl shadow-md hover:bg-primary/90 transition-all flex items-center justify-between px-6"
              >
                <span>Checkout</span>
                <span>${cart.items.reduce((acc, item) => acc + item.price * item.quantity, 0).toFixed(2)}</span>
              </button>
            </div>
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="product-surface container mx-auto max-w-6xl px-4 py-8 pb-24 md:pb-8">
      <ConversionServiceView service={kind} />
      <div className="mb-10 text-center md:text-left">
        <div className={`inline-flex items-center justify-center w-16 h-16 rounded-2xl ${colorClass} ${textClass} mb-6 shadow-sm`}>
          <Icon className="w-8 h-8" />
        </div>
        <h1 className="text-4xl md:text-5xl font-display font-black tracking-tight mb-3">{title}</h1>
        <p className="text-lg text-muted-foreground font-medium max-w-2xl">{subtitle}</p>
      </div>

      {providers.length === 0 ? (
        <CatalogEmptyState
          title={`No ${title.toLowerCase()} providers are available right now`}
          description="There are currently no approved, available providers with customer-visible offerings in this category. Please check back later."
        />
      ) : (
        <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
          {providers.map(provider => (
          <button
            key={provider.id}
            onClick={() => setSelectedProvider(provider)}
            className="group text-left bg-card border border-border rounded-3xl p-6 hover:shadow-xl hover:-translate-y-1 transition-all flex flex-col"
          >
            <div className="flex justify-between items-start mb-4">
              <div className={`w-14 h-14 rounded-2xl ${colorClass} ${textClass} flex items-center justify-center group-hover:scale-110 transition-transform`}>
                <Store className="w-7 h-7" />
              </div>
              <div className="bg-muted px-2 py-1 rounded-lg flex items-center gap-1 text-sm font-bold shadow-sm">
                <Star className="w-3.5 h-3.5 text-accent fill-accent" />
                {ratingLabel(provider.rating)}
              </div>
            </div>

            <h3 className="text-2xl font-bold font-display mb-2">{provider.name}</h3>
            <p className="text-muted-foreground text-sm font-medium mb-4 line-clamp-1">
              {provider.categories.join(' • ')}
            </p>

            <div className="mt-auto flex items-center justify-between border-t border-border pt-4 text-sm font-medium">
              <span className="flex items-center gap-1.5"><MapPin className="w-4 h-4 text-muted-foreground" /> {provider.eta} mins</span>
              <span>${provider.deliveryFee.toFixed(2)} delivery</span>
            </div>
          </button>
          ))}
        </div>
      )}
    </div>
  );
}