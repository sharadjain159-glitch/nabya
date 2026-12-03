export type CustomerPreferences = {
  defaultOrdersView: 'orders' | 'rides';
};

export const DEFAULT_CUSTOMER_PREFERENCES: CustomerPreferences = {
  defaultOrdersView: 'orders',
};

function storageKey(userId: string) {
  return `nabya:customer-preferences:${userId}`;
}

export function loadCustomerPreferences(userId: string): CustomerPreferences {
  try {
    const stored = window.localStorage.getItem(storageKey(userId));
    if (!stored) return DEFAULT_CUSTOMER_PREFERENCES;
    const parsed = JSON.parse(stored) as Partial<CustomerPreferences>;
    return {
      defaultOrdersView: parsed.defaultOrdersView === 'rides' ? 'rides' : 'orders',
    };
  } catch {
    return DEFAULT_CUSTOMER_PREFERENCES;
  }
}

export function saveCustomerPreferences(
  userId: string,
  preferences: CustomerPreferences,
) {
  window.localStorage.setItem(storageKey(userId), JSON.stringify(preferences));
}