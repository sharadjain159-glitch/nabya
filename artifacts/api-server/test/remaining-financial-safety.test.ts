import assert from 'node:assert/strict';
import {test,after,before} from 'node:test';
import {randomUUID,createHmac} from 'node:crypto';
import {eq,like} from 'drizzle-orm';
import {db,pool,financialLockPool,marketplaceOrders as orders,marketplaceRides as rides,marketplacePaymentAttempts as attempts,marketplacePaymentEvents as events,marketplaceRefunds as refunds} from '@workspace/db';
import {createAdminResourceStripeRefund} from '../src/lib/stripe-refunds';
import {processStripeWebhook} from '../src/lib/stripe-connect';
import {logger} from '../src/lib/logger';
const run=`remaining-${randomUUID().slice(0,8)}`;
const oldFetch=globalThis.fetch,oldKey=process.env.STRIPE_SECRET_KEY,oldSecret=process.env.STRIPE_WEBHOOK_SECRET;
let outcome='charge_disputed',posts=0;
before(()=>{
 process.env.STRIPE_SECRET_KEY='sk_test_remaining_regressions';process.env.STRIPE_WEBHOOK_SECRET='whsec_remaining_regressions';
 globalThis.fetch=(async(input,init)=>{
  if(!String(input).startsWith('https://api.stripe.com/'))return oldFetch(input,init);
  if(init?.method==='POST'){
   posts++;
   if(outcome==='network')throw Error('private raw network information');
   const status=outcome==='server'?500:outcome==='conflict'?409:400;
   return new Response(JSON.stringify({error:{type:'invalid_request_error',code:outcome==='conflict'?'idempotency_key_in_use':outcome,message:'private raw Stripe information'}}),{status,headers:{'request-id':`req_${run.replaceAll('-','')}`}});
  }
  if(String(input).includes('/v1/refunds?'))return new Response(JSON.stringify({data:[],has_more:false}),{status:200});
  throw Error('Unexpected Stripe GET');
 }) as typeof fetch;
});
after(async()=>{
 globalThis.fetch=oldFetch;
 if(oldKey===undefined)delete process.env.STRIPE_SECRET_KEY;else process.env.STRIPE_SECRET_KEY=oldKey;
 if(oldSecret===undefined)delete process.env.STRIPE_WEBHOOK_SECRET;else process.env.STRIPE_WEBHOOK_SECRET=oldSecret;
 await db.delete(events).where(like(events.paymentId,`${run}%`));await db.delete(refunds).where(like(refunds.resourceId,`${run}%`));await db.delete(attempts).where(like(attempts.resourceId,`${run}%`));await db.delete(orders).where(like(orders.id,`${run}%`));await db.delete(rides).where(like(rides.id,`${run}%`));await pool.end();await financialLockPool.end();
});
async function fixture(type:'order'|'ride',suffix:string){
 const id=`${run}-${type}-${suffix}`,paymentId=`${id}-pay`,common={id,customerId:run,paymentId,paymentStatus:'paid',status:'pending'};
 if(type==='order')await db.insert(orders).values({...common,kind:'food',providerId:run,providerName:'Regression fixture',items:{items:[]},address:'A',subtotal:'10',deliveryFee:'2',total:'12',commission:'1.4',providerEarnings:'8.6',driverEarnings:'1.6'});
 else await db.insert(rides).values({...common,pickup:'A',destination:'B',distance:'1',duration:'5 min',fare:'12',commission:'1.68',driverEarnings:'10.32'});
 await db.insert(attempts).values({id:paymentId,resourceId:id,resourceType:type,customerId:run,status:'paid',stripeMode:'test',captureStatus:'succeeded',amountCents:1420,currency:'aud',idempotencyKey:paymentId,stripePaymentIntentId:`pi_${id}`});return id;
}
for(const type of ['order','ride'] as const)test(`${type}: a definite Stripe refund rejection records failure and audit without trapping the paid resource`,async()=>{
 outcome='charge_disputed';const id=await fixture(type,'definite'),before=posts;
 await assert.rejects(createAdminResourceStripeRefund(type,id,100,'TEST rejection','reject'),/HTTP 400/);
 const [row]=await db.select().from(refunds).where(eq(refunds.resourceId,id));assert.equal(row.status,'failed');assert.equal(row.stripeRefundId,null);
 const table=type==='order'?orders:rides;assert.equal((await db.select().from(table).where(eq(table.id,id)))[0].paymentStatus,'paid');
 const audit=await db.select().from(events).where(eq(events.paymentId,`${id}-pay`));assert.ok(audit.some(e=>e.eventType==='refund.request_rejected.charge_disputed'));
 await assert.rejects(createAdminResourceStripeRefund(type,id,100,'TEST rejection','reject'),/failed/);assert.equal(posts-before,1);
});
for(const failure of ['network','server','conflict'])test(`${failure} refund outcome stays reserved and is never classified as a definite rejection`,async()=>{
 outcome=failure;const id=await fixture('ride',failure);
 await assert.rejects(createAdminResourceStripeRefund('ride',id,100,'TEST uncertainty',failure));
 const [row]=await db.select().from(refunds).where(eq(refunds.resourceId,id));assert.equal(row.status,'processing');assert.equal(row.stripeRefundId,null);
});
function signed(event:unknown){const raw=Buffer.from(JSON.stringify(event)),timestamp=Math.floor(Date.now()/1000),signature=createHmac('sha256','whsec_remaining_regressions').update(`${timestamp}.${raw.toString()}`).digest('hex');return{raw,signature:`t=${timestamp},v1=${signature}`};}
test('a malformed signed event object is rejected before retryable accounting, avoiding a permanent 503 loop',async()=>{
 const e=signed({id:`evt_${run}_invalid`,type:'payment_intent.succeeded',livemode:false,data:{}});
 await assert.rejects(processStripeWebhook(e.raw,e.signature),(error:any)=>error.statusCode===400&&error.code==='webhook_event_invalid');
});
test('accounting failure keeps its retry response and emits only safe phase diagnostics',async()=>{
 const priorConnect=pool.connect,priorWarn=logger.warn,logs:any[]=[];
 pool.connect=(async()=>{throw Object.assign(Error('private SQL payload and credentials'),{code:'57P01'});}) as any;
 logger.warn=((fields:any)=>logs.push(fields)) as any;
 const e=signed({id:`evt_${run}_db`,type:'payment_intent.succeeded',livemode:false,data:{object:{id:`pi_${run}`,metadata:{}}}});
 try{
  await assert.rejects(processStripeWebhook(e.raw,e.signature),(error:any)=>error.statusCode===503&&error.code==='stripe_accounting_pending');
  assert.ok(logs.some(log=>log.stage==='tax_reconciliation'&&log.causeCode==='57P01'&&log.eventId===`evt_${run}_db`));
  assert.doesNotMatch(JSON.stringify(logs),/private|credentials|SQL payload|whsec_/);
 }finally{pool.connect=priorConnect;logger.warn=priorWarn;}
});
