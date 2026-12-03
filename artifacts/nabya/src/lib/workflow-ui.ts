/** Preserve the saved menu while the profile form edits its first offering. */
export function updateFirstOffering<T extends { name: string; price: number }>(
  offerings: T[], edited: { name: string; price: number; description?: string; category?: string },
): T[] {
  return [{ ...offerings[0], ...edited } as T, ...offerings.slice(1)];
}

export function isActiveProviderOrder(status: string) {
  return ['pending', 'review', 'accepted', 'pickup_ready', 'picked_up', 'at_provider', 'preparing', 'ready', 'in_transit', 'return_picked_up', 'returning'].includes(status);
}

export function sparklinePoints(data: number[]) {
  if (!data.length) return '';
  if (data.length === 1) return '0,50 100,50';
  const max = Math.max(...data);
  const min = Math.min(...data);
  const range = max - min || 1;
  return data.map((value, index) => `${data.length === 1 ? 50 : index / (data.length - 1) * 100},${100 - (value - min) / range * 100}`).join(' ');
}
