import { CatalogImage } from '@/components/catalog-image';
import { ratingLabel } from '@/lib/catalog-workflows';
import React, { useState } from 'react';
import { Link } from 'wouter';
import { Utensils, Pill, Bike, ChevronRight, Star, Clock, MapPin, ArrowRight, ShoppingBasket, Package, Shirt, Wrench, ShoppingBag } from 'lucide-react';
import { customFetch, useGetBootstrap } from '@workspace/api-client-react';
import { Skeleton } from '@/components/ui/skeleton';
import { ProviderEnquiryCta } from '@/components/provider-enquiry-cta';

type PlaceSearchResponse = {
  suggestions: Array<{
    address: string;
    jurisdictionCode: string;
    confidence: "high" | "medium" | "low";
    matchType: "building" | "street_address" | "interpolation" | "venue" | "street" | "locality";
  }>;
};

export default function HomePage() {
  const { data: bootstrap, isLoading } = useGetBootstrap();
  const [address, setAddress] = useState("");
  const [localAddress, setLocalAddress] = useState<string | null>(null);
  const [searchMessage, setSearchMessage] = useState<string | null>(null);
  const [isSearching, setIsSearching] = useState(false);

  const categories = [
    { id: 'food', name: 'Food', desc: 'Local restaurants', icon: Utensils, href: '/food', color: 'bg-[#FFE4E1]', text: 'text-accent', fill: 'fill-accent' },
    { id: 'ride', name: 'Rides', desc: 'City transit', icon: Bike, href: '/ride', color: 'bg-primary/10', text: 'text-primary', fill: 'fill-primary' },
    { id: 'pharmacy', name: 'Pharmacy', desc: 'OTC & health', icon: Pill, href: '/pharmacy', color: 'bg-[#E6F4EA]', text: 'text-secondary-foreground', fill: 'fill-secondary-foreground' },
    { id: 'grocery', name: 'Grocery', desc: 'Fresh & daily', icon: ShoppingBasket, href: '/grocery', color: 'bg-green-100', text: 'text-green-700', fill: 'fill-green-700' },
    { id: 'parcel', name: 'Parcel', desc: 'Send anywhere', icon: Package, href: '/parcel', color: 'bg-blue-100', text: 'text-blue-700', fill: 'fill-blue-700' },
    { id: 'laundry', name: 'Laundry', desc: 'Wash & fold', icon: Shirt, href: '/laundry', color: 'bg-cyan-100', text: 'text-cyan-700', fill: 'fill-cyan-700' },
    { id: 'trades', name: 'Trades', desc: 'Local pros', icon: Wrench, href: '/trades', color: 'bg-amber-100', text: 'text-amber-700', fill: 'fill-amber-700' },
    { id: 'shopping', name: 'Shopping', desc: 'Retail therapy', icon: ShoppingBag, href: '/shopping', color: 'bg-pink-100', text: 'text-pink-700', fill: 'fill-pink-700' }
  ];

  const handleFindLocal = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    const query = address.trim();
    if (query.length < 3) {
      setLocalAddress(null);
      setSearchMessage("Enter an Australian street address or place.");
      return;
    }

    setIsSearching(true);
    setSearchMessage(null);
    try {
      const result = await customFetch<PlaceSearchResponse>(
        `/api/location/search?q=${encodeURIComponent(query)}&limit=6`,
      );
      const match = result.suggestions[0];
      if (!match) {
        setLocalAddress(null);
        setSearchMessage("We could not find that Australian address. Check it and try again.");
        return;
      }

      setAddress(match.address);
      setLocalAddress(match.address);
      setSearchMessage(null);
      window.requestAnimationFrame(() => {
        document.getElementById("local-services")?.scrollIntoView({
          behavior: "smooth",
          block: "start",
        });
      });
    } catch (error) {
      setLocalAddress(null);
      setSearchMessage(
        error instanceof Error
          ? `${error.message}. Please try again.`
          : "Address search is unavailable. Please try again.",
      );
    } finally {
      setIsSearching(false);
    }
  };

  return (
    <div className="flex flex-col w-full min-h-screen">
      {/* Hero Section */}
      <section className="relative w-full pt-8 pb-16 md:pt-16 md:pb-24 px-4 overflow-hidden">
        <div className="absolute inset-0 bg-primary/5 pointer-events-none" />
        <div className="absolute top-0 right-0 w-1/2 h-1/2 bg-accent/10 rounded-full blur-[120px] pointer-events-none" />
        <div className="absolute bottom-0 left-0 w-1/3 h-1/2 bg-primary/10 rounded-full blur-[100px] pointer-events-none" />

        <div className="container mx-auto max-w-6xl relative z-10">
          <div className="flex flex-col items-center gap-10 md:gap-16">
            <div className="flex-1 flex flex-col gap-6 text-center">
              <div className="inline-flex items-center gap-2 bg-background border border-border px-3 py-1.5 rounded-full shadow-sm w-fit mx-auto">
                <span className="w-2 h-2 rounded-full bg-accent animate-pulse" />
                <span className="text-xs font-bold uppercase tracking-wider text-muted-foreground">Services across Australia</span>
              </div>
              <h1 className="text-5xl md:text-7xl font-display font-black tracking-tight leading-[1.05] text-foreground">
                Get what you need. <br/>
                <span className="text-primary italic">When you need it.</span>
              </h1>
              <p className="text-lg md:text-xl text-muted-foreground max-w-xl mx-auto font-medium">
                The everything app for your everyday needs. Curated by independent locals.
              </p>
              <ProviderEnquiryCta />

              <form
                onSubmit={handleFindLocal}
                className="flex flex-col sm:flex-row gap-4 mt-4 w-full max-w-md mx-auto"
              >
                <div className="relative flex-1">
                  <MapPin className="absolute left-4 top-1/2 -translate-y-1/2 w-5 h-5 text-muted-foreground" />
                  <input
                    type="text"
                    value={address}
                    onChange={(event) => {
                      setAddress(event.target.value);
                      setLocalAddress(null);
                      setSearchMessage(null);
                    }}
                    autoComplete="street-address"
                    aria-describedby="home-location-status"
                    className="w-full h-14 pl-12 pr-4 rounded-2xl bg-card border border-border shadow-sm focus:ring-2 focus:ring-primary focus:border-transparent outline-none transition-all text-base font-medium"
                    placeholder="Enter an Australian address"
                  />
                </div>
                <button
                  type="submit"
                  disabled={isSearching}
                  className="h-14 px-8 rounded-2xl bg-primary text-primary-foreground font-bold shadow-md hover:bg-primary/90 transition-all hover:scale-[1.02] active:scale-[0.98] disabled:cursor-wait disabled:opacity-60 disabled:hover:scale-100"
                >
                  {isSearching ? "Finding..." : "Find local"}
                </button>
              </form>
              <p
                id="home-location-status"
                role={searchMessage ? "alert" : "status"}
                className={`mx-auto -mt-3 max-w-md text-sm font-medium ${searchMessage ? "text-destructive" : "text-muted-foreground"}`}
              >
                {searchMessage ?? (localAddress ? `Choose a service for ${localAddress}.` : "")}
              </p>
            </div>

            <div id="local-services" className="w-full max-w-5xl mx-auto relative mt-8 scroll-mt-24">
              {localAddress && (
                <div className="mb-6 text-center">
                  <h2 className="text-2xl font-display font-black">Services for your location</h2>
                  <p className="mt-2 text-sm font-medium text-muted-foreground">{localAddress}</p>
                </div>
              )}
              <div className="grid grid-cols-2 md:grid-cols-4 gap-4 md:gap-6 relative z-10">
                {categories.map(cat => (
                  <Link key={cat.id} href={cat.href} className="group bg-card p-6 rounded-3xl border border-border shadow-md hover:shadow-xl transition-all hover:-translate-y-1 flex flex-col gap-4">
                    <div className={`w-14 h-14 rounded-2xl ${cat.color} ${cat.text} flex items-center justify-center`}>
                      <cat.icon className="w-7 h-7" />
                    </div>
                    <div>
                      <h3 className="font-display font-bold text-xl">{cat.name}</h3>
                      <p className="text-muted-foreground text-sm font-medium mt-1">{cat.desc}</p>
                    </div>
                  </Link>
                ))}
              </div>
            </div>
          </div>
        </div>
      </section>

      {/* Featured Content */}
      <section className="py-16 px-4 bg-card border-t border-border">
        <div className="container mx-auto max-w-6xl">
          <div className="flex items-end justify-between mb-8">
            <div>
              <h2 className="text-3xl font-display font-black tracking-tight text-foreground">Featured local spots</h2>
              <p className="text-muted-foreground mt-2 font-medium">Hand-picked independent businesses near you.</p>
            </div>
            <Link href="/food" className="hidden md:flex items-center text-primary font-bold hover:text-primary/80 transition-colors">
              See all <ChevronRight className="w-5 h-5 ml-1" />
            </Link>
          </div>

          <div className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {isLoading ? (
              Array.from({ length: 3 }).map((_, i) => (
                <div key={i} className="flex flex-col gap-4">
                  <Skeleton className="w-full aspect-[4/3] rounded-3xl" />
                  <div className="flex flex-col gap-2">
                    <Skeleton className="h-6 w-2/3" />
                    <Skeleton className="h-4 w-1/3" />
                  </div>
                </div>
              ))
            ) : (
              bootstrap?.restaurants?.filter(provider => provider.paymentSetupReady !== false).slice(0, 3).map((restaurant) => (
                <Link key={restaurant.id} href={`/food?restaurant=${restaurant.id}`} className="group flex flex-col gap-4 cursor-pointer">
                  <div className="w-full aspect-[4/3] rounded-3xl overflow-hidden relative shadow-md">
                    <div className="absolute inset-0 bg-black/20 group-hover:bg-transparent transition-colors z-10" />
                    <CatalogImage
                      src={restaurant.image}
                      alt={restaurant.name}
                      className="w-full h-full object-cover group-hover:scale-105 transition-transform duration-500"
                    />
                    <div className="absolute top-4 left-4 z-20 bg-background/90 backdrop-blur-md px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-sm">
                      <Star className="w-3.5 h-3.5 text-accent fill-accent" />
                      {ratingLabel(restaurant.rating)}
                    </div>
                    <div className="absolute bottom-4 left-4 z-20 bg-background/90 backdrop-blur-md px-3 py-1.5 rounded-full text-xs font-bold flex items-center gap-1 shadow-sm">
                      <Clock className="w-3.5 h-3.5" />
                      {restaurant.deliveryTime}
                    </div>
                  </div>
                  <div>
                    <h3 className="text-xl font-bold font-display group-hover:text-primary transition-colors">{restaurant.name}</h3>
                    <p className="text-muted-foreground text-sm font-medium mt-1">{restaurant.categories.join(" • ")}</p>
                    <div className="flex items-center gap-2 mt-2 text-sm font-medium">
                      <span className="bg-muted px-2 py-1 rounded-md">${restaurant.deliveryFee.toFixed(2)} delivery</span>
                    </div>
                  </div>
                </Link>
              ))
            )}
          </div>
        </div>
      </section>
    </div>
  );
}
