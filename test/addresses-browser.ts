import { chromium } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import express from 'express';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43221');
const db = await sandbox(true);
const site = express(),
  assets = resolve('../dist/e2e/browser');
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43221, '127.0.0.1');
const { attachRealtime } = await import('../src/realtime.js');
const io = attachRealtime(server);
let browser;
let stage = 'login';
try {
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const p = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
  p.setDefaultTimeout(7000);
  const field = (name: string) => p.locator('[name="' + name + '"]');
  const button = (name: string) => p.getByRole('button', { name, exact: true });
  const count = async () => (await db.pool.query('select count(*)::int n from orders')).rows[0].n;
  const go = async (path: string) => {
    await p.goto(origin + path);
  };
  const keys: string[] = [];
  p.on('request', (r) => {
    if (r.url() === origin + '/api/orders' && r.method() === 'POST')
      keys.push(r.headers()['idempotency-key']);
  });
  await go('/login');
  await field('phone').fill(db.legacy.phone);
  await field('password').fill(db.legacy.password);
  await p.locator('form button[type=submit]').first().click();
  await p.waitForURL('**/orders');
  await p.evaluate(
    (phone) =>
      localStorage.setItem(
        'wasla.sandbox.customer-data',
        JSON.stringify({
          [phone]: { addresses: [{ label: 'محلي قديم', id: 'local' }], favorites: [], tickets: [] },
        }),
      ),
    db.legacy.phone,
  );
  stage = 'save address';
  await go('/addresses');
  await field('label').waitFor();
  assert.equal(await p.getByText('محلي قديم').count(), 0);
  assert.equal((await db.pool.query('select * from saved_addresses')).rowCount, 0);
  const old = 'شارع النور ١',
    updated = 'شارع الورد ٢';
  for (const [key, value] of Object.entries({
    label: 'البيت',
    village: 'المعادي',
    street: old,
    landmark: 'المكتبة',
    notes: 'المدخل الجانبي',
  }))
    await field(key).fill(value);
  await button('احفظ العنوان').click();
  await p.getByText('العنوان اتحفظ.').waitFor();
  await p.reload();
  await p.locator('article').filter({ hasText: old }).waitFor();
  const pick = async (side: string) => {
    await field(side + '-saved').selectOption({ label: 'البيت' });
  };
  const review = async () => {
    await button('راجع الطلب').click();
    await button('أرسل الطلب').waitFor();
  };
  const details = async (id: number) => {
    await go('/orders/' + id);
    await p.locator('wasla-request-summary').waitFor();
  };
  const repeat = async (id: number) => {
    await details(id);
    await p.getByRole('link', { name: 'اطلب تاني' }).click();
    await p.locator('[data-repeat]').waitFor();
  };
  await mkdir('../review/addresses', { recursive: true });
  const evidence = async (id: number, street: string) => {
    await details(id);
    await p.locator('wasla-request-summary').filter({ hasText: street }).waitFor();
    await p
      .locator('.detail-heading bdi')
      .filter({ hasText: '#' + id })
      .waitFor();
    await p.locator('main').screenshot({ path: '../review/addresses/order-' + id + '.png' });
  };
  stage = 'ride from book';
  await go('/request/ride');
  await pick('pickup');
  assert.equal(await field('pickup-street').inputValue(), old);
  for (const [key, value] of Object.entries({
    'destination-village': 'الدقي',
    'destination-landmark': 'باب المدرسة',
    proposedPrice: '85',
    passengers: '3',
    luggage: 'حقيبتان',
  }))
    await field(key).fill(value);
  await review();
  await button('أرسل الطلب').click();
  await p.waitForURL('**/orders?created=1');
  await go('/addresses');
  await button('عدّل').click();
  await field('street').fill(updated);
  await button('احفظ العنوان').click();
  await p.locator('article').filter({ hasText: updated }).waitFor();
  await evidence(1, old);
  stage = 'fresh browser and other customer';
  const fresh = await browser.newPage();
  fresh.setDefaultTimeout(7000);
  assert.ok(
    (
      await fresh.request.post(origin + '/api/auth/login', { headers: { Origin: origin }, data: db.legacy })
    ).ok(),
  );
  await fresh.goto(origin + '/addresses');
  await fresh.locator('article').filter({ hasText: updated }).waitFor();
  await fresh.close();
  const stranger = await browser.newPage();
  stranger.setDefaultTimeout(7000);
  assert.ok(
    (
      await stranger.request.post(origin + '/api/auth/register', {
        headers: { Origin: origin },
        data: { phone: '01088000022', password: crypto.randomUUID() },
      })
    ).ok(),
  );
  await stranger.goto(origin + '/addresses');
  await stranger.getByText(/لسه مفيش عناوين/).waitFor();
  await stranger.goto(origin + '/request/ride?repeat=1');
  await stranger.getByRole('alert').filter({ hasText: 'مش تابع لحسابك' }).waitFor();
  assert.equal(await stranger.locator('[name=pickup-street]').count(), 0);
  await stranger.close();
  console.log('PASS fresh browser can see saved address, another customer has empty book and denied repeat');
  const { configure, coverage } = await import('../src/coverage.js');
  const { transaction } = await import('../src/db.js');
  const { version, policy } = await transaction((c) => coverage(c));
  const actor = (await db.pool.query("select id from accounts where role='admin'")).rows[0].id;
  await configure(actor, {
    version,
    kind: 'policy',
    data: { ...policy, commissionPiasters: { ...policy.commissionPiasters, ride: 2150 } },
    reason: 'عمولة الطلب الجديد',
  });
  stage = 'repeat draft and back';
  await repeat(1);
  assert.equal(await field('pickup-street').inputValue(), old);
  assert.equal(await field('passengers').inputValue(), '3');
  assert.equal(await field('luggage').inputValue(), 'حقيبتان');
  await p.goBack();
  await p.waitForURL('**/orders/1');
  assert.equal(await count(), 1);
  await repeat(1);
  await pick('pickup');
  await field('pickup-notes').fill('لهذا المشوار فقط');
  await p.reload();
  assert.equal(await field('pickup-street').inputValue(), updated);
  assert.equal(await field('pickup-notes').inputValue(), 'لهذا المشوار فقط');
  assert.equal(await count(), 1);
  stage = 'lost response and retry';
  await review();
  let committed = false;
  await p.route(
    '**/api/orders',
    async (route) => {
      committed = (await route.fetch()).ok();
      await route.abort('failed');
    },
    { times: 1 },
  );
  await button('أرسل الطلب').click();
  await button('إعادة محاولة الإرسال').waitFor();
  assert.ok(committed);
  assert.equal(await count(), 2);
  await p.reload();
  await button('إعادة محاولة الإرسال').click();
  await p.waitForURL('**/orders/2');
  assert.equal(await count(), 2);
  assert.ok(keys[0] && keys[1] && keys[0] !== keys[1] && keys[1] === keys[2]);
  await evidence(2, updated);
  assert.deepEqual((await db.pool.query('SELECT commission_piasters c FROM orders ORDER BY id')).rows, [
    { c: policy.commissionPiasters.ride },
    { c: 2150 },
  ]);
  const result = (
    await db.pool.query(
      `select id,details->'pickup'->>'street' street,details->'pickup'->>'notes' notes,status from orders order by id`,
    )
  ).rows;
  assert.deepEqual(result, [
    { id: 1, street: old, notes: 'المدخل الجانبي', status: 'awaiting_offers' },
    { id: 2, street: updated, notes: 'لهذا المشوار فقط', status: 'awaiting_offers' },
  ]);
  assert.equal((await db.pool.query('select notes from saved_addresses')).rows[0].notes, 'المدخل الجانبي');
  console.log('PASS ride saved address, back, reload, dropped response ' + JSON.stringify(result));
  stage = 'expired scheduled parcel';
  const pickup = { village: 'المعادي', villageId: '10000000-0000-4000-8000-000000000003', landmark: 'باب أ' };
  const destination = {
    village: 'الدقي',
    villageId: '10000000-0000-4000-8000-000000000004',
    landmark: 'باب ب',
  };
  const seed = async (data: object) => {
    const res = await p.request.post(origin + '/api/orders', {
      headers: { Origin: origin, 'Idempotency-Key': crypto.randomUUID() },
      data: {
        pickup,
        destination,
        pricePiasters: 6500,
        payment: 'cash',
        scheduledAt: null,
        other: null,
        ...data,
      },
    });
    assert.equal(res.status(), 200);
    return (await res.json()).id;
  };
  const parcel = await seed({
    kind: 'parcel',
    parcelDescription: 'كتب',
    recipientName: 'المستلم السابق',
    recipientPhone: '01012345678',
    payer: 'recipient',
    scheduledAt: '2032-01-15T12:00',
    other: { name: 'المستفيد السابق للتجربة', phone: '01022233344' },
  });
  await db.pool.query("update orders set scheduled_at=now()-interval '1 day' where id=$1", [parcel]);
  await repeat(parcel);
  await p.locator('[data-repeat]').filter({ hasText: 'المستفيد السابق للتجربة' }).waitFor();
  for (const [k, v] of Object.entries({
    otherName: 'المستفيد السابق للتجربة',
    recipientName: 'المستلم السابق',
    payer: 'recipient',
    parcelDescription: 'كتب',
    timing: 'scheduled',
    scheduledAt: '',
  }))
    assert.equal(await field(k).inputValue(), v);
  await button('راجع الطلب').click();
  assert.equal(
    await field('scheduledAt').evaluate((el) => (el as HTMLInputElement).validity.valueMissing),
    true,
  );
  await field('scheduledAt').fill('2032-02-01T12:00');
  await field('recipientName').fill('مستلم جديد');
  await pick('destination');
  await review();
  await button('أرسل الطلب').click();
  await p.waitForURL('**/orders/4');
  assert.equal(
    (await db.pool.query("select details->>'recipientName' name from orders where id=4")).rows[0].name,
    'مستلم جديد',
  );
  console.log('PASS parcel #3 expired booking to #4 fresh Cairo date, recipient and beneficiary review');
  stage = 'shopping and stopped route';
  const shopping = await seed({
    kind: 'shopping',
    shop: 'سوق',
    budgetPiasters: 20000,
    products: [{ name: 'تفاح', quantity: 3 }],
    alternatives: 'skip',
    funding: 'driver',
  });
  const change = async (enabled: boolean) => {
    const { version } = await transaction((c) => coverage(c));

    await configure(actor, {
      version,
      kind: 'route',
      data: { from: pickup.villageId, to: destination.villageId, enabled },
      reason: 'اختبار المسار',
    });
  };
  await change(false);
  await repeat(shopping);
  await p.locator('[data-route-warning]').filter({ hasText: 'المسار' }).waitFor();
  await button('راجع الطلب').click();
  await p.getByRole('alert').filter({ hasText: 'المسار' }).waitFor();
  assert.equal(await count(), 5);
  await change(true);
  await p.reload();
  for (const [k, v] of Object.entries({
    'product-0': 'تفاح',
    'quantity-0': '3',
    shop: 'سوق',
    alternatives: 'skip',
    budget: '200',
    proposedPrice: '65',
  }))
    assert.equal(await field(k).inputValue(), v);
  await pick('pickup');
  await review();
  await change(false);
  await button('أرسل الطلب').click();
  await p.getByRole('alert').filter({ hasText: 'المسار غير متاح' }).waitFor();
  assert.equal(await count(), 5);
  await change(true);
  await p.reload();
  await button('أرسل الطلب').click();
  await p.waitForURL('**/orders/6');
  assert.equal(await count(), 6);
  await go('/addresses');
  p.once('dialog', (dialog) => dialog.accept());
  await button('احذف').click();
  await p.getByText('العنوان اتحذف.').waitFor();
  await evidence(1, old);
  await evidence(2, updated);
  console.log('PASS shopping #5 to #6 blocked before review and at submit, deletion preserves #1 and #2');
} catch (e) {
  console.error(
    'FAIL repeat',
    stage,
    e instanceof Error
      ? [
          e.name,
          ...(e.stack ?? '')
            .split('\n')
            .filter((s) => /addresses-browser.ts:\d+|waiting for locator/.test(s))
            .slice(0, 5),
        ]
      : 'unknown',
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  await io.close();
  await db.close();
}
