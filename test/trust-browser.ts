import { sessions } from './browser-sessions.js';
import type { Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import express from 'express';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43222');
const db = await sandbox(true);
const site = express(),
  assets = resolve('../dist/trust-prod/browser');
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43222, '127.0.0.1');
const { attachRealtime } = await import('../src/realtime.js');
const io = attachRealtime(server);
let browser;
let stage = 'login';
try {
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const admin = await browser.newPage();
  admin.setDefaultTimeout(9000);
  assert.ok(
    (
      await admin.request.post(origin + '/api/auth/login', { headers: { Origin: origin }, data: db.admin })
    ).ok(),
  );
  const { owner, first, post, errors } = await sessions(browser, admin, '0114700000', [
    'كريم العدل',
    'سائق آخر',
  ]);
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  const setThreshold = async (n: number) => {
    await admin.goto(origin + '/admin/settings');
    await admin.locator('[name=experience]').fill(String(n));
    await button(admin, 'احفظ إعدادات المشاركة والشارات').click();
    await admin.getByText('تم حفظ إعدادات المشاركة والشارات.').waitFor();
  };
  stage = 'policy';
  await setThreshold(1);
  const pickup = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'العلامة الخفية',
    street: 'الشارع الخاص',
    notes: 'ملاحظة سرية',
  };
  const offer = async () => {
    const { id } = await post(
      owner,
      'orders',
      {
        kind: 'ride',
        pickup,
        destination: pickup,
        luggage: 'أمتعة خاصة',
        passengers: 1,
        other: { name: 'مستفيد خاص', phone: '01022233344' },
        payment: 'cash',
        scheduledAt: null,
        pricePiasters: 8500,
      },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
    const q = await post(first, 'driver/orders/' + id + '/offers', { pricePiasters: 8500, eta: 8 });
    return { id, q };
  };
  const checkBadges = async (id: number, expected: boolean) => {
    await first.goto(origin + '/drive/profile');
    await owner.goto(origin + '/orders/' + id);
    for (const card of [first.locator('wasla-driver-rating'), owner.locator('.offer-option')]) {
      await card.getByText(/جديد/).first().waitFor();
      assert.equal((await card.innerText()).includes('خبرة'), expected);
      assert.ok(!(await card.innerText()).includes('موثّق الهوية'));
    }
  };
  stage = 'new driver';
  const { id, q } = await offer();
  await checkBadges(id, false);
  await post(owner, 'orders/' + id + '/confirm', { pricePiasters: 8500, offerId: q.id });
  await owner.reload();
  stage = 'preview and copy';
  await owner.context().grantPermissions(['clipboard-read', 'clipboard-write'], { origin });
  await button(owner, 'مشاركة الطلب مع شخص موثوق').click();
  const panel = owner.locator('wasla-share section');
  await panel.locator('wasla-shared-card').waitFor();
  await button(owner, 'أنشئ رابط المشاركة').click();
  await button(owner, 'انسخ الرابط').click();
  await owner.getByText('تم نسخ الرابط.').waitFor();
  const url = await owner.evaluate(() => navigator.clipboard.readText());
  await owner.evaluate(() => navigator.clipboard.writeText(''));
  assert.ok(url.startsWith(origin + '/shared#'));
  const folder = '../review/trust/';
  await mkdir(folder, { recursive: true });
  const ownerShot = async (name: string) =>
    panel.screenshot({ path: folder + name + '.png', mask: [panel.locator('input')] });
  stage = 'independent visitor and service worker';
  const visitor = await (
    await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true })
  ).newPage();
  visitor.setDefaultTimeout(12500);
  await visitor.goto(origin + '/');
  await visitor.waitForFunction(() => !!navigator.serviceWorker.controller);
  assert.ok((await visitor.context().cookies()).length === 0);
  let leak = false;
  visitor.on('request', (r) => {
    if (r.url().includes(url.split('#')[1])) leak = true;
  });
  await visitor.goto(url);
  const card = visitor.locator('wasla-shared-card');
  await card.getByText('تم اختيار السائق').waitFor();
  assert.equal(await card.innerText(), await panel.locator('wasla-shared-card').innerText());
  assert.ok(!/مستفيد|010|سرية|الخفية|الشارع الخاص/.test(await card.innerText()));
  stage = 'driver arrival and start';
  await first.goto(origin + '/drive/orders/' + id);
  await button(first, 'أقرّ بوصولي').click();
  await button(first, 'ابدأ المشوار').click();
  await card.getByText('السائق سجّل بدء المشوار').waitFor();
  await card.getByText('بداية المشوار بتوقيت مصر').waitFor();
  await button(owner, 'تحديث المعاينة').click();
  await panel.getByText('السائق سجّل بدء المشوار').waitFor();
  await ownerShot('owner-before');
  const guestShot = async (name: string) =>
    visitor.locator('main').screenshot({ path: folder + name + '.png' });
  await guestShot('visitor-before');
  stage = 'history and revocation';
  const history = await visitor.context().newPage();
  history.setDefaultTimeout(9000);
  await history.goto(url);
  await history.locator('wasla-shared-card').waitFor();
  await history.goto(origin + '/login');
  await history.locator('form').waitFor();
  await button(owner, 'إلغاء المشاركة').click();
  await owner.getByText(/تم إلغاء المشاركة/).waitFor();
  await ownerShot('owner-after');
  const denied = async (p: Page) => {
    await p.getByText(/الرابط غير صالح/).waitFor();
    assert.equal(await p.locator('wasla-shared-card').count(), 0);
    assert.ok(!(await p.locator('main').innerText()).includes('كريم'));
  };
  await denied(visitor);
  await guestShot('visitor-after');
  await history.goBack();
  await denied(history);
  const fresh = await browser.newPage();
  fresh.setDefaultTimeout(8000);
  await fresh.goto(url);
  await denied(fresh);
  assert.equal((await db.pool.query('select * from order_shares')).rowCount, 0);
  stage = 'offline after revocation';
  assert.equal(
    await visitor.evaluate(async () => {
      for (const k of await caches.keys())
        for (const req of await (await caches.open(k)).keys()) {
          if (new URL(req.url).pathname.startsWith('/api/shared') || new URL(req.url).pathname === '/shared')
            return true;
        }
      return false;
    }),
    false,
  );
  await visitor.context().setOffline(true);
  await visitor.getByText(/الاتصال مقطوع/).waitFor();
  assert.equal(await card.count(), 0);
  await visitor.reload({ timeout: 5000 }).catch(() => {});
  assert.equal(await card.count(), 0);
  assert.equal(leak, false);
  console.log(
    'PASS share #' +
      id +
      ' owner preview, guest live start, revoked open/fresh/history, production SW offline, no cached share',
  );
  stage = 'badge threshold and removal';
  await button(first, 'أعلن إتمام المشوار').click();
  await first.locator('[name=score]').waitFor();
  const next = await offer();
  await checkBadges(next.id, true);
  await setThreshold(2);
  await checkBadges(next.id, false);
  assert.equal(
    (await db.pool.query("select count(*)::int n from orders where status='completed'")).rows[0].n,
    1,
  );
  assert.deepEqual(errors, []);
  console.log(
    'PASS badges: new, after completion, withdrawn after policy change, profile matched offer #' + next.id,
  );
} catch (e) {
  console.error(
    'FAIL trust',
    stage,
    e instanceof Error
      ? [
          e.name,
          ...(e.stack ?? '')
            .split('\n')
            .filter((s) => /trust-browser.ts:\d+/.test(s))
            .map((s) => s.match(/trust-browser.ts:\d+/)?.[0]),
        ]
      : 'unknown',
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  await io.close();
  await db.close();
}
