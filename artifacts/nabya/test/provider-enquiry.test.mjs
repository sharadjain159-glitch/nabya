import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

const source = (path) => readFile(new URL(`../src/${path}`, import.meta.url), "utf8");

test("homepage provider CTA points to the working provider registration URL", async () => {
  const cta = await source("components/provider-enquiry-cta.tsx");
  assert.match(cta, /href=\{href\}/);
  assert.match(await source("pages/home.tsx"), /<ProviderEnquiryCta \/>/);
  assert.match(cta, /Register as an Independent Service Provider/);
  assert.match(cta, /does not approve or activate a provider account/);
  assert.match(cta, /href="\/privacy"/);
  assert.doesNotMatch(cta, /forms\.gle|Google Form|Starter Checklist/i);
  assert.match(await source("pages/provider.tsx"), /href="\/join#website-enquiry"/);
  assert.match(cta, /href = "\/join#website-enquiry"/);
});

test("website enquiry is directly available and preserves server submission workflow", async () => {
  const join = await source("pages/join.tsx");
  assert.match(join, /<form id="website-enquiry" onSubmit={handleSubmit}/);
  assert.match(join, /Additional business details \(optional\)/);
  assert.doesNotMatch(join, /forms\.gle|Google Form/i);
  assert.match(join, /createInterest\.mutate/);
  assert.match(join, /does not automatically email NABYA Support/);
  assert.doesNotMatch(join, /Production submission has not been independently verified/);
  assert.match(join, /Thanks for your interest!/);
});

test("public legal identity uses confirmed ABN without changing final legal documents", async () => {
  const legal = await source("pages/legal.tsx");
  assert.match(legal, /21 702 890 784/);
  assert.doesNotMatch(legal, /93 260 866 105|93260866105/);
  assert.match(await source("legal/document-page.tsx"), /21 702 890 784/);
});
