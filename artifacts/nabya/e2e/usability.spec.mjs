import { expect, test } from '@playwright/test';

async function dismissCookies(page) {
  const reject = page.getByRole('button', {name:'Reject optional', exact:true});
  if (await reject.isVisible()) await reject.click();
}

test('Food cart is an accessible dialog and Escape restores keyboard focus', async ({page, request}) => {
  const response=await request.get('/api/bootstrap');
  expect(response.ok()).toBeTruthy();
  const data=await response.json();
  const provider=data.restaurants.find(p=>p.open&&p.paymentSetupReady!==false&&data.menu.some(item=>item.restaurantId===p.id));
  test.skip(!provider,'An open, configured Food catalogue is required.');
  await page.goto('/food?restaurant='+encodeURIComponent(provider.id));
  await dismissCookies(page);
  await page.getByRole('button',{name:/^Add /}).first().click();
  const cart=page.getByRole('button',{name:/View Cart/});
  await cart.click();
  const dialog=page.getByRole('dialog',{name:'Your Order',exact:true});
  await expect(dialog).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
  await expect(cart).toBeFocused();
});

test('Mobile retail basket leaves the catalogue usable after adding an item', async ({page, request}) => {
  await page.setViewportSize({width:390,height:844});
  const response=await request.get('/api/bootstrap');
  const data=await response.json();
  const provider=data.marketplaceProviders.find(p=>p.kind==='grocery'&&p.open&&p.paymentSetupReady!==false&&data.marketplaceItems.some(item=>item.providerId===p.id));
  test.skip(!provider,'An open, configured Grocery catalogue is required.');
  await page.goto('/grocery');
  await dismissCookies(page);
  await page.getByRole('button').filter({has:page.getByRole('heading',{name:provider.name,exact:true})}).click();
  await page.getByRole('button',{name:/^Add /}).first().click();
  const checkout=page.getByRole('button',{name:/^Checkout/});
  await expect(checkout).toBeVisible();
  const basket=await checkout.locator('..').locator('..').boundingBox();
  expect(basket.height).toBeLessThan(844/2);
  const bounds=await checkout.boundingBox();
  expect(bounds.y+bounds.height).toBeLessThanOrEqual(844-64);
});

test('Mobile support opens with help rather than a long policy index', async ({page}) => {
  await page.setViewportSize({width:390,height:844});
  await page.goto('/contact');
  await dismissCookies(page);
  const title=page.getByRole('heading',{name:'Contact & Support',exact:true});
  await expect(title).toBeVisible();
  expect((await title.boundingBox()).y).toBeLessThan(300);
  await expect(page.getByRole('link',{name:'Email support',exact:true})).toBeVisible();
});
