import { expect, test as base } from "@playwright/test";

const accounts = {
  customer: {
    email: process.env.NABYA_E2E_CUSTOMER_EMAIL,
    password: process.env.NABYA_E2E_CUSTOMER_PASSWORD,
  },
  provider: {
    email: process.env.NABYA_E2E_PROVIDER_EMAIL,
    password: process.env.NABYA_E2E_PROVIDER_PASSWORD,
  },
  courier: {
    email: process.env.NABYA_E2E_COURIER_EMAIL,
    password: process.env.NABYA_E2E_COURIER_PASSWORD,
  },
  admin: {
    email: process.env.NABYA_E2E_ADMIN_EMAIL,
    password: process.env.NABYA_E2E_ADMIN_PASSWORD,
  },
};

const allAccountsConfigured = Object.values(accounts).every(
  ({ email, password }) => Boolean(email && password),
);
const isolatedMutationRun =
  process.env.NABYA_E2E_MUTATIONS === "isolated" &&
  process.env.NABYA_E2E_ISOLATED_DATA === "true";

function isConfigured(account) {
  return Boolean(account?.email && account?.password);
}

function buildMonitoredTest() {
  return base.extend({
    page: async ({ page }, use, testInfo) => {
      const failures = [];
      page.on("console", (message) => {
        if (message.type() === "error") {
          failures.push(`console.error: ${message.text()}`);
        }
      });
      page.on("pageerror", (error) => {
        failures.push(`pageerror: ${error.message}`);
      });
      page.on("requestfailed", (request) => {
        // Navigation cancels in-flight bootstrap and Clerk probe requests.
        // HTTP failures and other transport errors are still reported below.
        if (request.failure()?.errorText === 'net::ERR_ABORTED') return;
        failures.push(
          `requestfailed: ${request.method()} ${request.url()} ${request.failure()?.errorText || ""}`,
        );
      });
      page.on("response", (response) => {
        // A 4xx response is sometimes the intentional result of a protected
        // route denial. Server failures are never expected in browser tests.
        if (response.status() >= 500) {
          failures.push(`HTTP ${response.status()}: ${response.url()}`);
        }
      });

      await use(page);

      if (failures.length) {
        await testInfo.attach("browser-failures.json", {
          body: JSON.stringify(failures, null, 2),
          contentType: "application/json",
        });
        throw new Error(
          `Browser console/network failures detected:\n${failures.join("\n")}`,
        );
      }
    },
  });
}

const test = buildMonitoredTest();

test.beforeAll(() => {
  if (
    process.env.NABYA_E2E_REQUIRE_ACCOUNTS === "true" &&
    !allAccountsConfigured
  ) {
    throw new Error(
      "NABYA_E2E_REQUIRE_ACCOUNTS=true but one or more dedicated Clerk test accounts are missing.",
    );
  }
});

async function signIn(page, account) {
  if (!isConfigured(account)) {
    throw new Error("A dedicated NABYA E2E account is not configured.");
  }

  await page.goto("/sign-in");
  await expect(page).toHaveURL(/\/sign-in/);

  const email = page.getByLabel(/email/i).first();
  await expect(email).toBeVisible();
  await email.fill(account.email);

  const password = page.getByLabel(/password/i).first();
  const passwordAlreadyVisible = await password.isVisible().catch(() => false);
  const continueButton = page.getByRole("button", { name: /continue/i }).first();
  if (
    !passwordAlreadyVisible &&
    (await continueButton.isVisible().catch(() => false))
  ) {
    await continueButton.click();
  }

  await expect(password).toBeVisible();
  await password.fill(account.password);

  const submit = page
    .getByRole("button", { name: /continue|sign in/i })
    .last();
  await submit.click();
  const testEmailCode = process.env.NABYA_E2E_TEST_EMAIL_CODE;
  if (testEmailCode && account.email.includes('+clerk_test@')) {
    const otp = page.locator('input[autocomplete="one-time-code"]').first();
    const next = await Promise.race([
      page.getByRole('link', { name: /account/i }).filter({ visible: true }).first().waitFor().then(() => 'account'),
      otp.waitFor().then(() => 'otp'),
    ]);
    if (next === 'otp') {
      await otp.focus();
      await page.keyboard.type(testEmailCode, { delay: 100 });
    }
  }
  await expect(page.getByRole("link", { name: /account/i })).toBeVisible();
}

async function signOut(page) {
  await page.goto("/account");
  await expect(page.getByRole("button", { name: /log out/i })).toBeVisible();
  await page.getByRole("button", { name: /log out/i }).click();
  await expect(page.getByRole("link", { name: /log in/i })).toBeVisible();
}

async function expectProtectedPage(page, path, heading) {
  await page.goto(path);
  await expect(page.getByRole("heading", { name: heading })).toBeVisible();
}

test.describe("signed-out route and auth rendering", () => {
  test("renders signup/login and denies protected direct URLs", async ({ page }) => {
    await page.goto("/sign-up");
    await expect(page.locator("body")).toContainText(
      /sign up|create (your )?account/i,
    );

    await page.goto("/sign-in");
    await expect(page.locator("body")).toContainText(/sign in|log in/i);

    const protectedRoutes = [
      ["/orders", /sign in to view your orders/i],
      ["/provider", /independent provider access/i],
      ["/driver", /deliver with nabya/i],
      ["/admin", /admin access required/i],
    ];

    for (const [path, message] of protectedRoutes) {
      await page.goto(path);
      await expect(page.locator("body")).toContainText(message);
    }

  });
});

test.describe("signed-in Clerk role regressions", () => {
  test.skip(
    !allAccountsConfigured,
    "Set all four NABYA_E2E_*_EMAIL and NABYA_E2E_*_PASSWORD variables to run real Clerk role coverage.",
  );

  test("logs in, switches accounts, follows direct URLs, and logs out", async ({
    page,
  }) => {
    await signIn(page, accounts.customer);
    await expectProtectedPage(page, "/account", "Account");
    await expect(page.locator("body")).toContainText(/account access:.*customer/i);
    await expectProtectedPage(page, "/orders", "My Orders");
    await page.goto("/admin");
    await expect(page.locator("body")).toContainText(
      /admin access required|couldn.t load the admin dashboard/i,
    );
    await signOut(page);

    await signIn(page, accounts.provider);
    await expectProtectedPage(page, "/account", "Account");
    await expect(page.locator("body")).toContainText(/account access:.*provider/i);
    await expectProtectedPage(page, "/provider", /independent provider|provider onboarding/i);
    await signOut(page);

    await signIn(page, accounts.courier);
    await expectProtectedPage(page, "/account", "Account");
    await expect(page.locator("body")).toContainText(/account access:.*courier/i);
    await expectProtectedPage(page, "/driver", /courier dashboard|connect your courier profile/i);
    await signOut(page);

    await signIn(page, accounts.admin);
    await expectProtectedPage(page, "/admin", "Marketplace Admin");
    await signOut(page);

    // Switching back to the first account in the same browser context catches
    // stale React Query data leaking across Clerk sessions.
    await signIn(page, accounts.customer);
    await expect(page.locator("body")).toContainText(/account access:.*customer/i);
    await signOut(page);
  });

  test("does not render the previous account's orders during an account switch", async ({
    page,
  }) => {
    let activeAccount = "customer";
    const customerOnlyOrder = {
      id: "account-switch-customer-order",
      kind: "food",
      providerId: "account-switch-provider",
      providerName: "Customer-only marketplace record",
      items: [
        {
          id: "account-switch-item",
          name: "Customer-only item",
          quantity: 1,
          price: 12.34,
        },
      ],
      address: "Customer-only address",
      subtotal: 12.34,
      deliveryFee: 0,
      total: 12.34,
      status: "pending",
      createdAt: new Date().toISOString(),
      driver: null,
    };

    await page.route("**/api/orders**", async (route) => {
      if (activeAccount === "customer") {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([customerOnlyOrder]),
        });
        return;
      }

      // Keep the new account response pending long enough to expose a stale
      // cached render if the query key is not partitioned by identity.
      await new Promise((resolve) => setTimeout(resolve, 300));
      await route.fulfill({
        status: 200,
        contentType: "application/json",
        body: JSON.stringify([]),
      });
    });

    await signIn(page, accounts.customer);
    await page.goto("/orders");
    await expect(page.locator("body")).toContainText(
      "Customer-only marketplace record",
    );
    await signOut(page);

    activeAccount = "provider";
    await signIn(page, accounts.provider);
    await page.goto("/orders");
    await expect(page.locator("body")).toContainText(/no orders yet/i);
    await expect(page.locator("body")).not.toContainText(
      "Customer-only marketplace record",
    );
  });
});

test.describe("isolated UI order and ride lifecycles", () => {
  test.skip(
    !allAccountsConfigured || !isolatedMutationRun,
    "Lifecycle coverage requires all dedicated accounts plus NABYA_E2E_MUTATIONS=isolated and NABYA_E2E_ISOLATED_DATA=true against disposable data.",
  );

  test("completes an order through customer, provider, and courier screens", async ({
    page,
  }) => {
    await signIn(page, accounts.customer);
    await page.goto("/food");
    const provider = page.getByRole("button").filter({ hasText: /\d+ mins/i }).first();
    await expect(provider).toBeVisible();
    await provider.click();
    await page.getByRole("button", { name: /add/i }).first().click();
    await page.getByRole("button", { name: /checkout/i }).click();
    await page.getByRole("button", { name: /place order/i }).click();
    await expect(page).toHaveURL(/\/orders$/);
    await expect(page.locator("body")).toContainText(/my orders|current orders/i);
    await signOut(page);

    await signIn(page, accounts.provider);
    await page.goto("/provider");
    await page.getByRole("button", { name: /^accept$/i }).first().click();
    await page.getByRole("button", { name: /start preparing/i }).click();
    await page.getByRole("button", { name: /mark as ready/i }).click();
    await signOut(page);

    await signIn(page, accounts.courier);
    await page.goto("/driver");
    await page.getByRole("button", { name: /confirm pickup/i }).click();
    await page.getByRole("button", { name: /complete delivery/i }).click();
    await expect(page.locator("body")).toContainText(/no new requests|complete delivery/i);
    await signOut(page);

    await signIn(page, accounts.customer);
    await page.goto("/orders");
    await expect(page.locator("body")).toContainText(/previous orders|delivered|completed/i);
    await signOut(page);
  });

  test("completes a ride through customer and courier screens", async ({ page }) => {
    await signIn(page, accounts.customer);
    await page.goto("/ride");
    await page.getByRole("button", { name: /request ride/i }).click();
    await expect(page).toHaveURL(/\/orders$/);
    await signOut(page);

    await signIn(page, accounts.courier);
    await page.goto("/driver");
    await page.getByRole("button", { name: /accept ride/i }).click();
    await page.getByRole("button", { name: /passenger picked up/i }).click();
    await page.getByRole("button", { name: /complete ride/i }).click();
    await expect(page.locator("body")).toContainText(/no new requests|keep driving/i);
    await signOut(page);

    await signIn(page, accounts.customer);
    await page.goto("/orders");
    await page.getByRole("button", { name: /rides/i }).click();
    await expect(page.locator("body")).toContainText(/bondi beach|trip completed|completed/i);
    await signOut(page);
  });
});
// Use a dedicated applicant account that already owns a pending profile.
// This check is read-only and also covers approved profiles awaiting payout setup.
test('pending provider sees status and profile editing instead of a new application', async ({ page }) => {
  const applicant = {
    email: process.env.NABYA_E2E_PENDING_PROVIDER_EMAIL,
    password: process.env.NABYA_E2E_PENDING_PROVIDER_PASSWORD,
  };
  test.skip(!isConfigured(applicant), 'Configure a dedicated pending provider account.');
  await signIn(page, applicant);
  await page.goto('/provider');
  await expect(page.getByRole('button', { name: 'Save provider profile', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Submit provider profile', exact: true })).toHaveCount(0);
  await expect(page.getByRole('status').filter({ hasText: /review|setup|hidden|eligible/ }).first()).toBeVisible();
  await expect(page.getByRole('link', { name: 'View application status', exact: true })).toHaveAttribute('href', '/application');
  await expect(page.getByRole('link', { name: 'Complete account setup', exact: true })).toHaveAttribute('href', '/account');
  await expect(page.getByLabel(/^Category/)).toBeDisabled();
});
