import type { Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';

// Reuse the real two completed rides, admin, open driver session and settlement of the finance journey.
export async function disciplineJourney(
  driver: Page,
  admin: Page,
  pool: Pool,
  orders: number[],
  next: number,
) {
  const origin = process.env.ORIGIN!;
  const root = (p: Page) => p.locator('wasla-discipline');
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  await admin.goto(origin + '/admin/appeals');
  await root(admin)
    .getByText(/سياسة العقوبات التجريبية/)
    .click();
  await admin.locator('[name=warningAt]').fill('1');
  await admin.locator('[name=stopAt]').fill('2');
  await admin.locator('[name=stopHours]').fill('12');
  await admin.locator('[name=policyReason]').fill('ضبط تجريبي لاختبار التكرار');
  await button(admin, 'حفظ السياسة للقرارات الجديدة').click();
  await root(admin)
    .getByText(/تم حفظ السياسة/)
    .waitFor();
  let id = 0;
  for (const order of orders) {
    await admin.goto(origin + '/admin/appeals?order=' + order);
    await admin.locator('[name=outcome]').selectOption('proven');
    await admin.locator('[name=evidence]').fill('مرجع إثبات داخلي ' + order);
    await admin.locator('[name=findingReason]').fill('قرار سلوك تجريبي للطلب ' + order);
    const request = admin.waitForResponse(
      (r) => r.url().endsWith('/api/admin/violations') && r.request().method() === 'POST',
    );
    await button(admin, 'تسجيل قرار الواقعة').click();
    const saved = await request;
    assert.equal(saved.status(), 200);
    id = (await saved.json()).id;
    await root(admin)
      .locator('[data-violation="' + id + '"]')
      .waitFor();
  }
  const card = (p: Page) => root(p).locator('[data-violation="' + id + '"]');
  const states: object[] = [];
  async function evidence(stage: string, debt: number, active: boolean, canSeeNext: boolean) {
    await driver.goto(origin + '/drive/available');
    const market = driver.locator('wasla-live-driver');
    await market.getByText(/قرية الاستقبال/).waitFor();
    if (debt === 4000) await market.getByText(/بلغت حد/).waitFor();
    if (canSeeNext)
      await market
        .locator('article')
        .filter({ hasText: '#' + next })
        .waitFor();
    assert.equal(await market.getByText(/إيقاف قيادة سارٍ/).count(), active ? 1 : 0);
    const res = await driver.request.get(origin + '/api/driver/market');
    assert.equal(res.status(), 200);
    const m = await res.json();
    assert.equal(m.penaltyBlocked, active);
    assert.equal(m.blocked, !canSeeNext);
    assert.equal(m.debt, debt);
    assert.equal(m.limit, 4000);
    assert.equal(
      m.jobs.some((j: { orderId: number }) => j.orderId === next),
      canSeeNext,
    );
    const db = (
      await pool.query(
        `SELECT b.debt::int, EXISTS(SELECT FROM active_blocks WHERE target=v.target AND scope='driver') AS active,
  (SELECT count(*)::int FROM violation_reviews WHERE violation_id=v.id) AS reviews,
  (SELECT count(*)::int FROM notifications WHERE violation_id=v.id) AS notifications
  FROM violations v JOIN driver_balances b ON b.driver_id=v.target WHERE v.id=$1`,
        [id],
      )
    ).rows[0];
    assert.deepEqual(db, { debt, active, reviews: active ? 0 : 1, notifications: active ? 1 : 2 });
    assert.ok(await driver.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await market.screenshot({ path: '../dist/evidence/discipline-' + stage + '.png' });
    states.push({ stage, debtLimit: m.limit, blocked: m.blocked, canSeeNext, ...db });
  }
  await evidence('before', 4000, true, false);
  await driver.goto(origin + '/drive/notifications');
  await driver
    .locator('[data-event=violation]')
    .filter({ hasText: '#' + id })
    .getByText('السبب والمدة وحق الاعتراض')
    .click();
  await card(driver)
    .getByText(/إيقاف مؤقت/)
    .waitFor();
  assert.equal(
    await root(driver)
      .getByText(/مرجع إثبات داخلي/)
      .count(),
    0,
  );
  await card(driver).locator('[name=reviewReason]').fill('اعتراض تجريبي على الواقعة الثانية');
  await card(driver).getByRole('button', { name: 'إرسال الاعتراض' }).click();
  await card(driver).getByText('اعتراض قيد المراجعة').waitFor();
  await admin.goto(origin + '/admin/appeals/' + id);
  await card(admin).locator('[name=review]').selectOption('lift');
  await card(admin).locator('[name=reviewReason]').fill('قبول بعد مراجعة الواقعة الثانية');
  await button(admin, 'اعتماد نتيجة الاعتراض').click();
  await card(admin)
    .getByText(/رُفع أثر العقوبة/)
    .waitFor();
  await button(driver, 'تحديث السجل').click();
  await card(driver)
    .getByText(/رُفع أثر العقوبة/)
    .waitFor();
  await card(driver).screenshot({ path: '../dist/evidence/discipline-lift.png' });
  await driver.goto(origin + '/account');
  await driver.getByText('بيانات الملف الشخصي').waitFor();
  assert.equal((await driver.request.get(origin + '/api/orders')).status(), 200);
  await evidence('lifted', 4000, false, false);
  return async () => {
    await evidence('paid', 1000, false, true);
    await writeFile(
      '../dist/evidence/discipline.json',
      JSON.stringify({ orders, next, id, existingSession: true, customerOrders: 200, states }, null, 2),
    );
    console.log(
      'PASS: discipline #' +
        id +
        ' driver before=blocked+4000, lift=debt only 4000, customer API 200, settled=1000 and visible #' +
        next,
    );
  };
}

export async function customerDecision(owner: Page, admin: Page, id: number) {
  const origin = process.env.ORIGIN!;
  await admin.goto(origin + '/admin/orders/' + id);
  await admin.getByText('مراجعة المخالفات وقرارات السلامة', { exact: true }).click();
  await admin.locator('[name=findingScope]').selectOption('orders');
  await admin.locator('[name=category]').selectOption('cancellation');
  await admin.locator('[name=outcome]').selectOption('excused');
  await admin.locator('[name=evidence]').fill('مرجع للمراجع دون إفشاء');
  await admin.locator('[name=findingReason]').fill('ظرف مقبول في واقعة منفصلة');
  await admin.getByRole('button', { name: 'تسجيل قرار الواقعة', exact: true }).click();
  await admin
    .locator('wasla-discipline article')
    .getByText('ظرف مقبول في واقعة منفصلة', { exact: true })
    .waitFor();
  await owner.goto(origin + '/account');
  await owner.getByRole('link', { name: 'المخالفات والاعتراضات', exact: true }).click();
  const panel = owner.locator('wasla-discipline');
  await panel.getByText('ظرف مقبول في واقعة منفصلة', { exact: true }).waitFor();
  await panel.getByText(/بدون عقوبة/).waitFor();
  assert.equal(await panel.locator('[data-violation]').count(), 1);
  assert.equal(await panel.getByText(/مرجع للمراجع/).count(), 0);
  assert.equal(await panel.getByText(/إرسال الاعتراض/).count(), 0);
  await panel.screenshot({ path: '../dist/evidence/discipline-customer.png' });
  console.log('PASS: customer account, order #' + id + ', excused, no sanction, private evidence excluded');
}
