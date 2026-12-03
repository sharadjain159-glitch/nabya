import { PageLoading } from '@/components/page-heading';
import { WorkspaceFailure } from '@/components/workspace-feedback';
import { ConversionServiceView } from '@/lib/conversions';
import React, { useState } from 'react';
import { getListOrdersQueryKey, useGetBootstrap, useCreateOrder, customFetch, MarketplaceProvider } from '@workspace/api-client-react';
import { Wrench, MapPin, Store, CheckCircle2, Navigation } from 'lucide-react';
import { useToast } from '@/hooks/use-toast';
import { useQueryClient } from '@tanstack/react-query';
import { ContextualDisclosure } from '@/pages/legal';
import { openCheckoutWindow, checkoutWithSameTabFallback } from '@/lib/checkout-redirect';
import { LocationInput, emptyLocation, type LocationValue } from '@/components/location-input';

const tradeTypes = [
  'Plumber', 'Electrician', 'Cleaner', 'Handyman', 'Gardener', 'Painter'
] as const;

type TradeCategory = typeof tradeTypes[number];

export default function TradesPage() {
  const { data: bootstrap, isLoading, isError, error, refetch, isFetching } = useGetBootstrap();
  const createOrder = useCreateOrder();
  const queryClient = useQueryClient();
  const { toast } = useToast();
  const [selectedTrade, setSelectedTrade] = useState<TradeCategory | null>(null);
  const [selectedProvider, setSelectedProvider] = useState<MarketplaceProvider | null>(null);
  const [address, setAddress] = useState<LocationValue>(() => emptyLocation());
  const [description, setDescription] = useState('');
  const [quoteBusy, setQuoteBusy] = useState(false);
  const [quoteCase, setQuoteCase] = useState<string | null>(null);
  if (isError) return <WorkspaceFailure title="We couldn’t load trade services." error={error} retry={() => void refetch()} label="Retry services" busy={isFetching} />;

  const providers = bootstrap?.marketplaceProviders?.filter(p => p.kind === 'trades' && p.paymentSetupReady !== false) || [];
  const availableProviders = selectedTrade
    ? providers.filter(provider =>
        provider.categories.includes(selectedTrade) &&
        bootstrap?.marketplaceItems.some(item =>
          item.kind === 'trades' &&
          item.providerId === provider.id &&
          item.category === selectedTrade
        )
      )
    : [];
  const selectedCatalogItem = selectedTrade && selectedProvider
    ? bootstrap?.marketplaceItems.find(item =>
        item.kind === 'trades' &&
        item.providerId === selectedProvider.id &&
        item.category === selectedTrade
      )
    : undefined;
  const dueNow = selectedProvider && selectedCatalogItem
    ? selectedProvider.deliveryFee + selectedCatalogItem.price
    : 0;

  const handleRequest = () => {
    if (!selectedProvider || !selectedTrade || !selectedCatalogItem) {
      toast({ title: 'Request unavailable', description: 'No category-compatible professional and service are available.', variant: 'destructive' });
      return;
    }
    if (!address.address.trim()) {
      toast({ title: 'Job location required', description: 'Enter an Australian service location.', variant: 'destructive' });
      return;
    }

    if (selectedCatalogItem.price <= 0) {
      if (quoteBusy || quoteCase) return;
      setQuoteBusy(true);
      void customFetch<{id:string}>('/api/cases', {
        method:'POST', headers:{'Content-Type':'application/json'}, responseType:'json',
        body:JSON.stringify({serviceType:'trades',category:'other',severity:'routine',
          summary:`Quote enquiry for ${selectedProvider.name} (${selectedProvider.id}), ${selectedTrade}. Service: ${selectedCatalogItem.name}. Location: ${address.address}. Details: ${description.trim()}`}),
      }).then(result => {
        setQuoteCase(result.id);
        toast({title:'Quote enquiry recorded',description:`Support reference ${result.id}. This is not a booking and no payment was taken.`});
      }).catch(error => toast({title:'Enquiry failed',description:error instanceof Error?error.message:String(error),variant:'destructive'}))
        .finally(()=>setQuoteBusy(false));
      return;
    }
    const checkoutWindow = openCheckoutWindow();
    createOrder.mutate({
      data: {
        kind: 'trades',
        providerId: selectedProvider.id,
        providerName: selectedProvider.name,
        items: [{ id: selectedCatalogItem.id, name: selectedCatalogItem.name, price: selectedCatalogItem.price, quantity: 1 }],
        address: address.address,
        locations: [{ locationType: 'service_location', ...address }],
        description,
        deliveryFee: selectedProvider.deliveryFee,
        tradeCategory: selectedTrade
      }
    }, {
       onSuccess: async (order) => {
         try {
         await checkoutWithSameTabFallback('order', order.id, checkoutWindow);
        await queryClient.invalidateQueries({ queryKey: getListOrdersQueryKey() });
         toast({ title: 'Continue to secure Checkout', description: 'Your service request draft is ready for payment.' });
         } catch (err) {
           toast({ title: 'Checkout failed', description: err instanceof Error ? err.message : String(err), variant: 'destructive' });
         }
      },
      onError: (err) => { checkoutWindow?.close(); toast({ title: 'Request failed', description: String(err), variant: 'destructive' }); }
    });
  };

  if (isLoading) return <PageLoading label="Loading trade services…" />;

  return (
    <div className="product-surface container mx-auto max-w-4xl px-4 py-8 pb-24 md:pb-8">
      <ConversionServiceView service="trades" />
      <div className="mb-10 text-center md:text-left">
        <div className="inline-flex items-center justify-center w-16 h-16 rounded-2xl bg-amber-100 text-amber-700 mb-6 shadow-sm">
          <Wrench className="w-8 h-8" />
        </div>
        <h1 className="text-4xl md:text-5xl font-display font-black tracking-tight mb-3">Trades & Services</h1>
        <p className="text-lg text-muted-foreground font-medium max-w-2xl">Connect with independent professionals for home repairs, maintenance, and cleaning.</p>
      </div>

      <details className="mb-6 text-sm text-muted-foreground"><summary className="cursor-pointer font-medium">About this service</summary><div className="flex items-start gap-3 py-3">
        <Store className="w-5 h-5 flex-shrink-0" />
        NABYA is a technology platform. Tradespeople operate independently and are fully responsible for their services. No couriers involved.
      </div></details>

      {!selectedTrade ? (
        <div className="animate-in fade-in">
          <h2 className="text-2xl font-display font-bold mb-6">What do you need help with?</h2>
          <div className="grid grid-cols-2 md:grid-cols-3 gap-4">
            {tradeTypes.map(trade => (
              <button
                key={trade}
                onClick={() => setSelectedTrade(trade)}
                className="bg-card border border-border p-6 rounded-3xl text-center hover:shadow-md hover:border-amber-500/50 transition-all group"
              >
                <div className="font-bold text-lg group-hover:text-amber-700 transition-colors">{trade}</div>
              </button>
            ))}
          </div>
        </div>
      ) : !selectedProvider ? (
        <div className="animate-in fade-in slide-in-from-right-4 duration-300">
          <button onClick={() => setSelectedTrade(null)} className="text-sm font-bold text-muted-foreground hover:text-foreground mb-6 transition-colors">
            ← Back to Categories
          </button>

          <h2 className="text-2xl font-display font-bold mb-6">Available {selectedTrade}s</h2>

          <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-6">
            {availableProviders.length === 0 ? (
              <div className="col-span-full py-12 text-center bg-card rounded-3xl border border-border border-dashed">
                <p className="font-bold text-lg">No {selectedTrade} is available right now.</p>
                <p className="text-muted-foreground font-medium mt-2">This category will become bookable when a compatible professional and service are onboarded.</p>
              </div>
            ) : (
              availableProviders.map(provider => {
                const service = bootstrap?.marketplaceItems.find(item =>
                  item.kind === 'trades' &&
                  item.providerId === provider.id &&
                  item.category === selectedTrade
                );
                if (!service) return null;
                const providerTotal = service.price + provider.deliveryFee;
                return (
                <button
                  key={provider.id}
                  onClick={() => { setQuoteCase(null); setSelectedProvider(provider); }}
                  className="group text-left bg-card border border-border rounded-3xl p-6 hover:shadow-xl hover:-translate-y-1 transition-all flex flex-col"
                >
                  <div className="flex justify-between items-start mb-4">
                    <div className="w-12 h-12 rounded-full bg-amber-100 text-amber-700 flex items-center justify-center font-bold text-xl group-hover:scale-110 transition-transform">
                      {provider.name[0]}
                    </div>
                  </div>
                  <h3 className="text-2xl font-bold font-display mb-1">{provider.name}</h3>
                  <p className="text-muted-foreground text-sm font-medium mb-4 flex items-center gap-1">
                    <CheckCircle2 className="w-4 h-4 text-green-500" /> Verified Independent
                  </p>
                  <div className="mb-4">
                    <div className="font-bold text-sm">{service.name}</div>
                    <div className="text-sm text-muted-foreground">
                      {providerTotal === 0 ? 'Quote enquiry · no booking or payment' : `$${providerTotal.toFixed(2)} due now`}
                    </div>
                  </div>
                  <div className="mt-auto flex items-center justify-between border-t border-border pt-4 text-sm font-medium">
                    <span className="flex items-center gap-1.5"><Navigation className="w-4 h-4 text-muted-foreground" /> Est. {provider.eta}</span>
                    <span>${provider.deliveryFee.toFixed(2)} Callout</span>
                  </div>
                </button>
                );
              })
            )}
          </div>
        </div>
      ) : (
        <div className="animate-in fade-in slide-in-from-right-4 duration-300 max-w-xl mx-auto">
          <button onClick={() => setSelectedProvider(null)} className="text-sm font-bold text-muted-foreground hover:text-foreground mb-6 transition-colors">
            ← Change Professional
          </button>

          <div className="bg-card border border-border rounded-3xl p-6 md:p-8 shadow-sm">
            <h2 className="text-2xl font-display font-bold mb-2">Request {selectedProvider.name}</h2>
            <p className="text-muted-foreground font-medium mb-6">{selectedTrade} · {selectedCatalogItem?.name}</p>

            <div className="flex flex-col gap-6">
              <div>
                <LocationInput label="Job Location" value={address} onChange={setAddress} />
              </div>

              <div>
                <label className="block text-sm font-bold mb-2">Job Description</label>
                <textarea
                  required
                  placeholder="E.g. Leaking pipe under the kitchen sink, needs fixing urgently."
                  maxLength={2000} value={description}
                  onChange={e => setDescription(e.target.value)}
                  className="w-full bg-background border border-border rounded-xl p-4 focus:outline-none focus:ring-2 focus:ring-amber-500 min-h-[120px] resize-none font-medium"
                />
              </div>

              <div className="bg-amber-50 rounded-2xl border border-amber-200 p-5 mt-2">
                <div className="flex justify-between items-center mb-2">
                  <span className="font-bold text-amber-900">Service</span>
                  <span className="font-bold text-amber-900">{selectedCatalogItem?.price === 0 ? 'Quote on-site' : `$${selectedCatalogItem?.price.toFixed(2)}`}</span>
                </div>
                <div className="flex justify-between items-center mb-2">
                  <span className="font-bold text-amber-900">Callout Fee</span>
                  <span className="font-bold text-amber-900">${selectedProvider.deliveryFee.toFixed(2)}</span>
                </div>
                <div className="flex justify-between items-center pt-3 border-t border-amber-200">
                  <span className="font-black text-amber-900">Due now</span>
                  <span className="text-xl font-black text-amber-700">${dueNow.toFixed(2)}</span>
                </div>
                <p className="text-xs font-medium text-amber-700/80 mt-2">
                  {selectedCatalogItem?.price === 0
                    ? 'This listing accepts quote enquiries only. A published positive booking or call-out fee is required for a paid booking.'
                    : 'This fixed service price is charged with your request. Extra labour or parts require a separate quote.'}
                </p>
              </div>

              {selectedCatalogItem && selectedCatalogItem.price > 0 && <ContextualDisclosure kind="checkout" serviceTotal={dueNow} />}
              {quoteCase && <p role="status" className="text-sm">Quote enquiry recorded: {quoteCase}. NABYA support can follow up; no booking or payment has been created.</p>}

              <button
                onClick={handleRequest}
                disabled={createOrder.isPending || quoteBusy || Boolean(quoteCase) || description.trim().length < 10 || !selectedCatalogItem}
                className="w-full h-14 bg-amber-600 text-white font-black text-lg rounded-2xl shadow-md hover:bg-amber-700 transition-all flex items-center justify-center gap-2 disabled:opacity-50"
              >
                {quoteBusy ? 'Sending enquiry…' : createOrder.isPending ? 'Requesting...' : selectedCatalogItem?.price === 0 ? 'Send quote enquiry — no payment' : `Confirm request · $${dueNow.toFixed(2)}`}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}