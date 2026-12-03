import React from 'react';
import { MarketplaceBrowse } from '@/components/marketplace-browse';
import { ShoppingBasket } from 'lucide-react';

export default function GroceryPage() {
  return (
    <MarketplaceBrowse
      kind="grocery"
      title="Grocery Delivery"
      subtitle="Fresh produce and daily essentials from independent local grocers."
      icon={ShoppingBasket}
      colorClass="bg-green-100"
      textClass="text-green-700"
    />
  );
}