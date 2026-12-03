import React, { ReactNode } from 'react';
import { Link, useLocation } from 'wouter';
import { ShoppingBag, Search, User, Home as HomeIcon, MapPin, ChevronRight, ListOrdered } from 'lucide-react';
import { useAppContext } from '@/lib/app-context';
import { cn } from '@/lib/utils';
import { useUser } from '@clerk/react';
import { LegalFooter } from '@/pages/legal';
import { RuntimeOverlay } from '@/lib/runtime-shell';

type NavItem = {
  href: string;
  icon: React.ComponentType<{ className?: string }>;
  label: string;
};

export function TopNav() {
  const { cart } = useAppContext();
  const { user, isSignedIn } = useUser();
  const [location] = useLocation();

  // Do not show full nav on auth pages
  if (location.startsWith('/sign-in') || location.startsWith('/sign-up')) {
    return (
      <header className="sticky top-0 z-40 w-full bg-background/80 backdrop-blur-lg border-b border-border h-16 flex items-center justify-center">
        <Link href="/" className="font-display font-black text-2xl tracking-tighter text-primary">NABYA.</Link>
      </header>
    );
  }

  const itemsCount = cart.items.reduce((acc, item) => acc + item.quantity, 0);

  return (
    <header className="sticky top-0 z-40 w-full bg-background border-b border-border h-[72px] flex items-center">
      <div className="container mx-auto px-4 md:px-6 flex items-center justify-between">

        <div className="flex items-center gap-6">
          <Link href="/" className="font-display font-black text-3xl tracking-tighter text-primary">
            NABYA<span className="text-accent">.</span>
          </Link>


        </div>

        <div className="flex items-center gap-2 md:gap-4">


          <div className="flex gap-2">
            <Link href="/join" className="hidden md:flex items-center px-4 py-2 text-sm font-bold text-accent hover:bg-accent/10 rounded-full transition-colors">
              Partner with us
            </Link>
            <Link aria-label={itemsCount ? `Cart with ${itemsCount} items` : "Cart"} href={cart.kind ? `/${cart.kind}` : "/"} className="relative p-2 text-foreground hover:bg-muted rounded-full transition-colors">
              <ShoppingBag className="w-6 h-6" />
              {itemsCount > 0 && (
                <span className="absolute top-0 right-0 bg-accent text-accent-foreground text-[10px] font-bold w-5 h-5 rounded-full flex items-center justify-center animate-in zoom-in">
                  {itemsCount}
                </span>
              )}
            </Link>
          </div>

          {isSignedIn ? (
            <Link href="/account" className="hidden md:flex items-center gap-2 p-1.5 pr-4 rounded-full border border-border/50 hover:bg-muted transition-colors">
              <div className="w-8 h-8 rounded-full bg-primary/10 flex items-center justify-center text-primary font-bold">
                {user.firstName?.charAt(0) || <User className="w-4 h-4" />}
              </div>
              <span className="text-sm font-medium">{user.firstName || 'Account'}</span>
            </Link>
          ) : (
            <div className="hidden md:flex gap-2">
              <Link href="/sign-in" className="px-4 py-2 text-sm font-semibold text-foreground hover:bg-muted rounded-full transition-colors">
                Log In
              </Link>
              <Link href="/sign-up" className="px-4 py-2 text-sm font-semibold bg-primary text-primary-foreground rounded-full hover:bg-primary/90 transition-colors shadow-sm">
                Sign Up
              </Link>
            </div>
          )}
        </div>
      </div>
    </header>
  );
}

export function BottomNav() {
  const [location] = useLocation();

  if (location.startsWith('/sign-in') || location.startsWith('/sign-up')) return null;

  const navItems: NavItem[] = [
    { href: '/', icon: HomeIcon, label: 'Home' },
    { href: '/orders', icon: ListOrdered, label: 'Orders' },
    { href: '/account', icon: User, label: 'Account' }
  ];

  return (
    <div className="md:hidden fixed bottom-0 left-0 right-0 bg-card border-t border-border z-40 pb-safe">
      <div className="flex items-center justify-around px-2 h-16">
        {navItems.map((item) => {
          const isActive = location === item.href || (item.href !== '/' && location.startsWith(item.href));
          return (
            <Link key={item.href} href={item.href} aria-current={isActive ? 'page' : undefined} className="flex flex-col items-center justify-center w-full h-full gap-1">
              <div className={cn("p-1.5 rounded-xl transition-all duration-300", isActive ? "bg-primary/10 text-primary" : "text-muted-foreground")}>
                <item.icon className={cn("w-6 h-6", isActive && "stroke-[2.5px]")} />
              </div>
              <span className={cn("text-[10px] font-medium transition-colors", isActive ? "text-primary" : "text-muted-foreground")}>
                {item.label}
              </span>
            </Link>
          );
        })}
      </div>
    </div>
  );
}

export function AppLayout({ children }: { children: ReactNode }) {
  const [location] = useLocation();
  return (
    <div className="min-h-[100dvh] flex flex-col bg-background selection:bg-primary selection:text-white">
      <a href="#main-content" className="skip-link">Skip to content</a>
      <TopNav />
      <main id="main-content" tabIndex={-1} className="flex-1 w-full pb-20 md:pb-0 relative">
        {children}
      </main>
      <LegalFooter compact={location !== '/'} />
      <BottomNav />
      <RuntimeOverlay />
    </div>
  );
}