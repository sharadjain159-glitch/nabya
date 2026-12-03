import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:http';
import {randomUUID} from 'node:crypto';
import {eq,inArray} from 'drizzle-orm';
import app from '../src/app';
import {db,pool,marketplaceSupportCases as cases,marketplaceSupportCaseEvents as events} from '@workspace/db';
test('cancellation template text does not count toward the required customer reason',async()=>{
 const server=createServer(app),customer=`cancellation-reason-${randomUUID()}`;
 try {
  await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
  const address=server.address();assert.ok(address&&typeof address!=='string');
  const request=(summary:string)=>fetch(`http://127.0.0.1:${address.port}/api/cases`,{method:'POST',headers:{'Content-Type':'application/json','x-test-user-id':customer},body:JSON.stringify({serviceType:'food',category:'refund_cancellation_dispute',severity:'routine',summary})});
  for(const summary of ['Cancellation request: ','Cancellation request: x','Cancellation request: 123456789','Cancellation request','Cancellation request :    ']) {
   const response=await request(summary);assert.equal(response.status,400,summary);
  }
  assert.equal((await request('Cancellation request: 0123456789')).status,201);
  assert.equal((await request('A meaningful refund reason without a template')).status,201);
 } finally {
  await new Promise<void>(resolve=>server.close(()=>resolve()));
  const rows=await db.select({id:cases.id}).from(cases).where(eq(cases.customerId,customer));
  if(rows.length)await db.delete(events).where(inArray(events.caseId,rows.map(row=>row.id)));
  await db.delete(cases).where(eq(cases.customerId,customer));await pool.end();
 }
});
