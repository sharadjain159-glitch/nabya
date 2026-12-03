import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { readFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

// fileURLToPath, not .pathname: the latter keeps %20 for checkouts under paths with spaces.
const appDir = fileURLToPath(new URL("..", import.meta.url));
const routes = [
  ["food", "food"],
  ["pharmacy", "pharmacy"],
  ["grocery", "grocery"],
  ["parcel", "parcel"],
  ["laundry", "laundry"],
  ["trades", "trades"],
  ["shopping", "shopping"],
  ["ride", "ride"],
];

async function source(path) {
  return readFile(new URL(`../src/${path}`, import.meta.url), "utf8");
}

async function waitForServer(url) {
  for (let attempt = 0; attempt < 40; attempt += 1) {
    try {
      const response = await fetch(url);
      if (response.ok) return;
    } catch {
      // Vite is still starting.
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

test("every customer category route serves the app shell and its API payload contract", async () => {
  const appSource = await source("App.tsx");
  const routePages = {
    food: "pages/food.tsx",
    pharmacy: "pages/pharmacy.tsx",
    grocery: "pages/grocery.tsx",
    parcel: "pages/parcel.tsx",
    laundry: "pages/laundry.tsx",
    trades: "pages/trades.tsx",
    shopping: "pages/shopping.tsx",
    ride: "pages/ride.tsx",
  };

  for (const [route, kind] of routes) {
    assert.match(appSource, new RegExp(`path="/${route}"`));
    const pageSource = await source(routePages[route]);
    if (kind === "ride") {
      assert.match(pageSource, /useCreateRide/);
      assert.match(pageSource, /pickup/);
      assert.match(pageSource, /destination/);
      assert.match(pageSource, /distance/);
      assert.match(pageSource, /duration/);
      assert.match(pageSource, /fare/);
    } else {
      assert.match(pageSource, /useCreateOrder|MarketplaceBrowse/);
      assert.match(
        pageSource,
        new RegExp(`kind(?:\\s*[:=]\\s*['"]${kind}['"]|\\s*=\\s*["']${kind}["'])`),
        `${route} must submit kind=${kind}`,
      );
    }
  }

  const port = 29300 + (process.pid % 400);
  const env = {
    ...process.env,
    PORT: String(port),
    BASE_PATH: "/",
    NODE_ENV: "test",
  };
  delete env.REPL_ID;
  const vite = spawn("pnpm", ["run", "dev"], {
    cwd: appDir,
    env,
    stdio: "ignore",
  });
  try {
    await waitForServer(`http://127.0.0.1:${port}/`);
    for (const [route] of routes) {
      const response = await fetch(`http://127.0.0.1:${port}/${route}`);
      const html = await response.text();
      assert.equal(response.status, 200);
      assert.match(html, /<div id="root"><\/div>/);
    }
  } finally {
    vite.kill("SIGTERM");
  }

  // Keep test configuration out of the workspace's production preview bundle.
  const output = await mkdtemp(join(tmpdir(), "nabya-frontend-smoke-"));
  try {
    execFileSync("pnpm", ["run", "build", "--outDir", output], {
      cwd: appDir,
      env,
      stdio: "ignore",
    });
  } finally {
    await rm(output, { recursive: true, force: true });
  }
});

test("all eight services share ranked Australian address selection", async () => {
  const locationInput = await source("components/location-input.tsx");
  assert.match(locationInput, /\/api\/location\/search/);
  assert.match(locationInput, /role="combobox"/);
  assert.match(locationInput, /role="listbox"/);
  assert.match(locationInput, /Selected canonical location/);
  assert.match(locationInput, /different entrance or location/);

  const locationConsumers = [
    "pages/food.tsx",
    "pages/pharmacy.tsx",
    "pages/ride.tsx",
    "pages/parcel.tsx",
    "pages/laundry.tsx",
    "pages/trades.tsx",
    "components/marketplace-browse.tsx",
  ];
  for (const path of locationConsumers) {
    assert.match(await source(path), /LocationInput/);
  }
});

test("customer checkout always redirects through hosted Checkout after creating a draft", async () => {
  const pages = await Promise.all([
    source("pages/food.tsx"),
    source("pages/pharmacy.tsx"),
    source("pages/parcel.tsx"),
    source("pages/laundry.tsx"),
    source("pages/trades.tsx"),
    source("pages/ride.tsx"),
    source("components/marketplace-browse.tsx"),
    source("pages/grocery.tsx"),
    source("pages/shopping.tsx"),
    source("pages/orders.tsx"),
    source("lib/checkout-redirect.ts"),
  ]);
  const [food, pharmacy, parcel, laundry, trades, ride, browse, grocery, shopping, orders, checkout] = pages;

  // Grocery and Shopping intentionally share the same order submission path.
  for (const [name, page] of [
    ["food", food],
    ["pharmacy", pharmacy],
    ["parcel", parcel],
    ["laundry", laundry],
    ["trades", trades],
    ["grocery", grocery],
    ["shopping", shopping],
  ]) {
    assert.match(page, name === "grocery" || name === "shopping" ? /MarketplaceBrowse/ : /useCreateOrder/);
  }
  for (const page of [pharmacy, parcel, laundry, trades, browse]) {
    const draft = page.indexOf("onSuccess: async");
    const redirect = page.indexOf("checkoutWithSameTabFallback", draft);
    assert.ok(draft >= 0 && redirect > draft, "order draft must be followed by Checkout redirect");
  }
  const foodStart = food.indexOf("const startCheckout");
  assert.ok(foodStart >= 0);
  assert.ok(food.indexOf("redirectToCheckout", foodStart) > foodStart);
  assert.ok(food.indexOf("clearCart", foodStart) > food.indexOf("redirectToCheckout", foodStart));
  assert.match(food, /await startCheckout\(order\.id, checkoutWindow\)/);
  assert.match(food, /pendingOrder\?\.signature === signature/);
  assert.match(food, /href=\{checkoutFallback\}/);
  const rideDraft = ride.indexOf("onSuccess: async");
  assert.ok(ride.indexOf("checkoutWithSameTabFallback", rideDraft) > rideDraft);

  for (const page of [food, pharmacy, parcel, laundry, trades, ride, browse]) {
    assert.doesNotMatch(page, /setLocation\(['"]\/orders['"]\)/);
  }
  for (const page of [pharmacy, browse]) {
    const success = page.indexOf("onSuccess: async");
    assert.ok(
      page.indexOf("checkoutWithSameTabFallback", success) < page.indexOf("clearCart", success),
      "cart must clear after Checkout succeeds",
    );
  }

  assert.match(checkout, /customFetch/);
  assert.match(checkout, /['"]\/api\/stripe\/checkout['"]/);
  assert.match(checkout, /idempotencyKey/);
  assert.match(checkout, /\.slice\(0,\s*255\)/);
  assert.match(checkout, /window\.open\(['"]about:blank['"],\s*['_"]_blank['_"]\)/);
  assert.match(checkout, /checkoutWindow\.location\.replace\(result\.checkoutUrl\)/);
  assert.doesNotMatch(checkout, /window\.location\.assign\(result\.checkoutUrl\)/);

  assert.match(orders, /order\.status === ['"]awaiting_payment['"]/);
  // Orders and rides share one Continue-to-Checkout renderer, keyed by kind:id.
  assert.match(orders, /checkoutFallback\?\.key === key/);
  assert.match(orders, /renderContinueCheckout\('order', order\.id\)/);
  assert.match(orders, /target="_blank"\s+rel="noopener noreferrer"/);
  assert.match(orders, /Payment required/);
  assert.match(
    orders,
    /order\.status !== ['"]awaiting_payment['"][\s\S]{0,1500}waitingForOrder/,
  );
  assert.match(orders, /\/receipt/);
  assert.match(
    orders,
    /intermediary\.name\} — \{selectedReceipt\.value\.intermediary\.role\}/,
  );
  assert.match(orders, /View receipt/);
  assert.match(orders, /Service total/);
  assert.match(orders, /NABYA customer fee/);
  assert.match(orders, /Original total paid/);
  assert.match(orders, /Refunded/);
  assert.match(orders, /Net paid/);
  assert.match(orders, /Receipt available after payment/);
  assert.doesNotMatch(orders, /Tax Invoice/);
});

test("all customer service pages render populated or intentional empty states", async () => {
  const [emptyState, browse, food, pharmacy, laundry, parcel, trades, ride] = await Promise.all([
    source("components/catalog-empty-state.tsx"),
    source("components/marketplace-browse.tsx"),
    source("pages/food.tsx"),
    source("pages/pharmacy.tsx"),
    source("pages/laundry.tsx"),
    source("pages/parcel.tsx"),
    source("pages/trades.tsx"),
    source("pages/ride.tsx"),
  ]);

  assert.match(emptyState, /role="status"/);
  assert.match(emptyState, /\{title\}/);
  assert.match(emptyState, /\{description\}/);

  for (const page of [browse, food, pharmacy, laundry]) {
    assert.match(page, /CatalogEmptyState/);
    assert.match(page, /\.length === 0/);
    assert.match(page, /\.map\(/, "populated catalog data must still render");
  }

  assert.match(browse, /No \$\{title\.toLowerCase\(\)\} providers are available right now/);
  assert.match(browse, /does not currently have any customer-visible items/);
  assert.match(food, /No food providers are available right now/);
  assert.match(food, /No menu items are listed right now/);
  assert.match(pharmacy, /No pharmacy providers are available right now/);
  assert.match(pharmacy, /No eligible products are listed right now/);
  assert.match(laundry, /No laundry providers are available right now/);
  assert.match(laundry, /No laundry services are listed right now/);

  assert.match(parcel, /Parcel Service Unavailable/);
  assert.match(parcel, /No parcel service is currently ready to accept bookings/);
  assert.match(parcel, /Explore other services/);
  assert.match(trades, /No \{selectedTrade\} is available right now/);
  assert.match(ride, /Request Ride/);
  assert.match(ride, /NABYA Standard/);
  assert.match(ride, /NABYA Premium/);
  assert.match(ride, /route\.standardFare/);
  assert.match(ride, /route\.premiumFare/);
  assert.match(ride, /premiumAvailable/);
  assert.match(ride, /Live OSRM route/);
  assert.doesNotMatch(ride, /5\.9 \+ distance \* 3/);
  assert.doesNotMatch(ride, /CatalogEmptyState/);
});

test("public legal pages and contextual marketplace disclosures remain linked", async () => {
  const [app, legal, layout, browse, food, pharmacy, parcel, laundry, trades, ride, provider, driver, account] = await Promise.all([
    source("App.tsx"),
    source("pages/legal.tsx"),
    source("components/layout.tsx"),
    source("components/marketplace-browse.tsx"),
    source("pages/food.tsx"),
    source("pages/pharmacy.tsx"),
    source("pages/parcel.tsx"),
    source("pages/laundry.tsx"),
    source("pages/trades.tsx"),
    source("pages/ride.tsx"),
    source("pages/provider.tsx"),
    source("pages/driver.tsx"),
    source("pages/account.tsx"),
  ]);

  for (const route of [
    "terms",
    "privacy",
    "provider-terms",
    "refunds",
    "fees",
    "contact",
    "independent-providers",
    "pharmacy-disclaimer",
    "rides-disclaimer",
  ]) {
    assert.match(app, new RegExp(`path="/${route}"`));
    assert.match(legal, new RegExp(`href: "/${route}"`));
  }

  assert.match(layout, /<LegalFooter compact=/);
  assert.match(legal, /technology marketplace and coordination service/);
  assert.match(legal, /does not cook food, dispense medicines/);
  assert.match(legal, /initial service-provider commission is 14% of the provider item\/service subtotal, excluding separately charged delivery and the customer platform fee/);
  assert.match(legal, /Ride-driver commission is 14% of the applicable ride fare/);
  assert.match(legal, /Courier commission is separately 20% of the applicable delivery fee, with the remaining 80% allocated to the courier/);
  assert.match(legal, /Authorised future changes apply only to new quotes and must be disclosed before purchase/);
  assert.doesNotMatch(legal, /commission is calculated on the server-calculated order total, including any delivery fee/);
  assert.match(legal, /actual arrangement and applicable law/);
  assert.match(legal, /OTC and otherwise eligible non-prescription products only/);
  assert.match(legal, /does not currently provide a prescription-medicine ordering or dispensing workflow/);
  assert.match(legal, /accurate ingredient and allergen information/);
  assert.match(legal, /prohibited contents, safe handling, loss or damage records/);
  assert.match(legal, /turnaround expectations and return issues/);
  assert.match(legal, /customer approval before treating a substitute as accepted/);
  assert.doesNotMatch(account, /6% commission authoritative/);
  assert.doesNotMatch(legal, /Chukwuebuka Edward Maduchukwu/);
  assert.match(legal, /NABYA Pty Ltd · ACN 702 890 784 · ABN 21 702 890 784/);
  assert.doesNotMatch(legal, /93 260 866 105|not currently registered for GST/);
  assert.match(legal, /SUPPORT_EMAIL/);
  const contact = JSON.parse(await readFile(new URL("../../../lib/shared/support-contact.json", import.meta.url), "utf8"));
  assert.equal(contact.email, "nabyaaustralia@gmail.com");
  assert.match(legal, /SUPPORT_HOURS_LABEL/);
  assert.match(legal, /1–2 business days/);
  assert.match(legal, /call 000 first/);
  assert.match(legal, /specialist Australian legal and pharmacy review/);
  assert.match(legal, /specialist legal and operational confirmation/);
  assert.doesNotMatch(legal, /support contact unverified|legal entity unverified/);
  assert.match(browse, /ContextualDisclosure kind="checkout"/);
  assert.match(food, /ContextualDisclosure kind="checkout"/);
  assert.match(pharmacy, /ContextualDisclosure kind="pharmacy"/);
  assert.match(parcel, /ContextualDisclosure kind="checkout"/);
  assert.match(laundry, /ContextualDisclosure kind="checkout"/);
  assert.match(trades, /ContextualDisclosure kind="checkout"/);
  assert.match(ride, /ContextualDisclosure kind="ride"/);
  assert.match(provider, /ContextualDisclosure kind="provider"/);
  assert.match(driver, /ContextualDisclosure kind="courier"/);
  assert.match(account, /Payment setup and bank payout status are shown separately/);
  assert.match(account, /Payment setup complete/);
  assert.match(account, /Set up payments/);
});

test("pharmacy checkout is OTC-only and the future prescription preview is safely disabled", async () => {
  const [pharmacy, appContext, legal, provider] = await Promise.all([
    source("pages/pharmacy.tsx"),
    source("lib/app-context.tsx"),
    source("pages/legal.tsx"),
    source("pages/provider.tsx"),
  ]);

  assert.match(pharmacy, /item\.otc !== true/);
  assert.match(pharmacy, /cartIsOtcEligible/);
  assert.match(pharmacy, /Unavailable in OTC checkout/);
  assert.match(appContext, /kind === 'pharmacy' && item\?\.otc !== true/);
  assert.match(appContext, /cart\.kind !== 'pharmacy' \|\| cart\.items\.every\(\(item\) => item\.otc === true\)/);
  assert.match(legal, /does not prescribe, dispense or approve medicines/);
  assert.match(legal, /A listing or submitted request is not approval/);
  assert.match(provider, /Begin pharmacist review/);
  assert.doesNotMatch(provider, /Review Rx/);

  assert.doesNotMatch(pharmacy, /SyntheticPrescriptionRequestPreview|isSyntheticPrescriptionRequestPreviewEnabled/);
});

test("couriers have private compliance records, feedback, dispute and export controls", async () => {
  const [driver, compliance, queryClient] = await Promise.all([
    source("pages/driver.tsx"),
    source("components/worker-compliance-center.tsx"),
    source("lib/queryClient.ts"),
  ]);

  assert.match(driver, /<WorkerComplianceCenter \/>/);
  assert.match(compliance, /useGetWorkerCompliance/);
  assert.match(compliance, /useUpdateWorkerComplianceProfile/);
  assert.match(compliance, /useCreateWorkerFeedback/);
  assert.match(compliance, /useCreateWorkerComplianceDispute/);
  assert.match(compliance, /useGetWorkerInsurance/);
  assert.match(compliance, /useRequestWorkerInsuranceUploadUrl/);
  assert.match(compliance, /useSubmitWorkerInsuranceEvidence/);
  assert.match(compliance, /Personal accident insurance evidence/);
  assert.match(compliance, /No enforcement enabled/);
  assert.match(compliance, /Private insurance document/);
  assert.match(compliance, /type="file"/);
  assert.match(compliance, /Upload before submitting/);
  assert.match(compliance, /Evidence history/);
  assert.match(compliance, /Export my records/);
  assert.match(compliance, /do not determine your legal worker status/i);
  assert.match(queryClient, /worker-compliance/);
});

test("courier onboarding surfaces provider ownership conflicts inline", async () => {
  const driverSource = await source("pages/driver.tsx");

  assert.match(driverSource, /driverAccountError/);
  assert.match(driverSource, /WorkspaceFailure/);
  assert.doesNotMatch(driverSource, /useClaimDriverAccount/);
  assert.match(driverSource, /trip started/);
  assert.match(driverSource, /trip completed/);
});

test("account access is derived from owned marketplace profiles", async () => {
  const accountSource = await source("pages/account.tsx");

  assert.match(accountSource, /useGetDriverAccount/);
  assert.match(accountSource, /useGetProviderAccount/);
  assert.match(accountSource, /accessLabels = \['Customer'\]/);
  assert.match(accountSource, /user\?\.publicMetadata\?\.role === 'admin'/);
  assert.match(accountSource, /user\?\.publicMetadata\?\.nabyaAdmin === true/);
  assert.match(accountSource, /accessLabels\.push\('Admin'\)/);
  assert.match(accountSource, /driverAccount\?\.driver/);
  assert.match(accountSource, /providerAccount\?\.provider/);
  assert.doesNotMatch(accountSource, /Role: \{demoRole\}/);
});

test("provider onboarding creates owned pending-review profiles", async () => {
  const providerSource = await source("pages/provider.tsx");

  assert.match(providerSource, /useCreateProviderProfile/);
  assert.match(providerSource, /useUpdateProviderProfile/);
  assert.doesNotMatch(providerSource, /canConnectSeededProfile|Connect a seeded|Development\/testing only/);
  assert.match(providerSource, /renderProfileForm\(false\)/);
  assert.match(providerSource, /Create your provider profile/);
  assert.match(providerSource, /Pending NABYA review before marketplace orders can be accepted/);
  assert.match(providerSource, /requires legitimate pharmacy\/provider compliance review/);
  assert.match(providerSource, /Professional category/);
  assert.match(providerSource, /disabled=\{editing\}/);
  assert.match(providerSource, /value: 'parcel', label: 'Parcel'/);
  assert.match(providerSource, /setProfileForm\(emptyProviderForm\)/);
  assert.doesNotMatch(providerSource, /Historical and demonstration profiles/);
});

test("provider and courier onboarding clear profile state between authenticated owners", async () => {
  const [providerSource, driverSource] = await Promise.all([
    source("pages/provider.tsx"),
    source("pages/driver.tsx"),
  ]);

  assert.match(providerSource, /\[user\?\.id, providerProfile\?\.providerId/);
  assert.match(driverSource, /setDriverForm\(emptyDriverForm\)/);
  assert.match(driverSource, /\[user\?\.id, driverProfile\?\.driverId/);
  assert.match(driverSource, /services: \[\]/);
});

test("admin retains genuine reviews without demo approval controls", async () => {
 const admin = await source("pages/admin.tsx"), directory = await source("components/admin-provider-directory.tsx");
 assert.match(admin, /AdminProviderDirectory/);
 assert.match(admin, /useReviewDriverProfile/);
 assert.match(admin, /!profile\.approvalReady/);
 assert.match(admin, /!profile\.rejectionReady/);
 assert.match(directory, /Approve provider/);
 assert.match(directory, /genuine external/);
 assert.doesNotMatch(admin, /useApproveTestDemoProvider|useApproveSandboxTestDriver|Sandbox test approval|Approve TEST/);
});

test("pending persisted owners can see Stripe sandbox onboarding without operational access", async () => {
  const accountSource = await source("pages/account.tsx");

  assert.match(accountSource, /\{stripeStatus && \(/);
  assert.match(accountSource, /Completing payment setup does not replace provider or courier approval/);
  assert.doesNotMatch(
    accountSource,
    /\{\(providerAccount\?\.provider \|\| driverAccount\?\.driver\) && \(/,
  );
});

test("Phase 6 credential panels and contracts preserve owner privacy", async () => {
  const [center, provider, driver, admin, openapi, client] = await Promise.all([
    source("components/phase6-credential-center.tsx"),
    source("pages/provider.tsx"),
    source("pages/driver.tsx"),
    source("pages/admin.tsx"),
    readFile(new URL("../../../lib/api-spec/openapi.yaml", import.meta.url), "utf8"),
    readFile(new URL("../../../lib/api-client-react/src/generated/api.ts", import.meta.url), "utf8"),
  ]);

  assert.match(provider, /<Phase6CredentialCenter/);
  assert.match(driver, /<Phase6CredentialCenter subjectType="courier"/);
  assert.match(admin, /useListAdminCredentials/);
  assert.match(admin, /useReviewAdminCredential/);
  assert.match(admin, /useListAdminServiceReadiness/);
  assert.match(center, /frameworkVersion: 'phase6'/);
  assert.match(center, /privateMetadata/);
  assert.match(center, /Credential and policy numbers are private evidence fields/);
  assert.match(center, /does not certify credentials or imply government endorsement/);
  assert.match(openapi, /operationId: listProviderCredentials/);
  assert.match(openapi, /operationId: submitDriverCredential/);
  assert.match(openapi, /operationId: getAdminCredential/);
  assert.match(openapi, /operationId: updateAdminServiceReadiness/);
  assert.match(openapi, /Owner-safe credential projection/);
  assert.match(openapi, /Admin-only credential projection/);
  assert.match(client, /useGetProviderCredentialStatus/);
  assert.match(client, /useReviewAdminCredential/);
});

test("customer accounts link to their scoped My Orders view", async () => {
  const accountSource = await source("pages/account.tsx");
  const ordersSource = await source("pages/orders.tsx");

  assert.match(accountSource, /href="\/orders"/);
  assert.match(accountSource, />My Orders</);
  assert.match(accountSource, /const showMyOrders = Boolean\(isSignedIn\)/);
  assert.match(ordersSource, /customerOrderParams = \{ scope: 'customer' as const \}/);
  assert.match(ordersSource, /getListOrdersQueryKey\(customerOrderParams\)/);
  assert.match(ordersSource, /customerRideParams = \{ scope: 'customer' as const \}/);
  assert.match(ordersSource, /getListRidesQueryKey\(customerRideParams\)/);
  assert.match(ordersSource, /useListRides\(customerRideParams/);
  assert.match(ordersSource, /\{ride\.pickup\}/);
  assert.match(ordersSource, /\{ride\.destination\}/);
  assert.match(ordersSource, /ride\.fare\.toFixed\(2\)/);
  assert.match(ordersSource, /\{ride\.distance\}km • \{ride\.duration\}/);
  assert.match(ordersSource, /\{ride\.status\.replace/);
  assert.match(ordersSource, /\{ride\.driver &&/);
  assert.doesNotMatch(ordersSource, /demoRole|preview role/i);
  assert.match(ordersSource, /if \(!isSignedIn\) return/);
  assert.match(ordersSource, /My Orders/);
  assert.match(ordersSource, /Current orders/);
  assert.match(ordersSource, /Previous orders/);
  assert.match(ordersSource, /completed.*cancelled.*rejected/);
});

test("customer receipts open beside the action in an accessible scrollable dialog", async () => {
  const ordersSource = await source("pages/orders.tsx");

  assert.match(ordersSource, /customerOrderParams = \{ scope: 'customer' as const \}/);
  assert.match(ordersSource, /\/api\/\$\{kind === 'order' \? 'orders' : 'rides'\}\/\$\{encodeURIComponent\(id\)\}\/receipt/);
  assert.match(ordersSource, /data-testid=\{`button-view-receipt-\$\{order\.id\}`\}/);
  assert.match(ordersSource, /setSelectedReceipt\(\{ key, kind, id, ownerId, value: null \}\)/);
  assert.match(ordersSource, /currentUserIdRef\.current === ownerId/);
  assert.match(ordersSource, /selectedReceipt\?\.ownerId === currentUserIdRef\.current/);
  assert.match(ordersSource, /receiptRequestId\.current \+= 1;[\s\S]*setSelectedReceipt\(null\)/);
  assert.match(ordersSource, /<Dialog\s+open=\{isSelectedReceiptForCurrentUser\}/);
  assert.match(ordersSource, /\{isSelectedReceiptForCurrentUser && selectedReceipt && \(/);
  assert.match(ordersSource, /<DialogTitle>Customer receipt<\/DialogTitle>/);
  assert.match(ordersSource, /max-h-\[90dvh\] overflow-y-auto overscroll-contain/);
  assert.match(ordersSource, /role="status"/);
  assert.match(ordersSource, /role="alert"/);
  assert.match(ordersSource, /data-testid="button-close-customer-receipt"/);
  assert.doesNotMatch(ordersSource, /aria-label="Customer receipt">/);
});

test("providers can inspect only completed history without implying payout", async () => {
  const providerSource = await source("pages/provider.tsx");

  assert.match(providerSource, /scope: 'provider' as const/);
  assert.match(providerSource, /completedOrders = providerOrders\.filter\(o => \['delivered', 'completed'\]\.includes\(o\.status\)\)/);
  assert.match(providerSource, /Completed order history/);
  assert.doesNotMatch(providerSource, /Today's Completed|No completed orders today/);
  assert.match(providerSource, /data-testid=\{`button-inspect-completed-order-\$\{order\.id\}`\}/);
  assert.match(providerSource, /openCompletedOrder\(order\)/);
  assert.match(providerSource, /ownerUserId: user\.id/);
  assert.match(providerSource, /ownerProviderId: provider\.id/);
  assert.match(providerSource, /selectedCompletedOrder\?\.ownerUserId === user\.id/);
  assert.match(providerSource, /selectedCompletedOrder\.ownerProviderId === provider\.id/);
  assert.match(providerSource, /selectedCompletedOrder\.ownerGeneration === completedOrderOwnerGeneration\.current/);
  assert.match(providerSource, /completedOrderOwnerGeneration\.current \+= 1;[\s\S]*setSelectedCompletedOrder\(null\)/);
  assert.match(providerSource, /inspectableCompletedOrder = isSelectedCompletedOrderForCurrentOwner/);
  assert.match(providerSource, /<DialogTitle>[\s\S]*Completed \{inspectableCompletedOrder\.kind/);
  assert.match(providerSource, /inspectableCompletedOrder\.items\.map/);
  assert.match(providerSource, /<dt>Subtotal<\/dt>/);
  assert.match(providerSource, /<dt>Full delivery fee<\/dt>/);
  assert.match(providerSource, /<dt>Order total<\/dt>/);
  assert.match(providerSource, /Earned amount \(recorded\):/);
  assert.match(providerSource, /Recorded provider earnings/);
  assert.match(providerSource, /Payout status: Not confirmed/);
  assert.match(providerSource, /do not prove a Stripe transfer or bank payout/);
  assert.doesNotMatch(providerSource, /\/api\/(?:orders|rides)\/.*\/receipt/);
});

test("all Account menu actions have working destinations or handlers", async () => {
  const [appSource, accountSource, toolsSource, ordersSource] = await Promise.all([
    source("App.tsx"),
    source("pages/account.tsx"),
    source("pages/account-tools.tsx"),
    source("pages/orders.tsx"),
  ]);

  for (const [label, href] of [
    ["My Orders", "/orders"],
    ["Provider account", "/provider"],
    ["Courier account", "/driver"],
  ]) {
    assert.match(accountSource, new RegExp(`href="${href}"`), `${label} must be linked`);
    assert.match(accountSource, new RegExp(`>${label}<`));
    assert.match(appSource, new RegExp(`<Route path="${href}"`));
  }

  for (const [label, href, component] of [
    ["Preferences", "/preferences", "PreferencesPage"],
    ["Payment Methods", "/payment-methods", "PaymentMethodsPage"],
    ["Privacy & Security", "/privacy-security", "PrivacySecurityPage"],
  ]) {
    assert.match(accountSource, new RegExp(`label: '${label}', href: '${href}'`));
    assert.match(appSource, new RegExp(`<Route path="${href}" component=\\{${component}\\}`));
  }

  assert.match(accountSource, /label: 'Help & Support', href: '\/contact'/);
  assert.match(appSource, /<Route path="\/contact" component=\{ContactPage\}/);
  assert.match(accountSource, /<SignOutButton>/);
  assert.match(accountSource, />Log out</);

  assert.match(toolsSource, /saveCustomerPreferences/);
  assert.match(toolsSource, /Managed securely through Stripe Checkout/);
  assert.match(toolsSource, /Saved payment-method management is not available yet/);
  assert.match(toolsSource, /NABYA does not collect or display full card numbers/);
  assert.match(toolsSource, /Sign-in and session security are handled by Clerk/);
  assert.match(toolsSource, /href="\/privacy"/);
  assert.match(toolsSource, /href="\/contact"/);
  assert.match(ordersSource, /loadCustomerPreferences\(user\.id\)\.defaultOrdersView/);
});

test("courier rides remain on the operational queue", async () => {
  const driverSource = await source("pages/driver.tsx");

  assert.match(driverSource, /driverRideParams = \{ scope: 'driver' as const \}/);
  assert.match(driverSource, /getListRidesQueryKey\(driverRideParams\)/);
  assert.match(driverSource, /useListRides\(driverRideParams/);
});

test("courier deliveries expose claim, pickup, transit, and category-aware handoffs", async () => {
  const [driverSource, providerSource] = await Promise.all([
    source("pages/driver.tsx"),
    source("pages/provider.tsx"),
  ]);

  assert.match(driverSource, /driverOrderParams = \{ scope: 'driver' as const \}/);
  assert.match(driverSource, /useDecideRequest/);
  assert.match(driverSource, /Accept Delivery/);
  assert.match(driverSource, /Pickup and delivery addresses are shown after acceptance/);
  assert.match(driverSource, /Confirm Return Pickup/);
  assert.match(driverSource, /return_picked_up/);
  assert.match(driverSource, /returning/);
  assert.match(driverSource, /in_transit/);
  const currentJobs = driverSource.indexOf('{/* Active Jobs */}');
  const acceptedDelivery = driverSource.indexOf('{assignedOrders.map(', currentJobs);
  const incomingRequests = driverSource.indexOf('{/* Incoming Requests */}');
  assert.ok(currentJobs >= 0 && acceptedDelivery > currentJobs && incomingRequests > acceptedDelivery,
    'accepted deliveries must appear in Current Jobs, before available offers');
  assert.equal((driverSource.match(/Order \{order\.id\}/g) ?? []).length, 3,
    'accepted, in-progress, and available cards must distinguish individual orders');
  assert.match(providerSource, /Direct courier dispatch/);
  assert.match(providerSource, /Ready for Customer Pickup/);
  assert.match(providerSource, /Start Laundry Service/);
  assert.match(providerSource, /Ready for Return Delivery/);
  assert.match(providerSource, /Approve/);
});

test("homepage promotes Rides second without changing service cards", async () => {
  const homeSource = await source("pages/home.tsx");
  const expectedOrder = [
    "id: 'food'",
    "id: 'ride'",
    "id: 'pharmacy'",
    "id: 'grocery'",
    "id: 'parcel'",
    "id: 'laundry'",
    "id: 'trades'",
    "id: 'shopping'",
  ];
  let previousIndex = -1;
  for (const service of expectedOrder) {
    const index = homeSource.indexOf(service);
    assert.ok(index > previousIndex, `${service} is out of order`);
    previousIndex = index;
  }
  assert.match(homeSource, /categories\.map\(cat =>/);
  assert.match(homeSource, /href=\{cat\.href\}/);
  assert.match(homeSource, /<cat\.icon/);
  assert.match(homeSource, /grid-cols-2 md:grid-cols-4/);
});

test("trade requests keep category, provider, service, and displayed price aligned", async () => {
  const [tradesSource, ordersSource] = await Promise.all([
    source("pages/trades.tsx"),
    source("pages/orders.tsx"),
  ]);

  for (const category of [
    "Plumber",
    "Electrician",
    "Cleaner",
    "Handyman",
    "Gardener",
    "Painter",
  ]) {
    assert.match(tradesSource, new RegExp(`['\"]${category}['\"]`));
  }
  assert.match(tradesSource, /provider\.categories\.includes\(selectedTrade\)/);
  assert.match(tradesSource, /item\.category === selectedTrade/);
  assert.match(tradesSource, /tradeCategory: selectedTrade/);
  assert.match(
    tradesSource,
    /selectedProvider\.deliveryFee \+ selectedCatalogItem\.price/,
  );
  assert.match(tradesSource, /Quote enquiry · no booking or payment/);
  assert.match(tradesSource, /Send quote enquiry/);
  assert.match(tradesSource, /Confirm request · \$/);
  assert.match(tradesSource, /No \{selectedTrade\} is available right now/);
  assert.doesNotMatch(tradesSource, /Use generic demo provider instead/);
  assert.match(ordersSource, /order\.tradeCategory/);
});

test("authentication paths are base-path aware and remain routable", async () => {
  const appSource = await source("App.tsx");

  assert.match(appSource, /path=\{`\$\{basePath\}\/sign-in`\}/);
  assert.match(appSource, /path=\{`\$\{basePath\}\/sign-up`\}/);
  assert.match(appSource, /<Route path="\/sign-in\/\*\?" component=\{SignInPage\}/);
  assert.match(appSource, /<Route path="\/sign-up\/\*\?" component=\{SignUpPage\}/);
  assert.match(appSource, /routerPush=\{\(to\) => setLocation\(stripBase\(to\)\)\}/);
});

test("Stripe sandbox onboarding redirects directly from Account without a Preview handoff", async () => {
  const [account, appSource] = await Promise.all([
    source("pages/account.tsx"),
    source("App.tsx"),
  ]);

  assert.match(account, /fetch\('\/api\/stripe\/connect\/account-link'/);
  assert.match(account, /body: JSON\.stringify\(\{\}\)/);
  assert.match(account, /window\.open\('about:blank', '_blank'\)/);
  assert.match(account, /onboardingWindow\.location\.href = payload\.url/);
  assert.match(account, /onboardingWindow\.opener = null/);
  assert.doesNotMatch(account, /handoffToken|stripe-sandbox-onboarding/);
  assert.doesNotMatch(appSource, /StripeSandboxOnboardingPage|stripe-sandbox-onboarding/);
});

test("customer, provider, courier, and admin failures are visible without data", async () => {
  const [orders, provider, driver, admin, browse, app] = await Promise.all([
    source("pages/orders.tsx"),
    source("pages/provider.tsx"),
    source("pages/driver.tsx"),
    source("pages/admin.tsx"),
    source("components/marketplace-browse.tsx"),
    source("App.tsx"),
  ]);

  assert.match(orders, /scope: 'customer'/);
  assert.match(orders, /role="alert"/);
  assert.match(provider, /We couldn’t verify your provider access/);
  assert.match(provider, /We couldn’t load provider requests/);
  assert.match(driver, /We couldn’t verify your courier access/);
  assert.match(driver, /We couldn’t load courier jobs/);
  assert.match(admin, /Admin access required/);
  assert.match(admin, /Marketplace totals could not be loaded/);
  assert.match(admin, /The other sections remain available/);
  assert.match(browse, /We couldn’t load/);
  assert.match(app, /<Toaster \/>/);
});

test("local preview state is isolated from the production runtime and cannot authorize admin screens", async () => {
  const [context, layout, productionRuntime, developmentRuntime, viteConfig, admin] = await Promise.all([
    source("lib/app-context.tsx"),
    source("components/layout.tsx"),
    source("lib/runtime-shell.production.tsx"),
    source("lib/runtime-shell.development.tsx"),
    readFile(new URL("../vite.config.ts", import.meta.url), "utf8"),
    source("pages/admin.tsx"),
  ]);

  assert.match(context, /cartKinds\.includes/);
  assert.match(context, /try \{/);
  assert.doesNotMatch(context, /demoRole|preview role/i);
  assert.doesNotMatch(layout, /demoRole|Demo Role|Development profiles only/);
  assert.doesNotMatch(productionRuntime, /demoRole|PreviewRole|preview role|localStorage|nabya-preview-role/i);
  assert.doesNotMatch(developmentRuntime, /Local preview role|localStorage/);
  assert.match(viteConfig, /command === 'serve'/);
  assert.match(viteConfig, /runtime-shell\.development\.tsx/);
  assert.match(viteConfig, /runtime-shell\.production\.tsx/);
  assert.match(admin, /user\?\.publicMetadata\?\.(role|nabyaAdmin)/);
  assert.match(admin, /enabled: Boolean\(isSignedIn && canAccessAdmin\)/);
});

test("authenticated provider access remains derived from persisted ownership", async () => {
  const [account, provider, productionRuntime] = await Promise.all([
    source("pages/account.tsx"),
    source("pages/provider.tsx"),
    source("lib/runtime-shell.production.tsx"),
  ]);

  assert.doesNotMatch(productionRuntime, /demoRole|PreviewRole|localStorage|nabya-preview-role/i);
  assert.match(account, /href="\/provider"/);
  assert.match(provider, /useGetProviderAccount/);
  assert.match(provider, /const provider = providerAccount\?\.provider/);
  assert.match(provider, /provider\.name/);
});

test("provider approval status mapping does not regress to pending after refresh", async () => {
  const provider = await source("pages/provider.tsx");

  assert.match(provider, /refetchOnMount: 'always'/);
  assert.match(provider, /case 'active':/);
  assert.match(provider, /Approved and active — your provider profile can accept marketplace orders\./);
  assert.match(provider, /case 'pending_review':/);
  assert.match(provider, /Pending NABYA review before marketplace orders can be accepted\./);
  assert.match(provider, /getProviderStatusMessage\(providerProfile\.status\)/);
  assert.doesNotMatch(
    provider,
    /providerProfile\.status === 'pending_compliance'[\s\S]{0,180}Pending NABYA review before marketplace orders can be accepted/,
  );
});
test("provider acquisition funnel paths, UI markers, and applicant handoff are integrated safely", async () => {
  const [app, join, application, admin] = await Promise.all([
    source("App.tsx"),
    source("pages/join.tsx"),
    source("pages/application.tsx"),
    source("pages/admin.tsx")
  ]);

  // Route presence
  assert.match(app, /<Route path="\/join" component=\{JoinPage\} \/>/);
  assert.match(app, /<Route path="\/application" component=\{ApplicationPage\} \/>/);

  // The join page records an enquiry only: it must say it does not approve an
  // account and sends no automatic email (copy reworded from "Draft Only" in 26774af).
  assert.match(join, /ProviderEnquiryCta/, "Join page must render the provider enquiry CTA");
  assert.match(join, /does not approve or activate a provider account/i);
  assert.match(join, /No automatic support email is sent/i);
  
  // All 8 category labels
  const categories = ['Food', 'Pharmacy', 'Grocery', 'Parcel', 'Laundry', 'Trades', 'Shopping', 'Rides'];
  for (const cat of categories) {
    assert.match(join, new RegExp(cat, "i"), `Join page must list ${cat}`);
  }

  // Privacy-safe form behavior (independent provider acknowledgement)
  assert.match(join, /independentProviderAcknowledged/);

  // Applicant handoff is server-authorized and interested applicants wait for review.
  assert.match(application, /progress\.operationalOnboardingAllowed/);
  assert.match(application, /href=\{progress\.operationalOnboardingPath!\}/);
  assert.match(application, /Waiting for NABYA review/);
  assert.match(application, /Operational onboarding becomes available only after NABYA reviews your interest/);
  assert.match(application, /ownership_conflict/);
  assert.doesNotMatch(application, /\['interested'[\s\S]{0,180}showOnboardingAction/);

  // Admin UI markers
  assert.match(admin, /Acquisition Leads/i);
  assert.match(admin, /Templates/i);
  assert.match(admin, /Draft Only - No Send/i);
});

test("Phase 5 customer, operator, and admin trust controls remain visible and privacy-scoped", async () => {
  const ordersSource = await source("pages/orders.tsx");
  const providerSource = await source("pages/provider.tsx");
  const driverSource = await source("pages/driver.tsx");
  const adminSource = await source("pages/admin.tsx");
  const trustSource = await source("components/phase5-trust.tsx");

  assert.match(ordersSource, /CustomerExperiencePanel/);
  assert.match(providerSource, /OperationsQualityPanel/);
  assert.match(driverSource, /OperationsQualityPanel/);
  assert.match(adminSource, /AdminTrustPanel/);
  assert.match(trustSource, /Rate your experience or get help/);
  assert.match(trustSource, /Call 000 first/);
  assert.match(trustSource, /Reviews require a completed paid transaction/);
  assert.match(trustSource, /Authorized case references/);
  assert.match(trustSource, /Signals are advisory/);
  assert.match(trustSource, /Apply service-scoped restriction/);
  assert.doesNotMatch(trustSource, /customerSummary.*OperationsQualityPanel/s);
});

test("sign-up consent is one labelled checkbox, opens policies in a new tab and remembers agreement", async () => {
  const acceptance = await source("legal/acceptance.tsx");
  const start = acceptance.indexOf("const AGREEMENT_STORAGE_KEY");
  const agreement = acceptance.slice(start);
  assert.match(agreement, /htmlFor="registration-agreement"/);
  assert.match(agreement, /id="registration-agreement"/);
  assert.match(agreement, /target="_blank" rel="noopener noreferrer"/);
  for (const href of ["/terms", "/website-terms", "/privacy", "/cookies"]) {
    assert.ok(agreement.includes(`href="${href}"`), `missing link ${href}`);
  }
  assert.match(agreement, /sessionStorage/);
  assert.match(agreement, /I am 18 or over and agree/);
  assert.doesNotMatch(agreement, /Review and accept the documents/);
});
