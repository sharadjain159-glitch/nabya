import assert from 'node:assert/strict';
import {test} from 'node:test';
import {readFileSync} from 'node:fs';
import {findParcelOffering,waitingForOrder,ratingLabel} from '../src/lib/catalog-workflows';
const source=(name:string)=>readFileSync(new URL(`../src/${name}`,import.meta.url),'utf8');
test('parcel selection never silently substitutes a differently sized offering',()=>{
 const items=[{id:'small',name:'Small parcel',category:'Delivery',price:10}];
 assert.equal(findParcelOffering(items,'small')?.id,'small');assert.equal(findParcelOffering(items,'large'),undefined);
});
test('provider/pharmacist decisions are not described as a driver search',()=>{
 assert.match(waitingForOrder('pharmacy','pending'),/pharmacy/i);assert.doesNotMatch(waitingForOrder('food','pending'),/driver|courier/i);assert.match(waitingForOrder('food','ready'),/courier/i);assert.match(waitingForOrder('trades','in_transit'),/way/i);
});
test('missing and invalid ratings never appear as five-star reviews',()=>{assert.equal(ratingLabel(0),'Not yet rated');assert.equal(ratingLabel(NaN),'Not yet rated');assert.equal(ratingLabel(4.8),'4.8');});
test('Parcel hooks precede conditional errors so the retry keeps hook order',()=>{
 const page=source('pages/parcel.tsx');assert.ok(page.indexOf('const [providerId')<page.indexOf('if (isError)'));
});
test('all draft checkout callers open a window before asynchronous resource creation and handle blocked popups',()=>{
 for(const file of ['pages/parcel.tsx','pages/pharmacy.tsx','pages/laundry.tsx','pages/trades.tsx','pages/ride.tsx','components/marketplace-browse.tsx']){
  const page=source(file);const mutation=page.search(/create(?:Order|Ride)\.mutate\(/);assert.ok(page.indexOf('openCheckoutWindow()')<mutation&&page.indexOf('openCheckoutWindow()')>=0,file);assert.match(page,/checkoutWithSameTabFallback/);
 }
});

test('approved retail policy prevents incrementing past quantity and service-value limits', async()=>{
 const {canAddRetailItem,retailCartError}=await import('../src/lib/order-limits');
 assert.equal(canAddRetailItem('food',[{id:'a',quantity:10,price:1}],{id:'a',price:1}),false);
 assert.equal(retailCartError('shopping',[{id:'a',quantity:5,price:100}]),null);
 assert.match(retailCartError('shopping',[{id:'a',quantity:5,price:100}],0.01)!,/500/);
 assert.equal(canAddRetailItem('grocery',Array.from({length:5},(_,i)=>({id:String(i),quantity:10,price:1})),{id:'new',price:1}),false);
});

test('HTML server failures never turn into raw SQL or markup in user-facing API errors',async()=>{
 const { customFetch } = await import('../../../lib/api-client-react/src/custom-fetch');
 const original=globalThis.fetch;
 try{globalThis.fetch=async()=>new Response('<!DOCTYPE html><html><pre>Failed query: select private values</pre></html>',{status:500,statusText:'Internal Server Error',headers:{'content-type':'text/html'}});
 await assert.rejects(()=>customFetch('/api/admin/providers'),(error:Error)=>{assert.doesNotMatch(error.message,/<html|DOCTYPE|select private/);assert.match(error.message,/retry|unavailable/i);return true;});
 }finally{globalThis.fetch=original;}
});

test('application menus offer legal next steps and route provider activation to profile review',async()=>{
 const{acquisitionStageOptions}=await import('../src/lib/admin-navigation');
 assert.deepEqual(acquisitionStageOptions('information_submitted',true),['under_review','more_information_required']);
 assert.deepEqual(acquisitionStageOptions('active',true),[]);
 assert.ok(!acquisitionStageOptions('under_review',true).includes('approved'));
 assert.ok(!acquisitionStageOptions('suspended',true).includes('active'));
 assert.deepEqual(acquisitionStageOptions('unknown',false),[]);
});
