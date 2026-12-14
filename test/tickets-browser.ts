import { customerDecision } from './discipline-browser.js';
import { sessions } from './browser-sessions.js';
import { writeFile } from 'node:fs/promises';
import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';
import sharp from 'sharp';

export async function ticketsJourney(browser: Browser, admin: Page, pool: Pool) {
  const {
    screens,
    owner,
    first: driver,
    second: rival,
    post,
    errors,
    origin,
  } = await sessions(browser, admin, '0106200000', ['مينا', 'نبيل']);
  const point = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'نقطة اختبار',
  };
  const { id } = await post(
    owner,
    'orders',
    {
      pickup: point,
      destination: point,
      kind: 'shopping',
      products: [{ name: 'تفاح', quantity: 2 }],
      shop: '',
      alternatives: 'ask',
      funding: 'driver',
      budgetPiasters: 12000,
      pricePiasters: 5000,
      scheduledAt: null,
      payment: 'cash',
      other: null,
    },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  const bid = (p: Page) => post(p, 'driver/orders/' + id + '/offers', { eta: 5, pricePiasters: 5000 });
  const q = await bid(driver);
  await bid(rival);
  await post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: 5000 });

  admin.setDefaultTimeout(7500);
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  const panel = (p: Page) => p.locator('wasla-tickets');
  const shot = async (p: Page, label: string) =>
    panel(p).screenshot({ path: '../dist/evidence/case-' + label + '.png' });
  const photo = await sharp({ create: { width: 95, height: 72, channels: 3, background: '#4983cc' } })
    .png()
    .toBuffer();
  const inspect = '/orders/' + id + '/messages?version=0&purpose=verify_incident';
  // This sandbox has a single case creator. Probe the exact same route before and after filing.
  const expected = (
    await pool.query(
      'SELECT (CASE WHEN is_called THEN last_value+1 ELSE last_value END)::int AS id FROM tickets_id_seq',
    )
  ).rows[0].id;
  const before = (await admin.request.get(origin + '/api/admin/tickets/' + expected + inspect)).status();
  assert.equal((await admin.request.get(origin + '/api/orders/' + id + '/messages')).status(), 403);
  assert.equal(before, 404);
  for (let i = 1; i <= 31; i++)
    await post(driver, 'orders/' + id + '/messages', {
      text: 'منتج تجريبي ' + i,
      attempt: crypto.randomUUID(),
      image: i === 31 ? { kind: 'product', data: photo.toString('base64') } : undefined,
    });
  await driver.goto(origin + '/drive/orders/' + id);
  await driver.getByText('منتج تجريبي 31', { exact: true }).waitFor();
  await owner.goto(origin + '/orders/' + id);
  await owner.getByText('بلّغ عن مشكلة أثناء الخدمة', { exact: true }).click();
  const details = 'مراجعة خاصة لصورة المنتج';
  await owner.locator('[name=ticketDetails]').fill(details);
  await owner
    .locator('[name=ticketFiles]')
    .setInputFiles({ name: 'proof.png', mimeType: 'image/png', buffer: photo });
  await button(owner, 'إرسال البلاغ العاجل').click();
  await panel(owner).getByText(details).waitFor();
  const ticket = Number(new URL(owner.url()).searchParams.get('ticket'));
  assert.equal(ticket, expected);
  await shot(owner, 'opened');
  const url = '/admin/tickets/' + ticket;
  await admin.goto(origin + '/admin');
  await admin.locator('[data-metric=urgent]').click();
  await admin.waitForURL('**/admin/tickets/results/urgent');
  await admin.locator('wasla-board-list')
    .locator('a[href="' + url + '"]')
    .click();
  await admin.locator('[name=purpose]').selectOption('verify_incident');
  await button(admin, 'فتح تفاصيل البلاغ').click();
  await panel(admin).getByText(details).waitFor();
  await admin.getByRole('button', { name: /فتح الدليل/ }).click();
  const photoUrl = async (kind: string) => {
    await admin.waitForFunction((kind) => {
      const el = document.querySelector<HTMLImageElement>('wasla-tickets img');
      return el?.src.includes('/' + kind + '/') && el.complete && el.naturalWidth > 0;
    }, kind);
    return panel(admin)
      .locator('img')
      .evaluate((el: HTMLImageElement) => el.src);
  };
  const proof = await photoUrl('evidence');
  await button(admin, 'عرض محادثة الطلب').click();
  await button(admin, 'عرض صورة المحادثة').click();
  const image = await photoUrl('image');
  await shot(admin, 'inspection');
  const tab = await admin.context().newPage();
  tab.setDefaultTimeout(7000);
  await tab.goto(origin + url);
  await tab.locator('[name=purpose]').selectOption('verify_incident');
  await button(tab, 'عرض محادثة الطلب').click();
  await button(tab, 'رسائل أقدم').waitFor();
  const action = (version: number, action: string, extra = {}) =>
    post(driver, 'orders/' + id + '/actions', { version, action, ...extra });
  await action(0, 'arrive');
  await action(1, 'purchase', { costPiasters: 9000, proposalVersion: null });
  await action(2, 'complete');
  const decision = 'تمت مطابقة الصورة مع الاتفاق';
  const note = 'خاص بالمراجعين فقط';
  await admin.locator('[name=caseBody]').fill(decision);
  await admin.locator('[name=caseNote]').fill(note);
  await button(admin, 'تسجيل القرار').click();
  await panel(admin).getByText(decision).waitFor();
  const page = tab.waitForResponse((r) => r.url().includes('before='));
  await button(tab, 'رسائل أقدم').click();
  const after = [
    (await page).status(),
    (await tab.request.get(image)).status(),
    (await tab.request.get(proof)).status(),
  ];
  assert.deepEqual(after, [404, 404, 404]);
  await panel(tab)
    .getByText(/تعذّر الاطلاع/)
    .waitFor();
  await tab.close();
  const follow = async (p: Page, event: string, text: string) => {
    await p.goto(origin + (p === driver ? '/drive' : '') + '/notifications');
    await p
      .locator('wasla-inbox [data-event=' + event + ']')
      .getByText('تفاصيل الشكوى #' + ticket)
      .click();
    await panel(p).getByText(text, { exact: true }).waitFor();
    assert.equal(await panel(p).getByText(note).count(), 0);
  };
  await follow(owner, 'caseDecision', decision);
  await owner.locator('[name=caseBody]').fill('أطلب إعادة مطابقة الكمية');
  await button(owner, 'تقديم اعتراض').click();
  await panel(owner).getByText('الاعتراض قيد المراجعة لإصدار النتيجة النهائية.', { exact: false }).waitFor();
  await follow(driver, 'caseDecision', decision);
  await driver.locator('[name=caseBody]').fill('مراجعة مستقلة من السائق');
  await button(driver, 'تقديم اعتراض').click();
  await panel(driver).getByText('مراجعة مستقلة من السائق', { exact: true }).waitFor();
  assert.equal(
    await panel(driver)
      .getByText(/أطلب إعادة مطابقة الكمية/)
      .count(),
    0,
  );
  await button(admin, 'تحديث الشكوى').click();
  await admin.locator('[name=purpose]').selectOption('review_appeal');
  await button(admin, 'فتح تفاصيل البلاغ').click();
  await panel(admin)
    .getByText(/أطلب إعادة مطابقة الكمية/)
    .waitFor();
  const final = 'تم قبول الاعتراض بعد مراجعة الكمية';
  await admin.locator('[name=caseBody]').fill(final);
  await admin.locator('[name=casePlan]').selectOption('reduce');
  await admin.locator('[name=caseAmount]').fill('1');
  await button(admin, 'تسجيل نتيجة الاعتراض').click();
  const effect = '/api/admin/tickets/' + ticket + '/apply';
  let lost = 0;
  await admin.route(
    '**' + effect,
    async (route) => {
      lost = (await route.fetch()).status();
      await route.abort();
    },
    { times: 1 },
  );
  await button(admin, 'اعتماد تنفيذ الأثر').click();
  await button(admin, 'إعادة نفس المحاولة').click();
  await panel(admin)
    .getByText(/تم التنفيذ/)
    .waitFor();
  assert.equal(lost, 200);
  await shot(admin, 'final');
  await follow(owner, 'caseFinal', final);
  await follow(driver, 'caseFinal', final);
  assert.equal(await panel(driver).getByText(details).count(), 0);
  await shot(owner, 'customer');
  await shot(driver, 'driver');
  const stats = (
    await pool.query(
      `SELECT status,version,
    (SELECT count(*)::int FROM ticket_events WHERE ticket_id=t.id) AS events,
    (SELECT count(*)::int FROM ticket_effects f JOIN ticket_events e ON e.id=f.decision_id WHERE e.ticket_id=t.id) AS effects,
    (SELECT count(*)::int FROM finance_corrections WHERE commission_id=t.order_id AND amount_piasters=-100) AS corrections,
    (SELECT count(*)::int FROM notifications WHERE ticket_id=t.id) AS notices
    FROM tickets t WHERE id=$1 AND order_id=$2`,
      [ticket, id],
    )
  ).rows[0];
  assert.deepEqual(stats, { status: 'final', version: 4, events: 4, effects: 1, corrections: 1, notices: 4 });
  const audit = (
    await pool.query(
      `SELECT resource,purpose FROM ticket_access x JOIN accounts a ON a.id=x.actor WHERE ticket_id=$1 AND order_id=$2 AND a.role='admin' ORDER BY x.id`,
      [ticket, id],
    )
  ).rows;
  assert.deepEqual(
    audit.map((a) => a.resource),
    ['record', 'evidence', 'messages', 'image', 'messages', 'record'],
  );
  assert.equal(audit.at(-1).purpose, 'review_appeal');
  assert.deepEqual(errors, []);
  await writeFile(
    '../dist/evidence/tickets.json',
    JSON.stringify({ order: id, ticket, before, after, lost, stats, audit }, null, 2),
  );
  console.log(
    'PASS: case #' +
      ticket +
      ' order #' +
      id +
      ' before 404, audited reads ' +
      audit.length +
      ', stale page/image/evidence 404, appeal, lost effect response, one correction and four notices',
  );
  await customerDecision(owner, admin, id);
  for (const p of screens) await p.context().close();
}
