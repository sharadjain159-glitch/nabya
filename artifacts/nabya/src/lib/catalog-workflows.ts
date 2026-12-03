export function findParcelOffering<T extends {name:string;category?:string}>(items:T[],size:string):T|undefined {
  return items.find(item => {
    const words = `${item.name} ${item.category ?? ''}`.toLowerCase();
    const matches = ['small','medium','large'].filter(value => new RegExp(`\\b${value}\\b`).test(words));
    return matches.length === 1 && matches[0] === size;
  });
}
export function ratingLabel(rating:number|undefined|null) {
  return typeof rating === 'number' && Number.isFinite(rating) && rating > 0 && rating <= 5 ? rating.toFixed(1) : 'Not yet rated';
}
export function waitingForOrder(kind:string,status:string) {
  if (kind === 'trades') return status === 'in_transit' ? 'Your provider is on the way.' : status === 'accepted' ? 'Your provider has accepted this job.' : 'Waiting for the provider to accept your job.';
  if (kind === 'pharmacy' && ['pending','review'].includes(status)) return 'Waiting for the pharmacy to review and approve supply.';
  if (['pending','review'].includes(status) && kind !== 'parcel') return 'Waiting for the provider to accept your order.';
  if (['accepted','preparing','at_provider'].includes(status)) return 'The provider is preparing your order.';
  if (['pending','ready','pickup_ready'].includes(status)) return 'Waiting for a courier to accept pickup.';
  return 'Your delivery is in progress.';
}
