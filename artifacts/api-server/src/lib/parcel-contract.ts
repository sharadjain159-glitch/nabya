export const PARCEL_DESCRIPTION_LIMIT = 2000;
export const PARCEL_SIZES = ['small', 'medium', 'large'] as const;
export function parcelOfferingSize(item: { name: string; category?: string }) {
  const words = `${item.name} ${item.category ?? ''}`.toLowerCase();
  const sizes = PARCEL_SIZES.filter(size => new RegExp(`\\b${size}\\b`).test(words));
  return sizes.length === 1 ? sizes[0] : undefined;
}
export function parcelInputError(input: {pickupAddress?:string;deliveryAddress?:string;parcelSize?:string;description?:string}) {
  if (!input.pickupAddress?.trim() || !input.deliveryAddress?.trim()) return 'Parcel pickup and delivery addresses are required';
  if (input.pickupAddress.length > 500 || input.deliveryAddress.length > 500) return 'Parcel addresses must be at most 500 characters';
  if (!PARCEL_SIZES.includes(input.parcelSize as typeof PARCEL_SIZES[number])) return 'Choose a valid parcel size: small, medium or large';
  if ((input.description?.length ?? 0) > PARCEL_DESCRIPTION_LIMIT) return `Parcel descriptions must be at most ${PARCEL_DESCRIPTION_LIMIT} characters`;
  return null;
}
