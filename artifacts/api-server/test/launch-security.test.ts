import { test } from "node:test";
import assert from "node:assert/strict";
import type { Request, Response } from "express";
import { createWriteLimiter, launchSecurityHeaders } from "../src/middlewares/launch-security";
test("write quota returns Retry-After, recovers after expiry and does not throttle reads", () => {
  let clock = 0, accepted = 0, status = 200;
  const headers: Record<string, string> = {};
  const limiter = createWriteLimiter(2, 1000, () => clock, () => "owned-fixture");
  const response = { setHeader: (k: string, v: string) => {headers[k] = v;},
    status: (n: number) => {status = n; return response;}, json: () => {} } as unknown as Response;
  const next = () => {accepted++;};
  const request = {method: "POST"} as Request;
  limiter(request, response, next); limiter(request, response, next); limiter(request, response, next);
  assert.equal(accepted, 2); assert.equal(status, 429); assert.equal(headers["Retry-After"], "1");
  clock = 1001; limiter(request, response, next); assert.equal(accepted, 3);
  limiter({method: "GET"} as Request, response, next); assert.equal(accepted, 4);
});
test("baseline headers do not prohibit Clerk or the Preview iframe", () => {
  const headers: Record<string,string> = {};
  launchSecurityHeaders({} as Request, {setHeader: (k: string,v: string) => {headers[k]=v;}} as Response, () => {});
  assert.equal(headers["X-Content-Type-Options"], "nosniff");
  assert.match(headers["Content-Security-Policy"], /object-src 'none'/);
  assert.equal(headers["X-Frame-Options"], undefined);
});

test('JSON API responses deny framing while Clerk proxy and application pages retain embedding compatibility', () => {
  for (const path of ['/api/orders', '/api/admin/payments', '/api', '/api/__clerk', '/api/__clerk/v1/client', '/orders']) {
    const headers: Record<string,string> = {};
    launchSecurityHeaders({path} as Request, {setHeader: (k:string,v:string)=>{headers[k]=v;}} as Response, ()=>{});
    const api = (path === '/api' || path.startsWith('/api/')) && !/^\/api\/__clerk(?:\/|$)/.test(path);
    assert.equal(headers['X-Frame-Options'], api ? 'DENY' : undefined, path);
    assert.equal(headers['Content-Security-Policy'].includes("frame-ancestors 'none'"),api,path);
  }
});
test('HSTS is emitted only for verified secure production requests, not supplied forwarded headers', () => {
  const original=process.env.NODE_ENV;
  try {
    for(const [environment,secure] of [['production',true],['production',false],['development',true]] as const){
      process.env.NODE_ENV=environment;
      const headers:Record<string,string>={};
      launchSecurityHeaders({path:'/api/orders',secure,headers:{'x-forwarded-proto':'https'}} as unknown as Request,{setHeader:(k:string,v:string)=>{headers[k]=v;}} as Response,()=>{});
      assert.equal(headers['Strict-Transport-Security'],environment==='production'&&secure?'max-age=31536000':undefined);
    }
  } finally { if(original===undefined)delete process.env.NODE_ENV;else process.env.NODE_ENV=original; }
});
