// Public approved launch policy is shared with the authoritative API.
import policy from '../../../api-server/src/lib/public-order-policy.json';
export {policy as publicOrderPolicy};
type Item={id:string;price:number;quantity:number};
export function retailCartError(kind:string|null,items:Item[],deliveryFee=0):string|null {
  if(!kind||!policy.retailKinds.includes(kind))return null;
  const counts=new Map<string,number>();for(const item of items)counts.set(item.id,(counts.get(item.id)??0)+item.quantity);
  if([...counts.values()].some(quantity=>quantity>policy.maxUnitsPerItem))return `Maximum ${policy.maxUnitsPerItem} units per item`;
  if(items.reduce((sum,item)=>sum+item.quantity,0)>policy.maxUnitsPerOrder)return `Maximum ${policy.maxUnitsPerOrder} units per order`;
  const cents=items.reduce((sum,item)=>sum+Math.round(item.price*100)*item.quantity,Math.round(deliveryFee*100));
  return cents>policy.maxServiceCents?'Maximum A$500 service value including delivery, before the customer fee':null;
}
export function canAddRetailItem(kind:string|null,items:Item[],item:{id:string;price:number},deliveryFee=0){
 const existing=items.some(row=>row.id===item.id);
 const next=existing?items.map(row=>row.id===item.id?{...row,quantity:row.quantity+1}:row):[...items,{...item,quantity:1}];
 return retailCartError(kind,next,deliveryFee)===null;
}
