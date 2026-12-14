import assert from 'node:assert/strict';
import { mkdir } from 'node:fs/promises';
import type { Page, Browser } from 'playwright-core';
import type { Pool } from 'pg';

export async function dashboardJourney(
  browser: Browser,
  admin: Page,
  pool: Pool,
  id: number,
  credentials: { phone: string; password: string },
) {
  const origin = process.env.ORIGIN!;
  const mobile = await browser.newPage({
    viewport: { width: 390, height: 844 },
    isMobile: true,
    hasTouch: true,
  });
  mobile.setDefaultTimeout(8000);
  await admin.setViewportSize({ width: 1440, height: 900 });
  await admin.context().clearCookies();
  await mkdir('../review/dashboard', { recursive: true });
  const totals = async () =>
    (
      await pool.query(`select sum(commissions)::int commissions,sum(paid)::int paid,sum(debt)::int debt,
   (select count(*)::int from settlements s where not exists(select from settlement_decisions where settlement_id=s.id)) pending
   from driver_balances`)
    ).rows[0];
  const before = await totals();
  assert.equal(before.pending, 1);
  const snapshot = async (p: Page, phase: string, expected: Record<string, number>) => {
    const board = p.locator('wasla-dashboard');
    await board.locator('[data-metric=debt]').waitFor();
    for (const [key, value] of Object.entries(expected)) {
      const tile = board.locator('[data-metric="' + key + '"]');
      assert.equal(await tile.getAttribute('data-value'), String(value), key);
    }
    assert.ok(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await p.evaluate(() => document.fonts.ready.then(() => true));
    await p.screenshot({
      fullPage: true,
      path: '../review/dashboard/' + (p === mobile ? 'mobile' : 'desktop') + '-' + phase + '.png',
    });
  };
  for (const p of [mobile, admin]) {
    await p.goto(origin + '/login');
    await p.locator('input[name=phone]').fill(credentials.phone);
    await p.locator('input[name=password]').fill(credentials.password);
    if (p === mobile) await p.route('**/api/admin/dashboard?*', (r) => r.abort(), { times: 1 });
    await p.locator('form button[type=submit]').first().click();
    await p.waitForURL('**/admin');
    if (p === mobile) {
      const retry = p.locator('wasla-dashboard').getByText('حاول مرة أخرى');
      await retry.waitFor();
      assert.equal(await p.locator('[data-metric]').count(), 0);
      await retry.click();
    }
    await snapshot(p, 'before', before);
    await p.locator('[data-metric=pending]').click();
    const list = p.locator('wasla-board-list');
    await list.getByText('1 نتيجة · صفحة 1').waitFor();
    await list.locator('a[href="/admin/settlements/' + id + '"]').click();
    await p.locator('[name=decisionReason]').waitFor();
  }
  console.log('PASS: dashboard pending #' + id + ' desktop/mobile before ' + JSON.stringify(before));
  return async () => {
    const after = await totals();
    assert.deepEqual(after, {
      commissions: before.commissions,
      paid: before.paid + 3000,
      debt: before.debt - 3000,
      pending: before.pending - 1,
    });
    for (const p of [mobile, admin]) {
      const menu = p.locator('.admin-mobile-nav summary');
      if (await menu.isVisible()) await menu.click();
      await p.locator('wasla-admin-frame nav a[href="/admin"]:visible').first().click();
      await snapshot(p, 'after', after);
    }
    await admin.locator('select[name=originVillage]').selectOption('10000000-0000-4000-8000-000000000002');
    await admin.locator('[data-metric=active][data-value="0"]').waitFor();
    await admin.locator('[data-metric=active]').click();
    await admin.getByText('لا توجد نتائج لهذا الاختيار.').waitFor();
    await admin.goto(origin + '/admin/settlements?filter=pending');
    await admin.waitForURL('**/admin/settlements/results/pending');
    await admin.getByText('لا توجد نتائج لهذا الاختيار.').waitFor();
    await mobile.close();
    console.log('PASS: dashboard after #' + id + ' ' + JSON.stringify(after));
  };
}
