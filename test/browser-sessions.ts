import type { Browser, Page } from 'playwright-core';
import assert from 'node:assert/strict';
export async function sessions(browser: Browser, admin: Page, phonePrefix: string, drivers: string[]) {
  const origin = process.env.ORIGIN!;
  const errors: string[] = [];
  const screens = await Promise.all(
    [390, 420, 420].map(async (width) =>
      (
        await browser.newContext({ timezoneId: 'America/Los_Angeles', viewport: { width, height: 900 } })
      ).newPage(),
    ),
  );
  const [owner, first, second] = screens;
  const post = async (p: Page, path: string, data: object, headers = {}) => {
    const res = await p.request.post(origin + '/api/' + path, {
      data,
      headers: { Origin: origin, ...headers },
    });
    assert.equal(res.status(), 200, path);
    return res.json();
  };
  for (const [i, page] of screens.entries()) {
    page.setDefaultTimeout(7000);
    page.on('pageerror', () => errors.push('page error'));
    const { id } = await post(page, 'auth/register', {
      phone: phonePrefix + i,
      password: crypto.randomUUID(),
      name: 'اختبار',
    });
    if (i === 0) continue;
    await post(page, 'driver/apply', {
      village: 'المعادي',
      name: drivers[i - 1],
      vehicle: 'سيارة',
      services: ['ride', 'parcel', 'shopping'],
      payments: ['cash'],
      document: true,
    });
    await post(admin, 'admin/decision', {
      id,
      version: 1,
      kind: 'driver',
      status: 'approved',
      reason: 'مراجعة للاختبار',
    });
    await page.goto(origin + '/drive');
    await page.locator('button[aria-pressed=false]').click();
    await page.locator('button[aria-pressed=true]').waitFor();
  }

  return { screens, owner, first, second, post, errors, origin };
}
