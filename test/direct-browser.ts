import { sessions } from './browser-sessions.js';
import { writeFile } from 'node:fs/promises';
import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';

export async function directJourney(browser: Browser, admin: Page, pool: Pool) {
  const { screens, owner, first, second, post, errors, origin } = await sessions(
    browser,
    admin,
    '0117000000',
    ['كريم', 'فؤاد'],
  );
  const pickup = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'محطة الحافلات',
  };
  const { id } = await post(
    owner,
    'orders',
    {
      kind: 'ride',
      pickup,
      destination: { ...pickup, landmark: 'المدرسة' },
      passengers: 1,
      luggage: '',
      pricePiasters: 9000,
      payment: 'cash',
      other: null,
      scheduledAt: null,
    },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  const q = await post(first, 'driver/orders/' + id + '/offers', { pricePiasters: 9000, eta: 6 });
  await post(owner, 'orders/' + id + '/confirm', { pricePiasters: 9000, offerId: q.id });
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  await first.goto(origin + '/drive/orders/' + id);
  for (const action of ['أقرّ بوصولي', 'ابدأ المشوار', 'أعلن إتمام المشوار'])
    await button(first, action).click();
  const rate = async (p: Page, n: number) => {
    await p.locator('[name=score]').selectOption({ label: n + ' من ٥' });
    await button(p, 'احفظ التقييم').click();
  };
  await rate(first, 4);
  await first.getByText('تقييمك 4 من ٥').waitFor();
  await owner.goto(origin + '/orders/' + id);
  await owner.route(
    '**/api/orders/' + id + '/rating',
    async (route) => {
      const r = await route.fetch();
      assert.equal(r.status(), 200);
      await route.abort();
    },
    { times: 1 },
  );
  await rate(owner, 5);
  await button(owner, 'تحديث التقييم').waitFor();
  await button(owner, 'احفظ التقييم').click();
  await owner.getByText('تقييمك 5 من ٥').waitFor();
  assert.equal((await pool.query('SELECT * FROM ratings WHERE order_id=$1', [id])).rowCount, 2);
  await button(owner, 'أضف السائق للمفضلة').click();
  await owner.getByText('محفوظ في المفضلة').click();
  await owner.locator('wasla-favorites article').waitFor();
  await first.goto(origin + '/drive/profile');
  await first.getByText('التقييم محجوب لقلة المشاركين').waitFor();
  console.log(
    'PASS: completed ride #' +
      id +
      ', mutual feedback, lost vote response replayed, masked driver profile and saved favorite',
  );
  const capture = async (p: Page, file: string) => {
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await p.locator('main').screenshot({
      path: '../dist/evidence/direct-' + file + '.png',
      mask: [p.locator('a[href^="tel:"],wasla-request-summary bdi')],
    });
  };
  const create = async (scheduled: boolean) => {
    await owner.goto(origin + '/favorites');
    await owner.locator('a[href^="/request/ride?driver="]').click();
    await owner
      .locator('p')
      .filter({ hasText: /طلب مباشر إلى كريم/ })
      .waitFor();
    const field = (name: string) => owner.locator('[name="' + name + '"]');
    for (const [key, value] of Object.entries({
      'pickup-village': 'المعادي',
      'destination-village': 'المعادي',
      'pickup-landmark': 'مكتبة الحي',
      'destination-landmark': 'المدرسة',
      proposedPrice: '85',
      passengers: '2',
    }))
      await field(key).fill(value);
    if (scheduled) {
      await field('timing').selectOption('scheduled');
      await field('scheduledAt').fill('2090-07-12T11:30');
    }
    await button(owner, 'راجع الطلب').click();
    await owner.getByText(/متاح لهذا الطلب وقت المراجعة/).waitFor();
    await button(owner, 'أرسل الطلب').click();
    await owner.locator('.created-feedback a').click();
    await owner.getByText(/بانتظار الرد حتى/).waitFor();
    return Number(new URL(owner.url()).pathname.split('/').at(-1));
  };
  const card = (p: Page, number: number) =>
    p.locator('article').filter({ has: p.getByText('#' + number, { exact: true }) });
  const market = async (p: Page, number: number, visible: boolean) => {
    const loaded = p.waitForResponse((r) => r.url().endsWith('/api/driver/market'));
    await p.goto(origin + '/drive/available');
    const response = await loaded;
    assert.equal(response.status(), 200);
    const seen = (await response.json()).jobs.some((j: { orderId: number }) => j.orderId === number);
    assert.equal(seen, visible);
    await p.locator('wasla-live-driver .panel').first().waitFor();
    if (visible) await card(p, number).waitFor();
    assert.equal(await card(p, number).count(), Number(visible));
    return seen;
  };
  await first.goto(origin + '/drive/notifications');
  await second.goto(origin + '/drive/notifications');
  await first.locator('wasla-inbox').waitFor();
  const booked = await create(true);
  const invitation = (p: Page) => p.locator('[data-event=invitation]').filter({ hasText: '#' + booked });
  await invitation(first).waitFor();
  assert.equal(await invitation(second).count(), 0);
  assert.equal(
    (
      await pool.query(
        "SELECT FROM notifications n JOIN orders o ON o.id=n.order_id WHERE o.id=$1 AND event='invitation' AND recipient_id=o.direct_driver_id",
        [booked],
      )
    ).rowCount,
    1,
  );
  console.log('PASS exclusive invitation #' + booked + ' live to favorite only');
  await market(second, booked, false);
  await market(first, booked, true);
  await card(first, booked).getByText('تفاصيل الطلب').click();
  await button(first, 'رفض الطلب المباشر').waitFor();
  await first.locator('[name=offerMode]').selectOption('alternative');
  await first.locator('[name=offerPrice]').fill('82.75');
  await button(first, 'إرسال العرض').click();
  await first.getByText('راجع عروضي').waitFor();
  // Reply and quote lifetimes are independent.
  const expire = (number: number) =>
    pool.query("UPDATE orders SET reply_until=clock_timestamp()-interval '1 second' WHERE id=$1", [number]);
  await owner.locator('.offer-option').waitFor();
  console.log('PASS live quote #' + booked);
  await expire(booked);
  await owner.reload();
  await owner.locator('.offer-option').click();
  await capture(owner, 'offer');
  await button(owner, 'تأكيد اختيار السائق').click();
  await owner.getByText('تم تأكيد اختيارك').waitFor();
  await first.reload();
  await first.locator('wasla-execution').waitFor();
  assert.equal(
    (
      await pool.query(
        "SELECT agreed_piasters FROM orders WHERE driver_id=direct_driver_id AND status='assigned' AND id=$1",
        [booked],
      )
    ).rows[0].agreed_piasters,
    8275,
  );
  console.log(
    'PASS: private booking #' + booked + ' accepted at 8275 after reply deadline, other driver excluded',
  );
  const open = await create(false);
  await market(first, open, true);
  await capture(first, 'exclusive');
  const stale = await first.context().newPage();
  await stale.goto(origin + '/drive/orders/' + open);
  await button(stale, 'إرسال العرض').waitFor();
  const hiddenBefore = await market(second, open, false);
  await capture(second, 'hidden');
  // Shorten only the isolated fixture's remaining time. Let the database clock cross the boundary.
  await pool.query("UPDATE orders SET reply_until=clock_timestamp()+interval '1 second' WHERE id=$1", [open]);
  await pool.query('SELECT pg_sleep(1.1)');
  await owner.reload();
  await button(owner, 'اعرض الطلب على باقي السائقين').waitFor();
  await capture(owner, 'timeout');
  const hiddenAfter = await market(second, open, false);
  await capture(second, 'still-hidden');
  const count = async () => Number((await pool.query('SELECT count(*) FROM orders')).rows[0].count);
  const before = await count();
  await button(owner, 'اعرض الطلب على باقي السائقين').click();
  await owner.getByText(/تم نشر نفس الطلب/).waitFor();
  await capture(owner, 'published');
  const visibleAfter = await market(second, open, true);
  await capture(second, 'visible');
  const staleResponse = stale.waitForResponse((r) => r.url().endsWith('/orders/' + open + '/offers'));
  await button(stale, 'إرسال العرض').click();
  assert.equal((await staleResponse).status(), 409);
  await stale.getByText(/حالة الطلب المباشر اتغيّرت/).waitFor();
  assert.equal((await pool.query('SELECT FROM offers WHERE order_id=$1', [open])).rowCount, 0);
  const after = await count();
  assert.equal(after, before);
  const state = (await pool.query('SELECT id,direct_state,status FROM orders WHERE id=$1', [open])).rows;
  assert.deepEqual(state, [{ id: open, direct_state: 'published', status: 'awaiting_offers' }]);
  await writeFile(
    '../dist/evidence/direct.json',
    JSON.stringify(
      {
        completed: id,
        booked,
        otherDriverVisibility: { before: hiddenBefore, timeout: hiddenAfter, published: visibleAfter },
        before,
        after,
        state,
      },
      null,
      2,
    ),
  );
  console.log(
    'PASS: #' +
      open +
      ' other driver hidden before AND after timeout, visible on publication. PostgreSQL rows ' +
      before +
      ' -> ' +
      after,
  );
  const cancelled = await create(false);
  await pool.query("UPDATE orders SET reply_until=clock_timestamp()-interval '1 second' WHERE id=$1", [
    cancelled,
  ]);
  await owner.reload();
  // Deliberately miss the cancellation hint to keep an old publish button available.
  await owner.routeWebSocket('**/socket.io/**', () => {});
  await owner.reload();
  const publish = button(owner, 'اعرض الطلب على باقي السائقين');
  await publish.waitFor();
  const list = await owner.context().newPage();
  list.setDefaultTimeout(7000);
  await list.goto(origin + '/orders');
  const selected = card(list, cancelled);
  await selected.getByText('إلغاء الطلب', { exact: true }).click();
  await selected.getByText('أكّد الإلغاء', { exact: true }).click();
  await selected.getByText('ملغي', { exact: true }).waitFor();
  const rejected = owner.waitForResponse((r) => r.url().endsWith('/' + cancelled + '/publish'));
  await publish.click();
  assert.equal((await rejected).status(), 409);
  await owner.getByText(/ألغيت الطلب قبل/).waitFor();
  await market(second, cancelled, false);
  console.log('PASS direct #' + cancelled + ' cancelled from list after timeout, stale publication rejected');
  assert.deepEqual(errors, []);
  for (const page of screens) await page.context().close();
}
