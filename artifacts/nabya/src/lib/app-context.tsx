import { canAddRetailItem } from './order-limits';
import React, { createContext, useContext, useState, useEffect, ReactNode } from 'react';

export type CartKind = 'food' | 'pharmacy' | 'grocery' | 'laundry' | 'shopping';

type CartItem = {
  id: string;
  name: string;
  price: number;
  quantity: number;
  image?: string;
  otc?: boolean;
};

interface AppContextType {
  // Cart state
  cart: {
    items: CartItem[];
    providerId: string | null;
    providerName: string | null;
    kind: CartKind | null;
  };
  addToCart: (item: any, providerId: string, providerName: string, kind: CartKind) => void;
  removeFromCart: (itemId: string) => void;
  clearCart: () => void;
}

const AppContext = createContext<AppContextType | undefined>(undefined);
const cartKinds: CartKind[] = ['food', 'pharmacy', 'grocery', 'laundry', 'shopping'];
const emptyCart = { items: [], providerId: null, providerName: null, kind: null } as AppContextType['cart'];

function isValidCart(value: unknown): value is AppContextType['cart'] {
  if (!value || typeof value !== 'object') return false;
  const cart = value as AppContextType['cart'];
  const hasValidItems = Array.isArray(cart.items) &&
    (cart.kind === null || cartKinds.includes(cart.kind)) &&
    (cart.providerId === null || typeof cart.providerId === 'string') &&
    (cart.providerName === null || typeof cart.providerName === 'string') &&
    cart.items.every((item) => typeof item?.id === 'string' && typeof item.name === 'string' &&
      Number.isFinite(item.price) && Number.isInteger(item.quantity) && item.quantity > 0);
  return hasValidItems &&
    (cart.kind !== 'pharmacy' || cart.items.every((item) => item.otc === true));
}

export function AppProvider({ children }: { children: ReactNode }) {
  const [cart, setCart] = useState<AppContextType['cart']>(emptyCart);

  // Load from local storage
  useEffect(() => {
    const savedCart = localStorage.getItem('nabya-cart');
    if (savedCart) {
      try {
        const parsedCart: unknown = JSON.parse(savedCart);
        if (isValidCart(parsedCart)) setCart(parsedCart);
        else localStorage.removeItem('nabya-cart');
      } catch {
        localStorage.removeItem('nabya-cart');
      }
    }
  }, []);

  const addToCart = (item: any, providerId: string, providerName: string, kind: CartKind) => {
    if (kind === 'pharmacy' && item?.otc !== true) return;
    setCart(prev => {
      const current = prev.providerId === providerId ? prev.items : [];
      if (!canAddRetailItem(kind, current, item)) return prev;
      // Enforce single provider per cart
      if (prev.providerId && prev.providerId !== providerId) {
        const newCart = {
          items: [{ ...item, quantity: 1 }],
          providerId,
          providerName,
          kind
        };
        localStorage.setItem('nabya-cart', JSON.stringify(newCart));
        return newCart;
      }

      const existing = prev.items.find(i => i.id === item.id);
      let newItems;
      if (existing) {
        newItems = prev.items.map(i => i.id === item.id ? { ...i, quantity: i.quantity + 1 } : i);
      } else {
        newItems = [...prev.items, { ...item, quantity: 1 }];
      }

      const newCart = {
        items: newItems,
        providerId,
        providerName,
        kind
      };
      localStorage.setItem('nabya-cart', JSON.stringify(newCart));
      return newCart;
    });
  };

  const removeFromCart = (itemId: string) => {
    setCart(prev => {
      const existing = prev.items.find(i => i.id === itemId);
      let newItems;
      if (existing && existing.quantity > 1) {
        newItems = prev.items.map(i => i.id === itemId ? { ...i, quantity: i.quantity - 1 } : i);
      } else {
        newItems = prev.items.filter(i => i.id !== itemId);
      }
      const newCart = {
        ...prev,
        items: newItems,
        ...(newItems.length === 0 ? { providerId: null, providerName: null, kind: null } : {})
      };
      localStorage.setItem('nabya-cart', JSON.stringify(newCart));
      return newCart;
    });
  };

  const clearCart = () => {
    const newCart = { items: [], providerId: null, providerName: null, kind: null };
    setCart(newCart);
    localStorage.removeItem('nabya-cart');
  };

  return (
    <AppContext.Provider value={{ cart, addToCart, removeFromCart, clearCart }}>
      {children}
    </AppContext.Provider>
  );
}

export function useAppContext() {
  const context = useContext(AppContext);
  if (context === undefined) {
    throw new Error('useAppContext must be used within an AppProvider');
  }
  return context;
}
