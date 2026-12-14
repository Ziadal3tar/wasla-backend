import {dashboardJourney} from './dashboard-browser.js';
import {disciplineJourney} from './discipline-browser.js';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import sharp from 'sharp';

export async function financeJourney(browser: Browser, admin: Page, pool: Pool, credentials:{phone:string;password:string}) {
  const origin = process.env.ORIGIN!;
  const driver = await browser.newPage({ viewport: { width: 390, height: 844 } });
  const owner = await browser.newPage();
  const errors: string[] = [];
  for (const p of [driver, owner]) {
    p.setDefaultTimeout(8000);
    p.on('pageerror', () => errors.push('Page error'));
  }
  const post = async (p: Page, path: string, data: object) => {
    const res = await p.request.post(origin + '/api/' + path, {
      data,
      headers: { Origin: origin, 'Idempotency-Key': crypto.randomUUID() },
    });
    assert.equal(res.status(), 200, path);
    return res.json();
  };
  const area = (p: Page) => p.locator('wasla-live-finance');
  const debt = async (p: Page, n: number) =>
    area(p)
      .locator('[data-piasters="' + n + '"]')
      .waitFor();
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  const capture = async (p: Page, file: string) => {
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await area(p).screenshot({
      path: '../dist/evidence/' + file + '.png',
      maskColor: '#334455',
      mask: [
        area(p)
          .locator('bdi')
          .filter({ hasText: /^01[0125]\d{8}$/ }),
      ],
    });
  };
  await admin.goto(origin + '/admin/settings');
  await admin.locator('[name=commission-ride]').fill('2000');
  await admin.locator('[name=debtLimit]').fill('4000');
  await admin.locator('[name=reason]').fill('اختبار مديونية السائق');
  await button(admin, 'احفظ إعدادات التشغيل').click();
  await admin.getByText(/إعدادات التشغيل اتحفظت/).waitFor();
  await admin.goto(origin + '/admin/finance');
  await admin.getByText('تغيير وسيلة التحصيل').click();
  await admin.locator('[name=destination]').fill('TEST-ONLY-40');
  await admin.locator('[name=label]').fill('تحويل تجريبي فقط · حساب اصطناعي');
  await button(admin, 'حفظ وسيلة التحصيل').click();
  await area(admin)
    .getByText(/تم ضبط وسيلة التحصيل/)
    .waitFor();
  const { id } = await post(driver, 'auth/register', {
    name: 'سائق المالية',
    phone: '01033330001',
    password: crypto.randomUUID(),
  });
  await post(owner, 'auth/register', { name: 'عميل', phone: '01033330002', password: crypto.randomUUID() });
  await post(driver, 'driver/apply', {
    name: 'سائق المالية',
    village: 'المعادي',
    vehicle: 'سيارة',
    payments: ['cash'],
    services: ['ride'],
    document: true,
  });
  await post(admin, 'admin/decision', {
    id,
    kind: 'driver',
    version: 1,
    status: 'approved',
    reason: 'مراجعة اختبار',
  });
  await post(driver, 'driver/availability', { available: true });
  const home = { villageId: '10000000-0000-4000-8000-000000000003', village: 'المعادي', landmark: 'المحطة' };
  const create = async () =>
    (
      await post(owner, 'orders', {
        kind: 'ride',
        pickup: home,
        destination: { ...home, landmark: 'المدرسة' },
        payment: 'cash',
        pricePiasters: 7000,
        other: null,
        passengers: 1,
        luggage: '',
        scheduledAt: null,
      })
    ).id as number;
  const orders = [];
  for (let i = 0; i < 2; i++) {
    const order = await create();
    orders.push(order);
    const q = await post(driver, 'driver/orders/' + order + '/offers', { pricePiasters: 7000, eta: 8 });
    await post(owner, 'orders/' + order + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters });
    await driver.goto(origin + '/drive/orders/' + order);
    await button(driver, 'أقرّ بوصولي').click();
    await button(driver, 'ابدأ المشوار').click();
    await button(driver, 'أعلن إتمام المشوار').click();
    await driver
      .locator('wasla-execution')
      .getByText(/انتهى التزام السائق/)
      .waitFor();
  }
  const next = await create();
  const afterSettlement=await disciplineJourney(driver,admin,pool,orders,next);
  await driver.goto(origin + '/drive/available');
  await driver.getByText(/بلغت حد/).waitFor();
  assert.equal(await driver.locator('article').count(), 0);
  await driver.getByText('راجع كشف المديونية والتسويات').click();
  await debt(driver, 4000);
  await area(driver)
    .getByText(/TEST-ONLY-40/)
    .waitFor();
  const image = await sharp(
    Buffer.from(
      '<svg width="400" height="128" xmlns="http://www.w3.org/2000/svg"><rect width="400" height="128" fill="#FFF4DA"/><text x="20" y="65" font-size="24">TEST ONLY - EGP 30</text></svg>',
    ),
  )
    .png()
    .toBuffer();
  await driver.locator('[name=settlementAmount]').fill('30');
  await driver.locator('[name=reference]').fill('TEST-WASLA-30');
  await driver
    .locator('input[name=proof]')
    .setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: image });
  const submit = driver.waitForResponse((r) => r.url().endsWith('/api/driver/settlements'));
  await button(driver, 'إرسال طلب التسوية').click();
  const request = await submit;
  assert.equal(request.status(), 200);
  const settlement = (await request.json()).id;
  const record = area(driver).locator('[data-settlement="' + settlement + '"]');
  await record.getByText(/قيد المراجعة/).waitFor();
  await driver.reload();
  await debt(driver, 4000);
  await record.getByText(/قيد المراجعة/).waitFor();
  await capture(driver, 'settlement-pending');
  const check = async () =>
    (
      await pool.query(
        `SELECT debt::int,commissions::int,paid::int,rides::int,
 (SELECT count(*)::int FROM settlement_decisions WHERE settlement_id=$2) AS decisions,
 (SELECT count(*)::int FROM finance_entries WHERE driver_id=$1 AND kind='payment') AS postings
 FROM driver_balances WHERE driver_id=$1`,
        [id, settlement],
      )
    ).rows[0];
  const before = await check();
  assert.deepEqual(before, { debt: 4000, commissions: 4000, paid: 0, rides: 2, decisions: 0, postings: 0 });
  console.log('PASS: finance blocked at 4000, pending proof unchanged, settlement #' + settlement);
  await admin.goto(origin + '/admin/settlements');
  await admin.locator('[name=driverSearch]').fill('سائق المالية');
  await admin.locator('[name=settlementNumber]').fill(String(settlement));
  await button(admin, 'بحث').click();
  await admin.locator('a[href="/admin/settlements/' + settlement + '"]').click();
  await debt(admin, 4000);
  const afterDashboard=await dashboardJourney(browser,admin,pool,settlement,credentials);
  await debt(admin,4000);
  await admin.getByText('معاينة إثبات التحويل').click();
  const img = area(admin).locator('img');
  await img.evaluate((e: HTMLImageElement) => e.decode());
  assert.ok(await img.evaluate((e: HTMLImageElement) => e.naturalWidth === 400));
  await admin.locator('[name=decisionReason]').fill('اعتماد تجريبي');
  await admin.locator('[name=confirmed]').check();
  let lost = false;
  await admin.route(
    '**/api/admin/settlements/' + settlement + '/decision',
    async (route) => {
      const response = await route.fetch();
      lost = response.status() === 200;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await button(admin, 'اعتمد التسوية').click();
  await button(admin, 'إعادة نفس المحاولة').waitFor();
  assert.ok(lost);
  const after = await check();
  assert.deepEqual(after, { debt: 1000, commissions: 4000, paid: 3000, rides: 2, decisions: 1, postings: 1 });
  await button(admin, 'إعادة نفس المحاولة').click();
  await debt(admin, 1000);
  await admin.reload();
  await debt(admin, 1000);
  await area(admin)
    .getByRole('heading', { name: 'تسوية #' + settlement })
    .waitFor();
  await area(admin)
    .getByText(/اعتماد تجريبي/)
    .waitFor();
  await capture(admin, 'settlement-admin');
  await afterDashboard();
  await driver.reload();
  await debt(driver, 1000);
  await record.getByText(/معتمدة/).waitFor();
  await record.getByText(/اعتماد تجريبي/).waitFor();
  await capture(driver, 'settlement-driver');
  await admin.goto(origin + '/admin/finance');
  await admin.locator('[name=driverSearch]').fill('سائق المالية');
  await button(admin, 'بحث').click();
  await admin.locator('a[href="/admin/finance/' + id + '"]').click();
  await debt(admin, 1000);
  await driver.goto(origin + '/drive/available');
  await afterSettlement();
  const card = driver.locator('article').filter({ hasText: '#' + next });
  await card.getByText('تفاصيل الطلب').click();
  await button(driver, 'إرسال العرض').click();
  await driver.getByText('راجع عروضي').waitFor();
  const offers = await owner.request.get(origin + '/api/orders/' + next + '/offers');
  const [q] = await offers.json();
  assert.ok(q);
  await post(owner, 'orders/' + next + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters });
  const replay = await check();
  assert.deepEqual(replay, after);
  await writeFile(
    '../dist/evidence/finance.json',
    JSON.stringify(
      {
        environment: 'Isolated PostgreSQL and Chrome, synthetic transfer only',
        orders,
        settlement,
        before,
        afterResponseLost: after,
        afterRetry: replay,
        nextAssigned: next,
      },
      null,
      2,
    ),
  );
  assert.deepEqual(errors, []);
  console.log(
    'PASS: finance #' +
      settlement +
      ' 4000 to 1000 both screens after reload, lost approval replay: 1 decision, 1 posting, next assignment #' +
      next,
  );
}
