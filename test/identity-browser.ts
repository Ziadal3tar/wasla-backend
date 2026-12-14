import { sample } from './identity-fixture.js';
import { sessions } from './browser-sessions.js';
import type { Page } from 'playwright-core';
import { chromium } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import express from 'express';
import { resolve } from 'node:path';
import { mkdir } from 'node:fs/promises';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43223');
const db = await sandbox(true);
const site = express(),
  assets = resolve('../dist/trust-prod/browser');
// Simulate loss after the real API committed, after headers so Chrome cannot transparently resend on a stale connection.
let dropUpload = false,
  lost = 0;
site.post('/api/identity', (_, res, next) => {
  if (dropUpload) {
    dropUpload = false;
    res.json = () => {
      lost++;
      res.set({ 'Content-Type': 'application/json', 'Content-Length': '100' });
      res.write('{', () => res.destroy());
      return res;
    };
  }
  next();
});
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43223, '127.0.0.1');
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
  const { owner, first, post, errors } = await sessions(browser, admin, '0114800000', [
    'كريم العدل',
    'سائق آخر',
  ]);
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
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

  const folder = '../review/identity/';
  await mkdir(folder, { recursive: true });
  const grant = async (on: boolean) =>
    db.pool.query(
      "update accounts set can_identity=$1, can_manage_accounts=false, can_finance=false,can_review=false where role='admin'",
      [on],
    );
  const { id: orderId } = await offer();
  const checkBadge = async (expected: boolean) => {
    await first.goto(origin + '/drive/profile');
    await owner.goto(origin + '/orders/' + orderId);
    for (const card of [first.locator('wasla-driver-rating'), owner.locator('.offer-option')]) {
      await card.getByText(/جديد/).first().waitFor();
      assert.equal((await card.innerText()).includes('موثّق الهوية'), expected);
    }
    const me = await (await first.request.get(origin + '/api/me')).json();
    assert.equal(me.phoneVerified, false);
    assert.equal(me.driver.status, 'approved');
    assert.equal(me.verification === 'verified', expected);
    assert.ok((await first.request.get(origin + '/api/driver/market')).ok());
  };
  const upload = async (who: Page, next = false, license = false) => {
    stage='open upload form';
    await who.goto(origin + '/verification');
    const ui = who.locator('wasla-identity');
    if (license) await ui.locator('select').selectOption('license');
    await ui.locator('input[type=file]').setInputFiles({
      name: 'synthetic.png',
      mimeType: 'image/png',
      buffer: Buffer.from(await sample(), 'base64'),
    });
    const send = button(who, next ? 'إعادة التقديم أو التجديد' : 'إرسال المستند');
    if (who === owner) {
      dropUpload = true;
      await send.click();
      await ui.getByText('تعذّر الاتصال بالخدمة. جرّب تاني.').waitFor();
      assert.equal(lost, 1);
      assert.equal((await db.pool.query('select from identity_documents')).rowCount, 5);
    }
    stage='submit synthetic file';
    await send.click();
    await ui.getByText('تم إرسال المستند. راجع حالته هنا.').waitFor();
    await ui.locator('article').first().getByText('قيد المراجعة').waitFor();
    assert.equal(await who.evaluate(() => document.body.scrollWidth > innerWidth), false);
  };
  const open = async () => {
    await admin.goto(origin + '/admin');
    stage='navigate via visible document review link';
    await admin.locator('a[href="/admin/identity"]:visible').filter({ hasText: 'مراجعة المستندات' }).first().click();
    stage='open private image';
    await button(admin, 'عرض المستند').click();
    stage='wait for decoded review image';
    await admin.waitForFunction(
      () => !!document.querySelector<HTMLImageElement>('wasla-identity img')?.naturalWidth,
    );
  };
  const decide = async (name: string) => {
    await button(admin, name).click();
    await admin.getByText('تم تسجيل القرار.').waitFor();
  };
  const approve = async (date: string) => {
    await open();
    await admin.locator('wasla-identity input[type=date]').fill(date);
    await decide('اعتماد بعد المطابقة');
  };
  stage = 'license optional, independently reviewed';
  await grant(true);
  for (const route of ['admin/accounts', 'tickets', 'admin/dashboard/list?board=debt']) {
    assert.equal((await admin.request.get(origin + '/api/' + route)).status(), 403, route);
  }
  await upload(first, false, true);
  await approve('2099-01-01');
  await checkBadge(false);
  stage = 'submit and inspect synthetic';
  await upload(first);
  await open();
  await admin.locator('wasla-identity').screenshot({ path: folder + 'review.png' });
  stage = 'withdraw permission while inspecting';
  await grant(false);
  const refused = admin.waitForResponse((r) => r.url().endsWith('/admin/identity/decision'));
  await button(admin, 'رفض مع السبب').click();
  assert.equal((await refused).status(), 403);
  await admin.locator('wasla-identity img').waitFor({ state: 'detached' });
  await grant(true);
  stage = 'reject and resubmit';
  await open();
  await decide('رفض مع السبب');
  await button(first, 'تحديث الحالة').click();
  await first.getByText('الصورة غير واضحة').waitFor();
  await first
    .locator('wasla-identity article')
    .first()
    .screenshot({ path: folder + 'rejected.png' });
  await upload(first, true);
  await approve('2032-01-01');
  await checkBadge(true);
  await first.locator('wasla-driver-rating').screenshot({ path: folder + 'badge.png' });
  stage = 'expiry at Cairo midnight';
  await db.pool.query(
    "CREATE OR REPLACE FUNCTION identity_now() RETURNS timestamptz LANGUAGE sql VOLATILE AS $$ SELECT '2032-01-01 22:00:00Z'::timestamptz $$",
  );
  await checkBadge(false);
  await first.goto(origin + '/verification');
  await first.getByText('منتهي الصلاحية').waitFor();
  stage = 'renew then revoke';
  await upload(first, true);
  await approve('2034-01-01');
  await checkBadge(true);
  await admin.goto(origin + '/admin/identity');
  await admin.locator('wasla-identity select').first().selectOption('verified');
  await admin.locator('article').filter({ hasText: 'بطاقة الهوية' }).getByText('عرض المستند').click();
  await decide('سحب الاعتماد');
  await checkBadge(false);
  await first.goto(origin + '/verification');
  await first.getByText('مسحوب').waitFor();
  await first.locator('wasla-identity').screenshot({ path: folder + 'history.png' });
  stage = 'customer, committed upload retry, private image and PWA';
  await upload(owner);
  await owner.waitForFunction(() => !!navigator.serviceWorker.controller);
  await button(owner, 'عرض المستند').click();
  await owner.locator('wasla-identity img').waitFor();
  for (const p of [owner, admin, first]) {
    assert.equal(
      await p.evaluate(async () => {
        for (const k of await caches.keys()) {
          const c = await caches.open(k);
          if (
            (await c.keys()).some(
              (r) => r.url.includes('/api/identity') || r.url.includes('/api/admin/identity'),
            )
          )
            return true;
        }
        return false;
      }),
      false,
    );
  }
  const history = (
    await db.pool.query('SELECT kind,revision,state FROM identity_cases ORDER BY kind,revision,state')
  ).rows;
  const audit = (
    await db.pool.query(
      'SELECT action,count(*)::int AS n FROM identity_audit GROUP BY action ORDER BY action',
    )
  ).rows;
  assert.deepEqual(
    history.map((r) => r.state),
    ['pending', 'rejected', 'superseded', 'revoked', 'verified'],
  );
  assert.deepEqual(
    audit.map((r) => r.n),
    [3, 7, 1, 1, 5],
  );
  assert.deepEqual(errors, []);
  console.log('PASS identity Chrome ' + JSON.stringify({ orderId, lost, history, audit }));
} catch (e) {
  console.error(
    'FAIL identity',
    stage,
    e instanceof Error
      ? [
          e.name,
          ...(e.stack ?? '')
            .split('\n')
            .filter((s) => /identity-browser.ts:\d+/.test(s))
            .map((s) => s.match(/identity-browser.ts:\d+/)?.[0]),
        ]
      : 'unknown',
  );
  process.exitCode = 1;
} finally {
  await browser?.close();
  await io.close();
  await db.close();
}
