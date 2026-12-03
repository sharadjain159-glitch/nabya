export const CUSTOMER_PLATFORM_FEE_AUD = 2.2;

export function customerCheckoutTotal(serviceTotal: number, customerFee = CUSTOMER_PLATFORM_FEE_AUD) {
  return (Math.round(serviceTotal * 100) + Math.round(customerFee * 100)) / 100;
}
