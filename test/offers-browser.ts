import { sessions } from './browser-sessions.js';
import { executionJourney } from './execution-browser.js';
import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';

export async function offerJourney(browser: Browser, admin: Page, pool: Pool) {
  const drivers = ['سامي', 'علي'];
  const { owner, first, second, post, errors, origin } = await sessions(
    browser,
    admin,
    '0129000000',
    drivers,
  );
  const data = {
    pickup: {
      villageId: '10000000-0000-4000-8000-000000000003',
      village: 'المعادي',
      landmark: 'البوابة الخاصة',
    },
    destination: { villageId: '10000000-0000-4000-8000-000000000004', village: 'الدقي', landmark: 'المكتبة' },
    payment: 'cash',
    pricePiasters: 10000,
    scheduledAt: null,
    other: null,
  };
  const { id } = await post(
    owner,
    'orders',
    { ...data, kind: 'ride', passengers: 2, luggage: '' },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  async function send(p: Page, number: number, price?: string) {
    await p.goto(origin + '/drive/available');
    const card = p.locator('article').filter({ hasText: '#' + number });
    await card.getByText('تفاصيل الطلب').click();
    await p.locator('[name=offerMode]').waitFor();
    assert.ok(!(await p.locator('main').innerText()).includes(data.pickup.landmark));
    if (price) {
      await p.locator('[name=offerMode]').selectOption('alternative');
      await p.locator('[name=offerPrice]').fill(price);
    }
    await p.locator('[name=eta]').fill(price ? '7' : '12');
    await p.getByRole('button', { name: 'إرسال العرض' }).click();
    await p.getByText('راجع عروضي').click();
    await p
      .getByText(/بانتظار اختيار العميل/)
      .first()
      .waitFor();
  }
  await send(first, id);
  await send(second, id, '95.75');
  await owner.goto(origin + '/orders/' + id);
  const options = owner.locator('.offer-option');
  await options.nth(1).waitFor();
  assert.equal(await options.count(), 2);
  assert.ok((await options.first().innerText()).includes(drivers[0]));
  assert.ok((await options.last().innerText()).includes(drivers[1]));
  assert.equal(await options.getByText(/جديد/).count(), 2);
  await options.last().click();
  const capture = async (p: Page, file: string) => {
    const main = p.locator('main');
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await main.screenshot({
      path: '../dist/evidence/' + file + '.png',
      maskColor: '#3b485b',
      mask: [p.locator('a[href^="tel:"]')],
    });
  };
  const stale = await owner.context().newPage();
  stale.setDefaultTimeout(7000);
  stale.on('pageerror', () => errors.push('page error'));
  // Simulate a browser missing live invalidations so the stale HTTP path is exercised.
  await stale.routeWebSocket('**/socket.io/**', () => {});
  await stale.goto(origin + '/orders/' + id);
  await stale.locator('.offer-option').first().click();
  await capture(owner, 'offers');
  let lost = false;
  await owner.route(
    '**/api/orders/' + id + '/confirm',
    async (route) => {
      const response = await route.fetch();
      lost = response.status() === 200;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await owner.getByText('تأكيد اختيار السائق').click();
  await owner.getByText('تم تأكيد اختيارك').waitFor();
  assert.ok(lost);
  assert.equal(await owner.getByRole('alert').count(), 0);
  const conflict = stale.waitForResponse((r) => r.url().endsWith('/orders/' + id + '/confirm'));
  await stale.getByText('تأكيد اختيار السائق').click();
  assert.equal((await conflict).status(), 409);
  await stale.getByText(/اتأكد بالفعل بعرض مختلف/).waitFor();
  assert.ok((await stale.locator('wasla-customer-offers').innerText()).includes(drivers[1]));
  await capture(stale, 'conflict');
  await stale.close();
  console.log('PASS: stale tab got 409 and rendered the actual winner');
  await owner.reload();
  await owner.getByText('تم تأكيد اختيارك').waitFor();
  const row = (await pool.query('SELECT status,agreed_piasters FROM orders WHERE id=$1', [id])).rows[0];
  assert.deepEqual(row, { status: 'assigned', agreed_piasters: 9575 });
  await capture(owner, 'confirmed');
  await first.reload();
  await second.reload();
  await first.getByText(/اختار العميل سائق تاني/).waitFor();
  await second.getByText(/اختارك العميل/).waitFor();
  await capture(first, 'closed');
  assert.equal((await first.request.get(origin + '/api/driver/orders/' + id)).status(), 404);
  await second.getByText('تفاصيل الطلب').click();
  await second.waitForURL('**/drive/orders/' + id);
  await second.reload();
  await second.getByText(/البوابة الخاصة/).waitFor();
  await capture(second, 'winner');
  console.log(
    'PASS: order #' +
      id +
      ', two offers, second selected at 9575, lost response reconciled, refreshed winner private and rival closed 404',
  );
  const future = await post(
    owner,
    'orders',
    {
      ...data,
      kind: 'shopping',
      scheduledAt: '2090-06-12T14:00',
      products: [{ name: 'فاكهة', quantity: 2 }],
      alternatives: 'ask',
      shop: '',
      funding: 'driver',
      budgetPiasters: 20000,
    },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  await send(second, future.id);
  await owner.routeWebSocket('**/socket.io/**', () => {});
  await owner.goto(origin + '/orders/' + future.id);
  await options.first().click();
  await second.goto(origin + '/drive/orders/' + future.id);
  await second.locator('[name=offerMode]').selectOption('alternative');
  await second.locator('[name=offerPrice]').fill('75');
  await second.getByText('تجديد العرض').click();
  await second.getByText('راجع عروضي').waitFor();
  await owner.getByText('تأكيد اختيار السائق').click();
  await owner.getByText(/العرض اتغيّر/).waitFor();
  assert.ok(!(await owner.locator('input[name=offer]').isChecked()));
  await options.first().click();
  await owner.getByText('تأكيد اختيار السائق').click();
  await owner.getByText('تم تأكيد اختيارك').waitFor();
  await second.goto(origin + '/drive/bookings');
  await second.getByText('تفاصيل الطلب').click();
  await second.locator('wasla-request-summary').waitFor();
  await capture(second, 'booking');
  assert.deepEqual(errors, []);
  console.log(
    'PASS: scheduled shopping #' +
      future.id +
      ', stale revision rejected, renewed delivery quote accepted, booking visible',
  );
  await executionJourney(pool, owner, second, first, admin, id, future.id);
  assert.deepEqual(errors, []);
}
