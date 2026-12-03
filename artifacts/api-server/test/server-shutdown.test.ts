import assert from 'node:assert/strict';
import {test} from 'node:test';
import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {fileURLToPath} from 'node:url';

test('the API exits cleanly on its first SIGTERM with recovery disabled', {timeout:25000}, async()=>{
 const reservation=createServer();await new Promise<void>(resolve=>reservation.listen(0,'127.0.0.1',resolve));
 const address=reservation.address();assert.ok(address&&typeof address!=='string');const port=address.port;
 await new Promise<void>(resolve=>reservation.close(()=>resolve()));
 const child=spawn(process.execPath,['--import',fileURLToPath(new URL('../../../scripts/node_modules/tsx/dist/loader.mjs',import.meta.url)),fileURLToPath(new URL('../src/index.ts',import.meta.url))],{
  env:{PATH:process.env.PATH,DATABASE_URL:process.env.DATABASE_URL,NODE_ENV:'test',PORT:String(port),
   CLERK_SECRET_KEY:'sk_test_dummy_placeholder',CLERK_PUBLISHABLE_KEY:'pk_test_ZHVtbXkuY2xlcmsuYWNjb3VudHMuZGV2JA',NABYA_FINANCIAL_RECOVERY_ENABLED:'false'},
  stdio:['ignore','pipe','pipe'],
 });
 let exited=false;let exitCode:number|null=null;
 const finished=new Promise<void>(resolve=>child.once('exit',code=>{exited=true;exitCode=code;resolve();}));
 let startup='';let startupTimer:ReturnType<typeof setTimeout>|undefined;
 try{
  await new Promise<void>((resolve,reject)=>{
   startupTimer=setTimeout(()=>reject(Error('API did not start within 15 seconds')),15000);
   child.stdout.on('data',data=>{startup+=String(data);if(startup.includes('Server listening'))resolve();});
   child.once('error',reject);child.once('exit',()=>reject(Error('API exited before startup')));
  });
  clearTimeout(startupTimer);child.kill('SIGTERM');
  await Promise.race([finished,new Promise<void>(resolve=>setTimeout(resolve,2500).unref())]);
  assert.equal(exited,true,'The first SIGTERM must close the HTTP listener and exit');assert.equal(exitCode,0);
 }finally{clearTimeout(startupTimer);if(!exited)child.kill('SIGKILL');await finished;}
});

test('shutdown drains an active request and recovery batch before closing pools, once',async()=>{
 const {createServer}=await import('node:http');const {createServerShutdown}=await import('../src/lib/shutdown');
 let respond:()=>void=()=>{},started:()=>void=()=>{},finishWorker:()=>void=()=>{};let poolsClosed=0,stops=0;
 const requestStarted=new Promise<void>(resolve=>{started=resolve;});const worker=new Promise<void>(resolve=>{finishWorker=resolve;});
 const server=createServer((_req,res)=>{respond=()=>res.end('done');started();});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));const address=server.address();assert.ok(address&&typeof address!=='string');
 const response=fetch(`http://127.0.0.1:${address.port}/`).then(r=>r.text());await requestStarted;
 const shutdown=createServerShutdown(server,()=>{stops++;return worker;},async()=>{poolsClosed++;});
 const stopping=shutdown();assert.equal(shutdown(),stopping);await Promise.resolve();assert.equal(poolsClosed,0);
 respond();assert.equal(await response,'done');assert.equal(poolsClosed,0);finishWorker();await stopping;
 assert.equal(stops,1);assert.equal(poolsClosed,1);assert.equal(server.listening,false);
});
test('stopping the recovery scheduler waits for its active batch and prevents another tick',async()=>{
 const {startDrainingInterval}=await import('../src/lib/shutdown');let release:()=>void=()=>{},runs=0,stopped=false;
 const batch=new Promise<void>(resolve=>{release=resolve;});const errors:unknown[]=[];
 const stop=startDrainingInterval(async()=>{runs++;await batch;},1,error=>errors.push(error));
 await new Promise<void>(resolve=>setTimeout(resolve,5));assert.equal(runs,1);
 const draining=stop().then(()=>{stopped=true;});await Promise.resolve();assert.equal(stopped,false);
 release();await draining;await new Promise<void>(resolve=>setTimeout(resolve,5));assert.equal(runs,1);assert.deepEqual(errors,[]);
});
