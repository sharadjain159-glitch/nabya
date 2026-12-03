type SearchableBooking = { id: string; providerName?: string; items?: Array<{ name: string }>; pickup?: string; destination?: string };

export function matchesBookingSearch(booking: SearchableBooking, query: string): boolean {
  const tokens = query.trim().toLocaleLowerCase('en-AU').split(/\s+/).filter(Boolean);
  const text = [booking.id, booking.providerName, booking.pickup, booking.destination, ...(booking.items ?? []).map(item => item.name)].filter(Boolean).join(' ').toLocaleLowerCase('en-AU');
  return tokens.every(token => text.includes(token));
}
