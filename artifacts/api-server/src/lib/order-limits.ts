import policy from './public-order-policy.json';
export {policy as publicOrderPolicy};
export function newOrderLimitError(kind:string,items:{id:string;quantity:number}[],serviceCents?:number) {
  if (items.some(item=>!Number.isSafeInteger(item.quantity)||item.quantity<=0)) return {code:'invalid_quantity',error:'Quantities must be positive safe integers'};
  const counts=new Map<string,number>();
  for(const item of items)counts.set(item.id,(counts.get(item.id)??0)+item.quantity);
  const units=items.reduce((sum,item)=>sum+item.quantity,0);
  if(policy.singleBookingKinds.includes(kind)&&units!==1)return{code:'single_booking_required',error:`One ${kind==='parcel'?'parcel':'Trades job'} is allowed per booking`};
  if(policy.retailKinds.includes(kind)){
    if([...counts.values()].some(quantity=>quantity>policy.maxUnitsPerItem))return{code:'order_item_limit',error:`The launch limit is ${policy.maxUnitsPerItem} units per item`};
    if(units>policy.maxUnitsPerOrder)return{code:'order_quantity_limit',error:`The launch limit is ${policy.maxUnitsPerOrder} units per order`};
    if(serviceCents!==undefined&&serviceCents>policy.maxServiceCents)return{code:'order_value_limit',error:'The launch limit is A$500 service value, including delivery and excluding the customer fee'};
  }
  if(kind==='trades'&&serviceCents!==undefined&&serviceCents<=0)return{code:'trade_booking_fee_required',error:'This listing is quote-only. A published positive booking or call-out fee is required before payment'};
  return null;
}
