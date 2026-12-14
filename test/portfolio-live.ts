import assert from 'node:assert/strict';
import { chromium } from 'playwright-core';
const origin = process.env.TOUR_ORIGIN || 'http://127.0.0.1:4207';
const browser = await chromium.launch({ channel: 'chrome' });
try {
  const owner = await browser.newContext();
  const config = await (await owner.request.get(origin + '/api/portfolio')).json();
  const headers = { Origin: origin };
  const login = async (ctx: typeof owner, i: number) => {
    const { phone, password } = config.visitors[i];
    const r = await ctx.request.post(origin + '/api/auth/login', { headers, data: { phone, password } });
    assert.equal(r.status(), 200);
  };
  await login(owner, 0);
  // The test harness shares only the tour, never the authenticated session.
  const driver = await browser.newContext();
  await driver.addCookies((await owner.cookies()).filter((c) => /wasla[-_]space/.test(c.name)));
  await login(driver, 1);
  const a = await owner.newPage(),
    b = await driver.newPage();
  const frames: string[] = [];
  for (const page of [a, b]) {
    page.on('websocket', (s) =>
      s.on('framereceived', ({ payload }) => {
        const msg = String(payload);
        if (msg.startsWith('40')) frames.push('connected');
        for (const hint of ['inbox:changed', 'chat:changed'])
          if (page === a && msg.includes(hint)) frames.push(hint);
      }),
    );
  }
  await Promise.all([a.goto(origin + '/orders/3'), b.goto(origin + '/drive/orders/3')]);
  await a.locator('[name=quick]').waitFor();
  await b.locator('[name=quick]').selectOption({ index: 1 });
  await a.waitForTimeout(1500);
  const start = Date.now();
  await b.getByRole('button', { name: 'أرسل الرسالة' }).click();
  await a.locator('.chat-list').getByText(config.phrases[0]).first().waitFor({ timeout: 18000 });
  console.log('Chrome message delay ms', Date.now() - start, 'frames', frames);
  assert.equal(
    (await (await owner.request.get(origin + '/api/notifications')).json()).rows.filter(
      (r: { orderId: number; event: string }) => r.orderId === 3 && r.event === 'message',
    ).length,
    1,
  );
  assert.ok(frames.includes('chat:changed') && frames.includes('inbox:changed'));
} finally {
  await browser.close();
}
