import { chromium } from 'playwright-core';
import assert from 'node:assert/strict';
const origin = process.env.TOUR_ORIGIN || 'http://127.0.0.1:4207';
const browser = await chromium.launch({ channel: 'chrome' });
const page = await browser.newPage({ viewport: { width: 1340, height: 920 } });
const errors: string[] = [];
page.on('pageerror', (e) => errors.push(e.name));
page.on('response', (r) => {
  if (r.status() >= 400 && new URL(r.url()).pathname != '/api/me')
    console.log(r.status(), new URL(r.url()).pathname);
});
page.setDefaultTimeout(25000);
let sockets = 0;
page.on('console', (m) => {
  if (m.type() === 'error') errors.push(m.text().split('?')[0].slice(0, 90));
});
page.on('websocket', (socket) =>
  socket.on('framereceived', ({ payload }) => {
    if (String(payload).startsWith('40')) sockets++;
  }),
);
const click = (name: string) => page.getByRole('button', { name, exact: true }).click();
const go = (path: string) => page.goto(origin + path);
const shot = async (name: string) => {
  await page.evaluate(() => document.fonts.ready.then(() => true));
  assert(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
  await page.screenshot({ path: '../dist/tour/' + name + '.png' });
};
const login = async (role: string, path: string) => {
  if (!page.url().endsWith('/login')) await click('تبديل الحساب');
  await page.locator('[data-role=' + role + ']').click();
  await page.waitForURL(origin + path);
  await page.waitForTimeout(350);
  console.log(role, path);
};
try {
  await go('/');
  await page.locator('.portfolio-strip a').click();
  await page.waitForURL(origin + '/login');
  await page.locator('.tour-grid').waitFor();
  await shot('login');
  await page.setViewportSize({ width: 390, height: 844 });
  await shot('mobile');
  await login('customer', '/orders');
  await page.reload();
  await page.locator('.order-card').first().waitFor();
  await shot('orders');
  const docs = await (await page.request.get(origin + '/api/identity')).json();
  assert.equal(docs[0].state, 'pending');
  const image = await page.request.post(origin + '/api/identity/inspect', {
    headers: { Origin: origin },
    data: { id: docs[0].id },
  });
  assert.equal(image.status(), 200);
  assert.ok((await image.json()).data.length > 50);
  const old = await page.context().storageState();
  await go('/request/ride');
  for (const [k, v] of Object.entries({
    'pickup-village': 'المعادي',
    'destination-village': 'الدقي',
    'pickup-landmark': 'اختبار',
    'destination-landmark': 'العرض',
    passengers: '2',
    proposedPrice: '75',
  }))
    await page.locator('[name=' + k + ']').fill(v);
  await click('راجع الطلب');
  await click('أرسل الطلب');
  await page.waitForURL('**/orders?created=*');
  const id = Number(new URL(page.url()).searchParams.get('created'));
  assert(id);
  console.log('ride', id);
  await login('driver', '/drive');
  const previous = await browser.newContext({ storageState: old });
  assert.equal((await previous.request.get(origin + '/api/me')).status(), 401);
  await go('/drive/available');
  await page
    .locator('article')
    .filter({ hasText: '#' + id })
    .getByText('تفاصيل الطلب')
    .click();
  await page.locator('[name=eta]').fill('7');
  await click('إرسال العرض');
  await page.getByText('راجع عروضي').waitFor();
  await login('customer', '/orders');
  await go('/orders/' + id);
  await page.locator('.offer-option').click();
  await click('تأكيد اختيار السائق');
  await page.getByText('تم تأكيد اختيارك').waitFor();
  await page.locator('[name=quick]').selectOption({ index: 2 });
  await click('أرسل الرسالة');
  await page.locator('.chat-list').getByText('أنتظرك عند ميدان المحطة').first().waitFor();
  await login('driver', '/drive');
  await go('/drive/orders/' + id);
  await page.locator('.chat-list').getByText('أنتظرك عند ميدان المحطة').first().waitFor();
  for (const name of ['أقرّ بوصولي', 'ابدأ المشوار', 'أعلن إتمام المشوار']) await click(name);
  await page.locator('[name=score]').waitFor();
  await login('customer', '/orders');
  await go('/orders/' + id);
  await page.locator('[name=score]').selectOption({ index: 1 });
  await click('احفظ التقييم');
  await page.getByText(/تقييمك 5/).waitFor();
  await click('إزالة من المفضلة');
  await click('أضف السائق للمفضلة');
  await page.getByText('محفوظ في المفضلة').waitFor();
  await page.setViewportSize({ width: 1340, height: 920 });
  await login('admin', '/admin');
  await shot('admin');
  await go('/admin/orders/' + id);
  await page.locator('wasla-execution').waitFor();
  await shot('detail');
  const headers = { Origin: origin };
  for (const path of [
    'auth/register',
    'security/phone',
    'admin/decision',
    'identity',
    'recovery-code',
    'auth/reset',
    'admin/identity/inspect',
    'push/device',
    'driver/settlements',
  ]) {
    assert.equal(
      (await page.request.post(origin + '/api/' + path, { headers, data: {} })).status(),
      403,
      path,
    );
  }
  assert.equal(
    (
      await page.request.post(origin + '/api/admin/settlements/2/decision', {
        headers,
        data: { approved: false, reason: 'تجربة' },
      })
    ).status(),
    200,
  );
  const visitor = await browser.newContext();
  const cfg = await (await visitor.request.get(origin + '/api/portfolio')).json();
  const { phone, password } = cfg.visitors[0];
  assert.equal(
    (await visitor.request.post(origin + '/api/auth/login', { headers, data: { phone, password } })).status(),
    200,
  );
  assert.equal((await visitor.request.get(origin + '/api/orders/' + id)).status(), 404);
  assert.equal((await visitor.request.get(origin + '/api/admin/orders')).status(), 403);
  await click('تبديل الحساب');
  await page.locator('[name=phone]').fill(phone);
  await page.locator('[name=password]').fill(password);
  await click('تسجيل الدخول');
  await page.waitForURL(origin + '/orders');
  assert.equal((await page.request.get(origin + '/api/orders/' + id)).status(), 200);
  console.log('Socket.IO connections', sockets);
  assert.deepEqual(errors, []);
  assert.ok(sockets > 0);
  console.log('PASS isolated browser + revoked session + role boundaries + three roles', id);
} catch (e) {
  console.error((await page.locator('main').innerText()).slice(-265));
  throw e;
} finally {
  await browser.close();
}
