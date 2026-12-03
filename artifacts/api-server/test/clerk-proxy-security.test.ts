import assert from "node:assert/strict";
import test from "node:test";
import http from "node:http";
import { readFileSync } from "node:fs";
import express from "express";
import {
  CLERK_PROXY_PATH,
  clerkProxyMiddleware,
  createClerkProxyHandler,
} from "../src/middlewares/clerkProxyMiddleware";

async function listen(server: http.Server): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as { port: number }).port;
}

async function close(server: http.Server) {
  server.closeAllConnections();
  await new Promise<void>((resolve, reject) => server.close((err) => err ? reject(err) : resolve()));
}

test("Clerk proxy is a function-filter boundary, not attacker-controlled pattern configuration", () => {
  const source = readFileSync(new URL("../src/middlewares/clerkProxyMiddleware.ts", import.meta.url), "utf8");
  assert.match(source, /pathFilter:\s*\(\)\s*=>\s*true/);
  assert.doesNotMatch(source, /(?:micromatch|braces)\s*\(/);
  assert.match(source, /createClerkProxyHandler\(CLERK_FAPI, secretKey\)/);
});

test("development proxy bypasses Clerk without accessing credentials or network", () => {
  assert.equal(process.env.NODE_ENV, "test");
  let nextCalled = false;
  clerkProxyMiddleware()({} as never, {} as never, () => { nextCalled = true; });
  assert.equal(nextCalled, true);
});

test("real proxy preserves auth transport and survives nested-brace request input", async () => {
  const requests: { url: string; cookie?: string; body: string; proxyUrl?: string }[] = [];
  const upstream = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk));
    // Assertions contain only the deliberately synthetic test credential.
    assert.equal(req.headers["clerk-secret-key"], "synthetic-proxy-fixture");
    requests.push({
      url: req.url!, cookie: req.headers.cookie,
      body: Buffer.concat(chunks).toString(),
      proxyUrl: req.headers["clerk-proxy-url"] as string,
    });
    if (req.url === "/empty") {
      res.writeHead(204);
      res.end();
    } else {
      res.writeHead(200, { "content-type": "application/json", "set-cookie": "fixture=ok; HttpOnly; SameSite=Lax" });
      res.end(JSON.stringify({ ok: true }));
    }
  });
  const upstreamPort = await listen(upstream);
  const app = express();
  app.use(CLERK_PROXY_PATH, createClerkProxyHandler(`http://127.0.0.1:${upstreamPort}`, "synthetic-proxy-fixture"));
  app.use((_req, res) => res.status(404).end());
  const proxy = http.createServer(app);
  const port = await listen(proxy);
  const base = `http://127.0.0.1:${port}`;
  try {
    const response = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`, {
      method: "POST", headers: { cookie: "fixture=in", "content-type": "application/json" },
      body: JSON.stringify({ fixture: true }),
    });
    assert.equal(response.status, 200);
    assert.match(response.headers.get("set-cookie")!, /HttpOnly/);
    assert.deepEqual(await response.json(), { ok: true });
    assert.equal(requests[0].url, "/v1/client");
    assert.equal(requests[0].cookie, "fixture=in");
    assert.equal(requests[0].body, '{"fixture":true}');
    assert.equal(requests[0].proxyUrl, `https://127.0.0.1:${port}${CLERK_PROXY_PATH}`);
    const nested = "{".repeat(1800) + "x" + "}".repeat(1800);
    for (const path of [`/${nested}`, `/v1/client?pattern=${nested}`, `/${encodeURIComponent(nested)}`]) {
      const result = await fetch(`${base}${CLERK_PROXY_PATH}${path}`);
      assert.equal(result.status, 200);
      await result.arrayBuffer();
    }
    assert.equal((await fetch(`${base}${CLERK_PROXY_PATH}/empty`)).status, 204);
    const head = await fetch(`${base}${CLERK_PROXY_PATH}/v1/client`, { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(await head.text(), "");
    assert.equal((await fetch(`${base}/outside`)).status, 404);
    assert.equal(requests.length, 6);
  } finally {
    await close(proxy);
    await close(upstream);
  }
});
