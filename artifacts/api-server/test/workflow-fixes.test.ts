import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import { before, after, test } from "node:test";
import { eq, like } from "drizzle-orm";
import app from "../src/app";
import { db, pool, marketplaceOrders as orders, marketplaceRides as rides, marketplacePaymentAttempts as attempts, marketplacePaymentReviewFlags as flags, marketplaceRefunds as refunds, marketplacePaymentEvents as events } from "@workspace/db";
import { createStripeCheckout, processStripeWebhook } from "../src/lib/stripe-connect";
import { scanForOrphanedPaidAttempts } from "../src/lib/orphaned-payments";

const run = `wf-${randomUUID().slice(0,8)}`;
const customerId = `${run}-customer`;
const originalFetch = globalThis.fetch;
const originalKey = process.env.STRIPE_SECRET_KEY;
const sessions = new Map<string, Record<string, unknown>>();
let expires = 0;
let onExpire: (() => Promise<void>) | null = null;
let onCreate: (() => Promise<void>) | null = null;
const priorDomain = process.env.REPLIT_DEV_DOMAIN;
const priorWebhookSecret = process.env.STRIPE_WEBHOOK_SECRET;
let server: Server;
let base: string;
before(async () => {
  process.env.REPLIT_DEV_DOMAIN = "checkout-test.replit.dev";
  process.env.STRIPE_WEBHOOK_SECRET = "whsec_workflow_fixture";
  process.env.STRIPE_SECRET_KEY = "sk_test_workflow_fixture";
  globalThis.fetch = (async (input, init) => {
    const url = String(input);
    if (!url.startsWith("https://api.stripe.com/")) return originalFetch(input, init);
    if (url.endsWith('/checkout/sessions') && init?.method === 'POST') {
      if (onCreate) await onCreate();
      const body = new URLSearchParams(String(init.body));
      const id = `cs_test_${body.get('metadata[payment_id]')}`;
      const session = {id, livemode:false,status:'open',payment_status:'unpaid',url:`https://checkout.stripe.com/c/pay/${id}`,success_url:body.get('success_url'),cancel_url:body.get('cancel_url')};
      sessions.set(id,session);
      return new Response(JSON.stringify(session),{status:200});
    }
    const parts = new URL(url).pathname.split("/");
    const id = parts[4];
    const session = sessions.get(id);
    if (!session || session.unknown) return new Response(JSON.stringify({error:{message:"uncertain"}}), {status:503});
    if (parts[5] === "expire") {
      expires++;
      if (onExpire) await onExpire();
      if (session.status !== "open") return new Response("{}", {status:400});
      session.status = "expired";
    }
    return new Response(JSON.stringify(session), {status:200});
  }) as typeof fetch;
  server = createServer(app);
  await new Promise<void>(resolve => server.listen(0,"127.0.0.1",resolve));
  const address = server.address();
  assert.ok(address && typeof address !== "string");
  base = `http://127.0.0.1:${address.port}`;
});
after(async () => {
  globalThis.fetch = originalFetch;
  if (priorDomain === undefined) delete process.env.REPLIT_DEV_DOMAIN; else process.env.REPLIT_DEV_DOMAIN = priorDomain;
  if (priorWebhookSecret === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = priorWebhookSecret;
  if (originalKey === undefined) delete process.env.STRIPE_SECRET_KEY; else process.env.STRIPE_SECRET_KEY = originalKey;
  await new Promise<void>(resolve => server.close(() => resolve()));
  await db.delete(flags).where(like(flags.resourceId, `${run}%`));
  await db.delete(refunds).where(like(refunds.paymentId, `${run}%`));
  await db.delete(events).where(like(events.paymentId, `${run}%`));
  // Checkout uses generated ids, so remove its event and attempt by resource too.
  const generated = await db.select({id:attempts.id}).from(attempts).where(like(attempts.resourceId, `${run}%`));
  for (const row of generated) await db.delete(events).where(eq(events.paymentId,row.id));
  await db.delete(attempts).where(like(attempts.resourceId, `${run}%`));
  await db.delete(attempts).where(like(attempts.id, `${run}%`));
  await db.delete(orders).where(like(orders.id, `${run}%`));
  await db.delete(rides).where(like(rides.id, `${run}%`));
  await pool.end();
});
async function fixture(type: "order" | "ride", suffix: string, state?: string, extra: Record<string, any> = {}) {
  const id = `${run}-${type}-${suffix}`;
  const paymentId = state ? `${id}-pay` : null;
  const common = {id, customerId, status:"awaiting_payment", paymentStatus: state === "paid" ? "paid" : "failed", paymentId, ...extra};
  if (type === "order") await db.insert(orders).values({kind:"food",providerId:"res-1",providerName:"Fixture",items:{items:[]},address:"A",subtotal:"10",deliveryFee:"2",total:"12",commission:"1.4",providerEarnings:"8.6",driverEarnings:"1.6",...common});
  else await db.insert(rides).values({pickup:"A",destination:"B",distance:"5",duration:"10 min",fare:"12",commission:"1.68",driverEarnings:"10.32",...common});
  if (state) {
    const sessionId = `cs_test_${paymentId}`;
    sessions.set(sessionId, {id:sessionId,livemode:false,status:state === "paid" ? "complete" : state === "expired" ? "expired" : "open",payment_status:state === "paid" ? "paid" : "unpaid",unknown:state === "unknown",metadata:{payment_id:paymentId,resource_type:type,resource_id:id}});
    await db.insert(attempts).values({id:paymentId!,resourceType:type,resourceId:id,customerId,idempotencyKey:paymentId!,amountCents:1420,currency:"aud",stripeMode:"test",stripeCheckoutSessionId:state === "unconfirmed" ? null : sessionId,status:state === "paid" ? "paid" : "failed",captureStatus:state === "paid" ? "succeeded" : "not_started"});
  }
  return id;
}
async function patch(type:string,id:string,status:string,user=customerId,role="customer") {
  const response=await fetch(`${base}/api/${type}s/${id}/status`,{method:"PATCH",headers:{"content-type":"application/json","x-test-user-id":user,"x-test-role":role,"x-test-provider-id":"res-1"},body:JSON.stringify({status})});
  return {status:response.status, body:await response.json() as any};
}
for (const type of ["order","ride"] as const) {
  test(`${type}: never-attempted cancellation is idempotent`,async()=>{
    const id=await fixture(type,"draft");
    assert.equal((await patch(type,id,"cancelled")).status,200);
    assert.equal((await patch(type,id,"cancelled")).status,200);
  });
  for(const state of ["open","expired"]) test(`${type}: cancels ${state} session even after failed authentication`,async()=>{
    const id=await fixture(type,state,state);
    const before=expires;
    const result=await patch(type,id,"cancelled");
    assert.equal(result.status,200,JSON.stringify(result.body));
    assert.equal(result.body.status,"cancelled");
    assert.equal(expires-before,state === "open" ? 1 : 0);
    assert.equal((await patch(type,id,"cancelled")).status,200);
  });
  for(const state of ["paid","unknown","unconfirmed"]) test(`${type}: ${state} outcome requires review`,async()=>{
    const id=await fixture(type,state,state);
    assert.equal((await patch(type,id,"cancelled")).status,409);
    assert.equal((await patch(type,id,"cancelled","other-customer")).status,404);
  });
  test(`${type}: detached unconfirmed attempt prevents unsafe draft cancellation`,async()=>{
    const id=await fixture(type,"detached","unconfirmed");
    const table=type === "order" ? orders : rides;
    await db.update(table).set({paymentId:null}).where(eq(table.id,id));
    assert.equal((await patch(type,id,"cancelled")).status,409);
  });
}
test("paid rejection records exactly one review flag, and scanning repairs missed flags without refunding",async()=>{
  const id=await fixture("order","rejected","paid",{status:"pending"});
  const result=await patch("order",id,"rejected",`${run}-admin`,"admin");
  assert.equal(result.status,200,JSON.stringify(result.body));
  await patch("order",id,"rejected",`${run}-admin`,"admin");
  await scanForOrphanedPaidAttempts();
  await scanForOrphanedPaidAttempts();
  const rows=await db.select().from(flags).where(eq(flags.resourceId,id));
  assert.equal(rows.length,1);
  assert.equal(rows[0].reason,"provider_rejected_paid_order");
  assert.deepEqual(await db.select().from(refunds).where(eq(refunds.paymentId,`${id}-pay`)),[]);
  const missed=await fixture("order","missed","paid",{status:"rejected"});
  await scanForOrphanedPaidAttempts();
  assert.equal((await db.select().from(flags).where(eq(flags.resourceId,missed))).length,1);
});
test("payment lookup finds old transactions with exact resourceId and preserves array response",async()=>{
  const id=await fixture("ride","old-payment","paid",{createdAt:new Date(0)});
  for(let i=0;i<51;i++) await fixture("ride",`new-${i}`,"paid");
  const response=await fetch(`${base}/api/admin/payments/orders?resourceId=${id}&limit=5&offset=0`,{headers:{"x-test-user-id":`${run}-admin`,"x-test-role":"admin"}});
  const result=await response.json() as any[];
  assert.ok(Array.isArray(result));
  assert.equal(result.length,1);
  assert.equal(result[0].orderId,id);
  const page=await fetch(`${base}/api/admin/payments/orders?limit=100&offset=50`,{headers:{"x-test-user-id":`${run}-admin`,"x-test-role":"admin"}});
  assert.ok((await page.json() as any[]).some(row=>row.orderId === id));
});

function gate() {
  let release!: () => void;
  const promise=new Promise<void>(resolve => {release=resolve;});
  return {promise,release};
}
for(const type of ['order','ride'] as const) test(`${type}: payment completion racing with expiration keeps the resource paid and uncancelled`,async()=>{
  const id=await fixture(type,'capture-race','open');
  const entered=gate(), release=gate();
  onExpire=async()=>{entered.release();await release.promise;};
  const cancelling=patch(type,id,'cancelled');
  await entered.promise;
  const session=sessions.get(`cs_test_${id}-pay`)!;
  session.status='complete';session.payment_status='paid';
  const raw=Buffer.from(JSON.stringify({id:`evt_${id}`,type:'checkout.session.completed',livemode:false,data:{object:{...session,amount_total:1420,currency:'aud',metadata:{payment_id:`${id}-pay`,resource_type:type,resource_id:id}}}}));
  const timestamp=Math.floor(Date.now()/1000);
  const signature=createHmac('sha256','whsec_workflow_fixture').update(`${timestamp}.${raw.toString()}`).digest('hex');
  const completing=processStripeWebhook(raw,`t=${timestamp},v1=${signature}`);
  release.release();
  assert.equal((await cancelling).status,409);
  await completing;onExpire=null;
  const table=type === 'order' ? orders : rides;
  const [resource]=await db.select().from(table).where(eq(table.id,id));
  assert.equal(resource.paymentStatus,'paid');
  assert.notEqual(resource.status,'cancelled');
});
test('cancellation coordinates with a Checkout Session POST in flight, and prevents subsequent checkout',async()=>{
  const id=await fixture('ride','checkout-race');
  const entered=gate(), release=gate();
  onCreate=async()=>{entered.release();await release.promise;};
  const checkout=createStripeCheckout('ride',id,customerId,`${id}-checkout`,undefined,undefined);
  await entered.promise;
  assert.equal((await patch('ride',id,'cancelled')).status,409);
  release.release();await checkout;onCreate=null;
  assert.equal((await patch('ride',id,'cancelled')).status,200);
  await assert.rejects(createStripeCheckout('ride',id,customerId,`${id}-retry`,undefined,undefined),/active unpaid draft/);
});

test('dashboard KPIs and periods reconcile only verified active-mode captures, with refunds separate from gross',async()=>{
  const summary=async()=>{
    const response=await fetch(`${base}/api/dashboard/summary`,{headers:{'x-test-user-id':`${run}-admin`,'x-test-role':'admin'}});
    assert.equal(response.status,200);return response.json() as Promise<any>;
  };
  const before=await summary();
  const ids=[];
  for(const [name,mode,status,lifecycle] of [
    ['financial-test','test','paid','pending'],
    ['financial-refund','test','refunded','cancelled'],
    ['financial-dispute','test','disputed','rejected'],
    ['financial-live','live','paid','pending'],
    ['financial-null',null,'paid','pending'],
  ] as const) {
    const id=await fixture('order',name,'paid',{status:lifecycle,paymentStatus:status,createdAt:new Date('2025-02-01T00:00:00Z')});ids.push(id);
    await db.update(attempts).set({stripeMode:mode,status,captureStatus:'succeeded',stripePaymentIntentId:`pi_${id}`}).where(eq(attempts.id,`${id}-pay`));
  }
  await fixture('order','financial-unpaid');
  const refunded=ids[1];
  await db.insert(refunds).values({id:`${refunded}-refund`,paymentId:`${refunded}-pay`,resourceType:'order',resourceId:refunded,amountCents:1420,reason:'fixture',idempotencyKey:`${refunded}-refund`,status:'succeeded',stripeRefundId:`re_${refunded}`});
  const after=await summary();
  assert.equal(after.reportMode,'test');
  assert.equal(after.grossMarketplaceValue-before.grossMarketplaceValue,36);
  assert.equal(Math.round((after.commissionEarned-before.commissionEarned)*100),420);
  assert.equal(after.customerRefunded-before.customerRefunded,14.2);
  assert.equal(after.disputedGross-before.disputedGross,14.2);
  assert.equal(after.excludedUnclassifiedPaymentCount-before.excludedUnclassifiedPaymentCount,1);
  assert.equal(after.activeRequests-before.activeRequests,3,'only paid pending jobs count operationally; mode does not erase operational work');
  assert.equal(after.revenue.find((p:any)=>p.label === '2025-02')?.value-(before.revenue.find((p:any)=>p.label === '2025-02')?.value ?? 0),36);
});

for(const type of ['order','ride'] as const) {
  for(const paymentStatus of ['refunded','partially_refunded','disputed']) test(`${type}: ${paymentStatus} remains in review without cancelling`,async()=>{
    const id=await fixture(type,`protected-${paymentStatus}`,'paid',{paymentStatus});
    assert.equal((await patch(type,id,'cancelled')).status,409);
  });
  test(`${type}: a swept never-created attempt can be cancelled without a Stripe call`,async()=>{
    const id=await fixture(type,'swept','unconfirmed');
    await db.update(attempts).set({createdAt:new Date(Date.now()-26*60*60*1000),failureCode:'checkout_session_never_created'}).where(eq(attempts.id,`${id}-pay`));
    assert.equal((await patch(type,id,'cancelled')).status,200);
  });
}
