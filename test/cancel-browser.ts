import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';
import { sessions } from './browser-sessions.js';
import { mkdir } from 'node:fs/promises';

export async function cancelJourney(browser: Browser, admin: Page, pool: Pool) {
  const { owner, first, second, origin, errors, screens } = await sessions(browser, admin, '0116723000', [
    'سائق الإلغاء',
    'سائق آخر',
  ]);
  const click = (p: Page, name: string) => p.getByRole('button', { name, exact: true }).click();
  async function create() {
    await owner.goto(origin + '/request/ride');
    for (const [n, v] of Object.entries({
      'pickup-village': 'المعادي',
      'destination-village': 'المعادي',
      'pickup-landmark': 'مكتبة',
      'destination-landmark': 'مدرسة',
      proposedPrice: '85',
      passengers: '2',
    }))
      await owner.locator('[name="' + n + '"]').fill(v);
    await click(owner, 'راجع الطلب');
    await click(owner, 'أرسل الطلب');
    await owner.waitForURL('**/orders?created=*');
    return Number(new URL(owner.url()).searchParams.get('created'));
  }
  const offer = async (p: Page, id: number) => {
    await p.goto(origin + '/drive/orders/' + id);
    await p.locator('[name=eta]').fill('6');
  };
  // Lose both the cancellation response and the issuing tab's live hint.
  await owner.routeWebSocket('**/socket.io/**', () => {});
  const id = await create();
  await offer(second, id);
  await offer(first, id);
  await click(first, 'إرسال العرض');
  await first.getByText('راجع عروضي').click();
  await first.getByText(/بانتظار اختيار العميل/).waitFor();
  await owner.locator('.order-card a.button[href="/orders/' + id + '"]').click();
  await owner.locator('.offer-option').waitFor();
  const offline = await browser.newPage({ storageState: await first.context().storageState() });
  offline.setDefaultTimeout(8000);
  await offline.addInitScript(() => {
    const WS = window.WebSocket;
    window.WebSocket = class extends WS {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        window.addEventListener('break-link', () => this.close(), { once: true });
      }
    };
  });
  await offline.goto(origin + '/drive/notifications');
  await offline.locator('wasla-inbox').waitFor();
  await offline.getByText(/التحديث اللحظي متوقف/).waitFor({ state: 'hidden' });
  await offline.context().setOffline(true);
  await offline.evaluate(() => window.dispatchEvent(new Event('break-link')));
  await offline.getByText(/التحديث اللحظي متوقف/).waitFor();
  await click(owner, 'إلغاء الطلب');
  let saved = false;
  await owner.route(
    '**/cancel-pending',
    async (route) => {
      const result = await route.fetch();
      saved = result.status() === 200;
      await route.abort();
    },
    { times: 1 },
  );
  await click(owner, 'أكّد الإلغاء');
  await click(owner, 'أعد محاولة الإلغاء');
  assert.ok(saved);
  await owner.getByText(/ألغيت الطلب قبل/).waitFor();
  await owner.reload();
  // No refresh: Socket.IO must close the quote in the open list.
  await first.getByText(/ملغي/).waitFor();
  await offline.context().setOffline(false);
  const entry = offline.locator('[data-event=cancelled]').filter({ hasText: '#' + id });
  await entry.waitFor();
  await offline.getByText(/التحديث اللحظي متوقف/).waitFor({ state: 'hidden' });
  await click(offline, 'تحديث الإشعارات');
  await offline.getByText('غير مقروء · 1', { exact: true }).waitFor();
  assert.equal(await entry.count(), 1);
  await entry.getByText('تفاصيل الطلب').click();
  await offline.getByText(/ملغي/).waitFor();
  await offline.close();
  console.log('PASS cancellation live and reconnected inbox #' + id + ' unread=1');
  await click(second, 'إرسال العرض');
  await second.getByText(/الطلب ملغي/).waitFor();
  await admin.goto(origin + '/admin/orders/' + id);
  await admin.reload();
  await mkdir('../dist/evidence', { recursive: true });
  for (const [name, p] of [
    ['owner', owner],
    ['driver', first],
    ['admin', admin],
  ] as const) {
    const main = p.locator('main');
    await main.getByText(/ملغي/).first().waitFor();
    await main
      .getByText('#' + id, { exact: true })
      .first()
      .waitFor();
    await main.screenshot({
      path: '../dist/evidence/cancel-' + name + '.png',
      mask: [main.locator('bdi').filter({ hasText: /01[0125]\d{8}/ })],
    });
  }
  const state = (
    await pool.query(
      `SELECT status,driver_id, (SELECT count(*)::int FROM order_events WHERE order_id=$1) AS events,
 (SELECT count(*)::int FROM driver_commissions WHERE order_id=$1) AS fees,
 (SELECT count(*)::int FROM notifications WHERE order_id=$1) AS notices,
 (SELECT status FROM offers WHERE order_id=$1) AS quote FROM orders WHERE id=$1`,
      [id],
    )
  ).rows[0];
  assert.deepEqual(state, {
    status: 'cancelled',
    driver_id: null,
    events: 1,
    fees: 0,
    notices: 2,
    quote: 'closed',
  });
  console.log(
    'PASS cancellation #' + id + ' owner, driver, admin, lost response retry ' + JSON.stringify(state),
  );
  // The same disconnected client also exercises a stale list.
  const next = await create();
  await click(owner, 'إلغاء الطلب');
  await offer(first, next);
  await click(first, 'إرسال العرض');
  await first.getByText('راجع عروضي').waitFor();
  const tab = await owner.context().newPage();
  tab.setDefaultTimeout(7000);
  await tab.goto(origin + '/orders/' + next);
  await tab.locator('.offer-option').click();
  await click(tab, 'تأكيد اختيار السائق');
  await tab.getByText('تم تأكيد اختيارك').waitFor();
  await click(owner, 'أكّد الإلغاء');
  await owner
    .locator('.order-card')
    .getByText(/سائق الإلغاء/)
    .waitFor();
  assert.equal(
    (await pool.query('SELECT status FROM orders WHERE id=$1', [next])).rows[0].status,
    'assigned',
  );
  console.log('PASS stale list cancellation after confirmation #' + next);
  assert.deepEqual(errors, []);
  for (const p of screens) await p.context().close();
}
