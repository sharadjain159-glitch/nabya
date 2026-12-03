import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
import {createServer,type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {eq,like} from 'drizzle-orm';
import app from '../src/app';
import {db,pool,marketplaceProviderProfiles as profiles,marketplaceProviderAccounts as accounts,marketplaceAcquisitionLeads as leads,marketplaceOrders as orders,marketplaceSupportCases as cases} from '@workspace/db';
const run=`catalog-${randomUUID().slice(0,8)}`;let server:Server,base:string;
before(async()=>{
 for(const kind of ['food','pharmacy','trades']){
  const providerId=`${run}-${kind}`,user=`${providerId}-owner`;
  await db.insert(profiles).values({providerId,kind,name:providerId,serviceArea:'Sydney',contactEmail:'fixture@example.invalid',contactPhone:'0400000000',services:[kind==='trades'?'Plumber':'Essentials'],professionalCategory:kind==='trades'?'Plumber':null,offerings:kind==='food'?Array.from({length:7},(_,index)=>({name:`Fixture item ${index}`,price:index===0?100:1})): [{name:'Fixture item',price:kind==='trades'?0:10,category:kind==='trades'?'Plumber':'Essentials'}],status:'active',isOpen:true,pharmacyComplianceAcknowledged:kind==='pharmacy'});
  await db.insert(accounts).values({providerId,clerkUserId:user,status:'active',stripeAccountId:`acct_${providerId}`,stripeAccountStatus:'active',stripeChargesEnabled:true,stripePayoutsEnabled:true,stripeDetailsSubmitted:true});
  await db.insert(leads).values({id:`${providerId}-lead`,category:kind,source:'test',stage:'active',businessName:providerId,normalizedName:providerId,linkedClerkUserId:user,linkedProviderId:providerId});
 }
 server=createServer(app);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');base=`http://127.0.0.1:${address.port}`;
});
after(async()=>{await new Promise<void>(resolve=>server.close(()=>resolve()));await db.delete(cases).where(like(cases.customerId,`${run}%`));await db.delete(orders).where(like(orders.customerId,`${run}%`));await db.delete(leads).where(like(leads.id,`${run}%`));await db.delete(accounts).where(like(accounts.providerId,`${run}%`));await db.delete(profiles).where(like(profiles.providerId,`${run}%`));await pool.end();});
test('new Food and Pharmacy providers have no invented five-star rating',async()=>{
 const bootstrap=await(await fetch(`${base}/api/bootstrap`)).json() as any;
 for(const [kind,items] of [['food',bootstrap.restaurants],['pharmacy',bootstrap.pharmacies]] as const){const provider=items.find((p:any)=>p.id===`${run}-${kind}`);assert.ok(provider);assert.equal(provider.rating,0);}
});
test('Parcel sizes use whole words and reject ambiguous catalogue offerings',async()=>{
 const {parcelOfferingSize}=await import('../src/lib/parcel-contract');
 assert.equal(parcelOfferingSize({name:'Small Parcel Delivery',category:'Small parcels'}),'small');
 assert.equal(parcelOfferingSize({name:'Small or large parcel'}),undefined);
 assert.equal(parcelOfferingSize({name:'Smaller parcel'}),undefined);
});
const body={kind:'parcel',providerId:'parcel-local',providerName:'Parcel fixture',items:[{id:'parcel-small',name:'Small parcel',quantity:1,price:9.99}],address:'2 Hunter St, Newcastle NSW',pickupAddress:'1 King St, Newcastle NSW',deliveryAddress:'2 Hunter St, Newcastle NSW',deliveryFee:0,parcelSize:'small'};
for(const [name,patch] of [
 ['missing pickup',{pickupAddress:''}],['invalid size',{parcelSize:'giant'}],['size/item mismatch',{parcelSize:'large'}],['oversized description',{description:'x'.repeat(2001)}],
] as const)test(`Parcel rejects ${name} before persisting a draft`,async()=>{
 const response=await fetch(`${base}/api/orders`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':run},body:JSON.stringify({...body,...patch})});assert.equal(response.status,400,JSON.stringify(await response.json()));
});

for(const [name,items] of [
 ['per-item cap',[{id:`${run}-food-offering-2`,name:'Fixture',price:1,quantity:11}]],
 ['total units',Array.from({length:6},(_,i)=>({id:`${run}-food-offering-${i+2}`,name:'Fixture',price:1,quantity:10}))],
 ['value using catalogue prices',[{id:`${run}-food-offering-1`,name:'Fixture',price:0.01,quantity:6}]],
 ['duplicate item bypass',[{id:`${run}-food-offering-2`,name:'Fixture',price:1,quantity:10},{id:`${run}-food-offering-2`,name:'Fixture',price:1,quantity:1}]],
] as const)test(`approved retail limits reject ${name}`,async()=>{
 const response=await fetch(`${base}/api/orders`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':run},body:JSON.stringify({kind:'food',providerId:`${run}-food`,providerName:'Fixture',items,address:'Sydney',deliveryFee:0})});assert.equal(response.status,400,JSON.stringify(await response.json()));
});
test('zero-price Trades stays an enquiry and never creates a payment draft',async()=>{
 const response=await fetch(`${base}/api/orders`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':run},body:JSON.stringify({kind:'trades',providerId:`${run}-trades`,providerName:'Fixture',items:[{id:`${run}-trades-offering-1`,name:'Quote on site',price:0,quantity:1}],tradeCategory:'Plumber',address:'Sydney',deliveryFee:0})});assert.equal(response.status,409);assert.equal((await response.json() as any).code,'trade_booking_fee_required');
});
test('A$500 service value remains bookable with its separate customer fee',async()=>{
 const response=await fetch(`${base}/api/orders`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':run},body:JSON.stringify({kind:'food',providerId:`${run}-food`,providerName:'Fixture',items:[{id:`${run}-food-offering-1`,name:'Fixture',price:100,quantity:5}],address:'Sydney',deliveryFee:0})});assert.equal(response.status,201);assert.equal((await response.json() as any).total,500);
});
test('new Parcel booking freezes transport-only completion-held accounting',async()=>{
 const response=await fetch(`${base}/api/orders`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':run},body:JSON.stringify(body)});
 assert.equal(response.status,201,JSON.stringify(await response.clone().json()));
 const created=await response.json() as any;
 const [row]=await db.select().from(orders).where(eq(orders.id,created.id));
 assert.equal(row.deliverySettlementPolicy,'parcel_completion_v1');
 assert.equal(Number(row.providerEarnings),0);
 assert.equal(Number(row.commission),0);
 const gross=Math.round(Number(row.total)*100),retained=Math.round(gross*0.2);
 assert.equal(Math.round(Number(row.driverEarnings)*100),gross-retained);
 assert.equal((row.items as any).metadata.courierCommissionCents,retained);
});
