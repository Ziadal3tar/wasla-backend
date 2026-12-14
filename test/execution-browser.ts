import { writeFile } from 'node:fs/promises';
import type { Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';

export async function executionJourney(
  pool: Pool,
  owner: Page,
  driver: Page,
  rival: Page,
  admin: Page,
  ride: number,
  booking: number,
) {
  const origin = process.env.ORIGIN!;
  const panel = (p: Page) => p.locator('wasla-execution');
  const button = (p: Page, name: string) => panel(p).getByRole('button', { name, exact: true });
  const reason = (p: Page) => panel(p).locator('[name=actionReason]');
  const task = (p: Page, id: number) =>
    p.goto(origin + (p === admin ? '/admin' : p === driver ? '/drive' : '') + '/orders/' + id);
  const phase = (p: Page, text: string) =>
    panel(p).getByRole('heading', { name: text, exact: true }).waitFor();
  const capture = async (p: Page, file: string) => {
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await p
      .locator('main')
      .screenshot({
        path: '../dist/evidence/' + file + '.png',
        maskColor: '#3b485b',
        mask: [p.locator('a[href^="tel:"],wasla-request-summary bdi')],
      });
  };
  const post = async (p: Page, path: string, data: object, status = 200) => {
    const r = await p.request.post(origin + '/api/' + path, {
      headers: { Origin: origin, 'Idempotency-Key': crypto.randomUUID() },
      data,
    });
    assert.equal(r.status(), status, path);
    return r.json();
  };
  const from = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'شارع النيل',
  };
  const to = { villageId: '10000000-0000-4000-8000-000000000004', village: 'الدقي', landmark: 'المكتبة' };
  async function next(kind: 'ride' | 'parcel' | 'shopping', reverse = false) {
    const more =
      kind === 'parcel'
        ? { recipientName: 'مستلم', recipientPhone: '01111222222', parcelDescription: 'كتب', payer: 'sender' }
        : kind === 'shopping'
          ? {
              products: [{ name: 'تفاح', quantity: 2 }],
              alternatives: 'ask',
              shop: '',
              funding: 'customer',
              budgetPiasters: 16000,
            }
          : { luggage: '', passengers: 1 };
    const { id } = await post(owner, 'orders', {
      kind,
      ...more,
      pickup: reverse ? to : from,
      destination: reverse ? from : to,
      payment: 'cash',
      pricePiasters: 11000,
      other: null,
      scheduledAt: null,
    });
    await driver.goto(origin + '/drive/available');
    await driver
      .locator('article')
      .filter({ hasText: '#' + id })
      .getByText('تفاصيل الطلب')
      .click();
    await driver.getByRole('button', { name: 'إرسال العرض' }).click();
    await driver.getByText('راجع عروضي').waitFor();
    await task(owner, id);
    await owner.locator('.offer-option').click();
    await owner.getByText('تأكيد اختيار السائق').click();
    await panel(owner).waitFor();
    await driver.goto(origin + '/drive/current');
    await driver
      .locator('article')
      .filter({ hasText: '#' + id })
      .getByText('تفاصيل الطلب')
      .click();
    await panel(driver).waitFor();
    return id as number;
  }
  await task(driver, ride);
  await task(owner, ride);
  await post(rival, 'orders/' + ride + '/actions', { version: 0, action: 'arrive' }, 404);
  await button(driver, 'أقرّ بوصولي').click();
  await phase(driver, 'السائق أعلن الوصول');
  await button(owner, 'تحديث التنفيذ').click();
  await phase(owner, 'السائق أعلن الوصول');
  await button(driver, 'ابدأ المشوار').click();
  let lost = false;
  await driver.route(
    '**/api/orders/' + ride + '/actions',
    async (route) => {
      const response = await route.fetch();
      lost = response.status() === 200;
      await route.abort('failed');
    },
    { times: 1 },
  );
  await button(driver, 'أعلن إتمام المشوار').click();
  await button(driver, 'إعادة نفس المحاولة').waitFor();
  assert.ok(lost);
  const proof = async () =>
    (
      await pool.query(
        `SELECT o.status,o.released_at IS NOT NULL AS released,
 (SELECT count(*)::int FROM order_events WHERE order_id=o.id AND command->>'action'='complete') AS completions,
 (SELECT count(*)::int FROM driver_commissions WHERE order_id=o.id AND amount_piasters=o.commission_piasters) AS accruals,
 (SELECT count(*)::int FROM orders b WHERE b.driver_id=o.driver_id AND b.id=$2 AND b.scheduled_at IS NOT NULL AND b.status='assigned' AND b.released_at IS NULL) AS bookings
 FROM orders o WHERE o.id=$1`,
        [ride, booking],
      )
    ).rows[0];
  const expected = { status: 'completed', released: true, completions: 1, accruals: 1, bookings: 1 };
  assert.deepEqual(await proof(), expected);
  await button(driver, 'إعادة نفس المحاولة').click();
  await phase(driver, 'السائق أعلن الإتمام');
  await driver.getByText(/استقبال مؤقت بعد الطلب/).waitFor();
  await owner.reload();
  await phase(owner, 'السائق أعلن الإتمام');
  assert.deepEqual(await proof(), expected);
  await capture(driver, 'ride-driver');
  await capture(owner, 'ride-customer');
  await task(admin, ride);
  await phase(admin, 'السائق أعلن الإتمام');
  await driver.getByText('ارجع للقرية الأساسية').click();
  await driver.getByText(/قرية الاستقبال · المعادي/).waitFor();
  const parcel = await next('parcel');
  assert.deepEqual(await proof(), expected);
  const nextAssignment = (
    await pool.query(
      `SELECT n.id,n.status,n.scheduled_at IS NULL AS immediate,n.driver_id=r.driver_id AS same_driver,
 r.commission_piasters AS frozen_piasters,c.amount_piasters AS accrued_piasters
 FROM orders n CROSS JOIN orders r JOIN driver_commissions c ON c.order_id=r.id WHERE n.id=$1 AND r.id=$2`,
      [parcel, ride],
    )
  ).rows[0];
  assert.equal(nextAssignment.same_driver, true);
  assert.equal(nextAssignment.status, 'assigned');
  assert.equal(nextAssignment.immediate, true);
  await writeFile(
    '../dist/evidence/execution.json',
    JSON.stringify(
      {
        source: 'Isolated PostgreSQL during Chrome E2E',
        order: ride,
        afterResponseLossAndReplay: await proof(),
        retainedBooking: booking,
        nextAssignment,
      },
      null,
      2,
    ),
  );
  console.log(
    'PASS: lost completion #' +
      ride +
      ' replayed, DB completion=1 accrual=1 release=true, immediate #' +
      parcel +
      ' assigned with booking #' +
      booking +
      ' retained, rival 404',
  );
  await button(driver, 'أقرّ بوصولي').click();
  await button(driver, 'استلمت الطرد من المرسل').click();
  await phase(driver, 'الطرد بحوزة السائق');
  await reason(driver).fill('تعذر الوصول للمستلم');
  await button(driver, 'تعذّر التسليم').click();
  await phase(driver, 'تعذّر التسليم · مراجعة العهدة');
  await owner.reload();
  await phase(owner, 'تعذّر التسليم · مراجعة العهدة');
  await capture(owner, 'parcel-review');
  await task(admin, parcel);
  await reason(admin).fill('تأكدنا من موعد بديل');
  await button(admin, 'استئناف التسليم مع السائق').click();
  await phase(admin, 'الطرد بحوزة السائق');
  await driver.reload();
  await button(driver, 'أعلن إتمام التسليم').click();
  await phase(driver, 'السائق أعلن الإتمام');
  await owner.reload();
  await phase(owner, 'السائق أعلن الإتمام');
  console.log(
    'PASS: parcel #' + parcel + ' failed, custody visible, admin resumed, driver declared delivery',
  );
  const shopping = await next('shopping', true);
  await button(driver, 'أقرّ بوصولي').click();
  await panel(driver).locator('summary').click();
  async function propose(amount: string) {
    await panel(driver).locator('[name=line0]').fill('برتقال');
    await panel(driver).locator('[name=limit]').fill(amount);
    await button(driver, 'إرسال الاقتراح').click();
    await button(driver, 'سحب الاقتراح والرجوع للأصل').waitFor();
  }
  await propose('180');
  await owner.reload();
  await button(owner, 'أرفض التعديل').click();
  await panel(owner)
    .getByText(/اقتراح رقم .*مرفوض/)
    .waitFor();
  await driver.reload();
  await panel(driver).locator('summary').click();
  await propose('175');
  await owner.reload();
  await button(owner, 'أوافق على البنود والمبلغ').waitFor();
  await propose('185');
  await panel(driver)
    .getByText(/اقتراح رقم 5/)
    .waitFor();
  await button(owner, 'أوافق على البنود والمبلغ').click();
  await panel(owner).getByRole('alert').filter({ hasText: 'الحالة أو نسخة الاقتراح' }).waitFor();
  await panel(owner)
    .getByText(/اقتراح رقم 5/)
    .waitFor();
  await button(owner, 'أوافق على البنود والمبلغ').click();
  await panel(owner)
    .getByText(/اقتراح رقم .*موافق عليه/)
    .waitFor();
  await driver.reload();
  await panel(driver).locator('[name=actualCost]').fill('182.25');
  await button(driver, 'سجّل شراء القائمة المعتمدة').click();
  await button(driver, 'أعلن إتمام التسليم').click();
  await phase(driver, 'السائق أعلن الإتمام');
  await owner.reload();
  await phase(owner, 'السائق أعلن الإتمام');
  const receipt = (await pool.query('SELECT execution FROM orders WHERE id=$1', [shopping])).rows[0].execution
    .receipt;
  assert.deepEqual(receipt, {
    lines: [{ name: 'برتقال', quantity: 2 }],
    proposalVersion: 5,
    costPiasters: 18225,
  });
  await capture(owner, 'shopping-complete');
  console.log(
    'PASS: shopping #' +
      shopping +
      ' rejection, stale approval refused, approved revision 5 cost 18225 and declared delivery',
  );
  const late = await next('ride');
  await pool.query(
    "UPDATE orders SET confirmed_at=confirmed_at-interval '2 hours',busy_from=busy_from-interval '2 hours',arrival_at=arrival_at-interval '2 hours' WHERE id=$1",
    [late],
  );
  await owner.reload();
  await reason(owner).fill('تجاوز وقت الوصول');
  await button(owner, 'إلغاء للتأخير دون عقوبة').click();
  await phase(owner, 'ملغي');
  await driver.reload();
  await phase(driver, 'ملغي');
  assert.equal((await pool.query('SELECT 1 FROM driver_commissions WHERE order_id=$1', [late])).rowCount, 0);
  assert.deepEqual(await proof(), expected);
  console.log('PASS: late cancellation #' + late + ' both parties, no accrual, future commitment preserved');
}
