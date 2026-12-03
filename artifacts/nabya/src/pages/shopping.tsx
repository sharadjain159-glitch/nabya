import React from 'react';
import { MarketplaceBrowse } from '@/components/marketplace-browse';
import { ShoppingBag } from 'lucide-react';

export default function ShoppingPage() {
  return (
    <MarketplaceBrowse
      kind="shopping"
      title="Retail Shopping"
      subtitle="Discover local boutiques and specialty stores. Delivered to your door."
      icon={ShoppingBag}
      colorClass="bg-pink-100"
      textClass="text-pink-700"
    />
  );
}