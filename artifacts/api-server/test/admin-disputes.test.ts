import assert from 'node:assert/strict';
import {test,before,after} from 'node:test';
import {createServer,type Server} from 'node:http';
import {randomUUID} from 'node:crypto';
import {like} from 'drizzle-orm';
import app from '../src/app';
import {ListAdminPaymentDisputesResponse,GetAdminPaymentDisputeResponse} from '@workspace/api-zod';
import {db,pool,marketplacePaymentAttempts as payments,marketplacePaymentDisputes as disputes} from '@workspace/db';
const run=`disputes-${randomUUID().slice(0,8)}`,safe=run.replaceAll('-','');
const resourceId=`${run}-order`,paymentId=`${run}-test-pay`,disputeId=`${run}-a`,stripeId=`du_${safe}`,pi=`pi_${safe}`,charge=`ch_${safe}`;
let server:Server,base:string,reads=0,variant='valid';const originalFetch=globalThis.fetch,originalKey=process.env.STRIPE_SECRET_KEY;
const headers={'x-test-user-id':run,'x-test-role':'admin'};
const due=Math.floor(Date.now()/1000)+3600;
before(async()=>{
 process.env.STRIPE_SECRET_KEY='sk_test_dispute_readonly';
 for(const [suffix,mode] of [['test','test'],['live','live'],['null',null]] as const){
  const id=`${run}-${suffix}-pay`;
  await db.insert(payments).values({id,resourceType:'order',resourceId,customerId:run,amountCents:1200,currency:'aud',idempotencyKey:id,status:'disputed',captureStatus:'succeeded',stripeMode:mode,stripePaymentIntentId:pi,stripeChargeId:charge});
  await db.insert(disputes).values({id:`${run}-${suffix==='test'?'a':suffix}`,paymentId:id,resourceType:'order',resourceId,status:'open',reason:'fraudulent',amountCents:500,stripeDisputeId:suffix==='test'?stripeId:null,createdAt:new Date('2026-11-09T00:00:00Z')});
 }
 await db.insert(disputes).values({id:`${run}-b`,paymentId,resourceType:'order',resourceId,status:'closed',reason:'duplicate',amountCents:100,createdAt:new Date('2026-11-09T00:00:00Z')});
 await db.insert(disputes).values({id:`${run}-mismatch`,paymentId,resourceType:'ride',resourceId,status:'open',reason:'duplicate',amountCents:100});
 globalThis.fetch=(async(input,init)=>{
  const url=new URL(input instanceof Request?input.url:String(input));
  if(url.hostname!=='api.stripe.com')return originalFetch(input,init);
  reads++;assert.equal(init?.method??'GET','GET');
  if(variant==='network')throw Error('PRIVATE upstream credentials');
  if(url.pathname===`/v1/charges/${charge}`)return new Response(JSON.stringify({id:charge,livemode:false,payment_intent:pi,amount:1200,currency:'aud'}));
  assert.equal(url.pathname,`/v1/disputes/${stripeId}`);
  return new Response(JSON.stringify({id:stripeId,livemode:variant==='mode',payment_intent:variant==='pi'?'pi_other':variant==='legacy'?null:pi,
   charge:variant==='charge'?'ch_other':charge,amount:variant==='amount'?501:500,currency:variant==='currency'?'usd':'aud',status:'needs_response',
   evidence_details:{due_by:variant==='deadline'?'invalid':due,has_evidence:false,past_due:false},evidence:{customer_name:'PRIVATE customer',customer_email_address:'PRIVATE@example.invalid'}}));
 }) as typeof fetch;
 server=createServer(app);await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');base=`http://127.0.0.1:${address.port}`;
});
after(async()=>{globalThis.fetch=originalFetch;if(originalKey===undefined)delete process.env.STRIPE_SECRET_KEY;else process.env.STRIPE_SECRET_KEY=originalKey;await new Promise<void>(resolve=>server.close(()=>resolve()));await db.delete(disputes).where(like(disputes.id,`${run}%`));await db.delete(payments).where(like(payments.id,`${run}%`));await pool.end();});
const path=`/api/admin/payments/disputes?resourceId=${resourceId}`;
test('dispute reads require admin before exposing data or contacting Stripe',async()=>{
 for(const auth of [{},{'x-test-user-id':run,'x-test-role':'customer'},{'x-test-user-id':run,'x-test-role':'provider'}]){
  const response=await fetch(base+`/api/admin/payments/disputes/${disputeId}`,{headers:auth});assert.ok([401,404].includes(response.status));
 }
 assert.equal(reads,0);
});
test('dispute queue filters active mode and linked resource, with deterministic pagination',async()=>{
 const response=await fetch(base+path,{headers});assert.equal(response.status,200);const rows=await response.json() as any[];assert.equal(ListAdminPaymentDisputesResponse.safeParse(rows).success,true);assert.deepEqual(rows.map(row=>row.id),[disputeId,`${run}-b`]);assert.ok(rows.every(row=>row.stripeMode==='test'));
 const page=await fetch(base+path+'&limit=1&offset=1',{headers});assert.deepEqual((await page.json() as any[]).map(row=>row.id),[`${run}-b`]);assert.equal(reads,0);
});
test('foreign-mode, unknown and mismatched resource references are hidden before Stripe lookup',async()=>{
 const prior=reads;
 for(const id of [`${run}-live`,`${run}-null`,`${run}-mismatch`,`${run}-missing`])assert.equal((await fetch(base+`/api/admin/payments/disputes/${id}`,{headers})).status,404);
 assert.equal(reads,prior);
});
test('dispute queue rejects invalid or unbounded pagination',async()=>{
 for(const query of ['limit=0','limit=101','offset=-1','offset=1000001','limit=1.5'])assert.equal((await fetch(base+path+'&'+query,{headers})).status,400);
});
test('verified current Stripe deadline is projected without customer evidence or financial writes',async()=>{
 variant='valid';const before=await db.select().from(disputes).where(like(disputes.id,`${run}%`));
 const response=await fetch(base+`/api/admin/payments/disputes/${disputeId}`,{headers});assert.equal(response.status,200);const detail=await response.json() as any;
 assert.equal(GetAdminPaymentDisputeResponse.safeParse(detail).success,true);assert.equal(detail.verification,'verified');assert.equal(detail.stripeStatus,'needs_response');assert.equal(detail.dueAt,new Date(due*1000).toISOString());assert.equal(detail.needsResponse,true);assert.equal(detail.hasEvidence,false);assert.doesNotMatch(JSON.stringify(detail),/PRIVATE|customer_name|customer_email_address/);
 assert.deepEqual(await db.select().from(disputes).where(like(disputes.id,`${run}%`)),before);
});
test('legacy dispute without a PaymentIntent proves its stored charge linkage with GET only',async()=>{
 variant='legacy';const prior=reads;const response=await fetch(base+`/api/admin/payments/disputes/${disputeId}`,{headers});assert.equal(response.status,200);assert.equal((await response.json() as any).verification,'verified');assert.equal(reads-prior,2);
});
for(const mismatch of ['pi','charge','amount','currency','mode','deadline'])test(`dispute refresh rejects ${mismatch} mismatch`,async()=>{
 variant=mismatch;const response=await fetch(base+`/api/admin/payments/disputes/${disputeId}`,{headers});assert.ok([409,503].includes(response.status));assert.doesNotMatch(await response.text(),/PRIVATE/);
});
test('upstream failure is controlled and an unlinked local dispute never triggers a Stripe request',async()=>{
 variant='network';const response=await fetch(base+`/api/admin/payments/disputes/${disputeId}`,{headers});assert.equal(response.status,503);assert.doesNotMatch(await response.text(),/PRIVATE/);
 const prior=reads;const unlinked=await fetch(base+`/api/admin/payments/disputes/${run}-b`,{headers});assert.equal(unlinked.status,200);assert.equal((await unlinked.json() as any).verification,'unlinked');assert.equal(reads,prior);
});
