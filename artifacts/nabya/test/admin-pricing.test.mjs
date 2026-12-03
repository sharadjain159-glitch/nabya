import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

async function pricingHandler(confirm, mutate) {
  const source = await readFile(new URL("../src/pages/admin.tsx", import.meta.url), "utf8");
  const match = source.match(/const handleSaveCommission = \(\) => \{([\s\S]*?)\n  \};/);
  assert.ok(match, "The real pricing handler must be inspected, not a copied approximation");
  const run = new Function("commissionVal", "summary", "window", "updateCommission",
    "toast", "setCommissionVal", "setEditingCommission", "refetch", match[1]);
  return () => run("14", { commission: 6 }, { confirm }, { mutate },
    () => {}, () => {}, () => {}, () => {});
}

test("dismissing prospective pricing confirmation sends no update", async () => {
  let calls = 0;
  const run = await pricingHandler(() => false, () => calls++);
  run();
  assert.equal(calls, 0);
});

test("confirmed pricing sends reviewed compare-and-set values and discloses separate roles", async () => {
  let message;
  let request;
  const run = await pricingHandler((text) => { message = text; return true; }, (input) => { request = input; });
  run();
  assert.deepEqual(request, { data: { commission: 14, expectedCommission: 6, confirmedProspective: true } });
  assert.match(message, /NEW provider item\/service subtotals.*excluding delivery and customer fee.*NEW ride fares/);
  assert.match(message, /Existing quotes and payments stay unchanged/);
  assert.match(message, /Courier commission stays 20%.*customer fee stays A\$2\.20/);
  assert.match(message, /does not enable LIVE payments/);
});
