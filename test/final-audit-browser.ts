import { chromium, type Page } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { sessions } from './browser-sessions.js';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import express from 'express';
import assert from 'node:assert/strict';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43229');
const db = await sandbox();
const assets = resolve(
  '../dist/' + (process.argv.includes('--standalone') ? 'audit-prod' : 'trust-prod') + '/browser',
);
const site = express();
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res, next) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43229, '127.0.0.1');
const io = (await import('../src/realtime.js')).attachRealtime(server);
await once(server, 'listening');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
const evidence = '../review/final-audit/';
await mkdir(evidence, { recursive: true });
const inventory: object[] = [];
let stage = 'fixtures';
try {
  const admin = await browser.newPage({ timezoneId: 'America/Los_Angeles' }),
    guest = await browser.newPage();
  await db.pool.query("UPDATE accounts SET can_identity=true WHERE role='admin'");
  await admin.goto(origin + '/login');
  await admin.locator('[name=phone]').fill(db.admin.phone);
  await admin.locator('[name=password]').fill(db.admin.password);
  await admin.locator('form button[type=submit]').first().click();
  await admin.waitForURL(origin + '/admin');
  const { owner, first, post, errors } = await sessions(browser, admin, '0102529000', [
    'سائق التدقيق',
    'سائق ثان',
  ]);
  const point = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'المكتبة',
  };
  const request = (scheduledAt: string | null) =>
    post(
      owner,
      'orders',
      {
        kind: 'ride',
        pickup: point,
        destination: { ...point, village: 'الدقي', villageId: '10000000-0000-4000-8000-000000000004' },
        passengers: 2,
        luggage: '',
        pricePiasters: 8300,
        payment: 'cash',
        other: null,
        scheduledAt,
      },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
  const confirmed = await request('2091-05-08T12:00');
  const offer = await post(first, 'driver/orders/' + confirmed.id + '/offers', {
    pricePiasters: 8100,
    eta: 4,
  });
  await post(owner, 'orders/' + confirmed.id + '/confirm', { offerId: offer.id, pricePiasters: 8100 });
  const pending = await request('2091-05-09T12:00');
  const older = await request(null);
  await db.pool.query(
    "UPDATE orders SET created_at=(((now() AT TIME ZONE 'Africa/Cairo')::date-7)+time '23:59') AT TIME ZONE 'Africa/Cairo' WHERE id=$1",
    [older.id],
  );
  const goto = async (p: Page, path: string) => {
    stage = path;
    await p.goto(origin + path, { waitUntil: 'domcontentloaded' });
    await p.waitForFunction(
      () =>
        document.querySelector('main')?.getAttribute('aria-busy') === 'false' &&
        document.querySelector('router-outlet + *'),
      undefined,
      { timeout: 8000 },
    );
    await p.evaluate(async () => {
      await document.fonts.ready;
    });
  };
  for (const p of [admin, guest, owner, first]) {
    p.setDefaultTimeout(8500);
    p.on('pageerror', (e) => errors.push(e.name));
    p.on('response', (r) => {
      if (r.status() >= 500) errors.push('HTTP ' + r.status());
    });
  }
  stage = 'coverage failure';
  await guest.route('**/api/coverage', (r) => r.abort(), { times: 1 });
  await goto(guest, '/');
  const retry = guest.getByText('إعادة تحميل الخدمات', { exact: true });
  await retry.waitFor();
  assert.equal(await guest.locator('a.service-card').count(), 0);
  await retry.click();
  await guest.locator('a.service-card').first().waitFor();
  assert.equal(await guest.locator('a.service-card').count(), 3);
  stage = 'publish';
  await admin.locator('a[href="/admin/content"]:visible').first().click();
  await admin.locator('[name=faq]').fill('إزاي أراجع حالة مشواري في وصلة؟');
  await admin.getByText('اعرض المعاينة قبل الحفظ', { exact: true }).click();
  await admin.locator('[name=faq]').fill('افتح طلباتي لمتابعة الطلب في وصلة.');
  assert.equal(await admin.getByText('احفظ وانشر المحتوى', { exact: true }).count(), 0);
  await admin.getByText('اعرض المعاينة قبل الحفظ', { exact: true }).click();
  await admin.locator('[name=reason]').fill('مراجعة مركز الدعم');
  await admin.getByText('احفظ وانشر المحتوى', { exact: true }).click();
  await admin.getByText('تم نشر المحتوى.', { exact: true }).waitFor();
  await guest.addInitScript(() =>
    localStorage.setItem('wasla.sandbox.platform-content', JSON.stringify({ faq: 'محتوى محلي غير منشور' })),
  );
  await goto(guest, '/help');
  await guest.getByText('افتح طلباتي لمتابعة الطلب في وصلة.', { exact: true }).waitFor();
  assert.equal(await guest.getByText(/محتوى محلي غير منشور/).count(), 0);
  await goto(admin, '/admin/audit');
  await admin.locator('[name=term]').fill('مراجعة مركز الدعم');
  await admin.locator('[name=period]').selectOption('today');
  await admin.getByRole('button', { name: 'بحث', exact: true }).click();
  await admin.getByText('نشر المساعدة', { exact: true }).waitFor();
  await admin.locator('main').screenshot({ path: evidence + 'audit.png' });
  await goto(owner, '/admin/audit');
  assert.equal(new URL(owner.url()).pathname, '/admin-access');
  await goto(owner, '/request/ride?villageDemo=1');
  assert.equal(await owner.locator('[name=pickup-landmark]').inputValue(), '');
  await goto(admin, '/admin/orders');
  const list = admin.locator('article.admin-row');
  const state = admin.getByLabel('حالة الطلب');
  await state.selectOption('active');
  assert.equal(await list.count(), 3);
  await admin.locator('[name=adminPeriod]').selectOption('week');
  assert.equal(await list.count(), 2);
  await state.selectOption('upcoming');
  assert.equal(await list.count(), 1);
  await admin.locator('[name=adminVillage]').selectOption({ label: 'الدقي' });
  assert.equal(await list.count(), 0);
  await admin.locator('[name=adminVillage]').selectOption({ label: 'المعادي' });
  assert.equal(await list.count(), 1);
  await list.locator('a').click();
  await admin.getByRole('button', { name: 'مراجعة العروض والتقييمات' }).click();
  await admin.locator('wasla-order-review').getByText(/مختار/).waitFor();
  assert.equal(
    (await db.pool.query("SELECT count(*)::int n FROM orders WHERE scheduled_at>now() AND status='assigned'"))
      .rows[0].n,
    1,
  );
  console.log(
    'PASS publish, private audit, same Cairo period, confirmed subset, origin, selected offer',
    confirmed.id,
  );
  const routes: [string, Page, string[]][] = [
    ['guest', guest, ['/', '/login', '/register', '/recover', '/admin-access', '/help', '/shared']],
    [
      'customer',
      owner,
      [
        '/account',
        '/addresses',
        '/favorites',
        '/verification',
        '/support',
        '/violations',
        '/notifications',
        '/request/ride',
        '/request/parcel',
        '/request/shopping',
        '/orders',
        '/orders/' + pending.id,
        '/orders/' + confirmed.id,
      ],
    ],
    [
      'driver',
      first,
      [
        '/drive/join',
        '/drive',
        '/drive/available',
        '/drive/offers',
        '/drive/current',
        '/drive/bookings',
        '/drive/history',
        '/drive/profile',
        '/drive/finance',
        '/drive/support',
        '/drive/notifications',
        '/drive/violations',
        '/drive/orders/' + confirmed.id,
      ],
    ],
    [
      'admin',
      admin,
      [
        '/admin',
        '/admin/accounts',
        '/admin/identity',
        '/admin/areas',
        '/admin/settings',
        '/admin/content',
        '/admin/audit',
        '/admin/orders',
        '/admin/orders/' + confirmed.id,
        '/admin/finance',
        '/admin/settlements',
        '/admin/tickets',
        '/admin/appeals',
        ...[
          'accounts/joining',
          'accounts/changes',
          'accounts/customers',
          'accounts/available',
          'accounts/approved',
          'orders/active',
          'orders/completed',
          'orders/cancelled',
          'orders/upcoming',
          'finance/debt',
          'finance/paid',
          'finance/commissions',
          'settlements/pending',
          'tickets/urgent',
          'tickets/waiting',
          'tickets/open',
          'tickets/appealed',
          'appeals/appeals',
        ].map((s) => '/admin/' + s.replace('/', '/results/')),
      ],
    ],
  ];
  const problems: string[] = [];
  for (const width of [360, 1440]) {
    for (const [role, page, paths] of routes) {
      await page.setViewportSize({ width, height: width === 360 ? 800 : 960 });
      for (const path of paths) {
        await goto(page, path);
        await page.waitForTimeout(110);
        const row = await page.evaluate(() => {
          const controls = Array.from(
            document.querySelectorAll('button, a[href],input:not([type=hidden]),select,textarea,summary'),
          ).filter((e) => e.getClientRects().length);
          const forms = document.querySelectorAll('form').length;
          const alerts = document.querySelectorAll('main [role=alert]').length;
          const overflow = document.documentElement.scrollWidth - innerWidth;
          const rtl = document.dir === 'rtl';
          return {
            forms,
            alerts,
            overflow,
            rtl,
            controls: controls.map((e) => [
              e.tagName,
              e.getAttribute('name') ?? e.getAttribute('type') ?? '',
            ]),
          };
        });
        const actual = new URL(page.url()).pathname;
        inventory.push({ width, role, path, actual, ...row });
        if (actual !== path || row.overflow > 1 || !row.rtl || row.alerts)
          problems.push([width, path, actual, row.overflow, row.alerts].join(' '));
      }
    }
    console.log('PASS route checks', width, inventory.length);
  }
  await writeFile(evidence + 'routes.json', JSON.stringify(inventory, null, 1) + '\n');
  console.log('Layout or routing exceptions', JSON.stringify(problems));
  assert.deepEqual(problems, []);
  stage = 'login redirect to violations';
  const credentials = { phone: '01025290119', password: crypto.randomUUID() };
  await post(guest, 'auth/register', { ...credentials, name: 'تجربة الرجوع' });
  await post(guest, 'logout', {});
  await goto(guest, '/violations');
  assert.equal(new URL(guest.url()).pathname, '/login');
  assert.equal(new URL(guest.url()).searchParams.get('next'), '/violations');
  await guest.locator('[name=phone]').fill(credentials.phone);
  await guest.locator('[name=password]').fill(credentials.password);
  await guest.locator('form button[type=submit]').first().click();
  await guest.waitForURL(origin + '/violations');
  await guest.locator('wasla-discipline').waitFor({ state: 'attached' });
  console.log('PASS customer login returns to violations');
  await post(owner,'auth/login',credentials);
  await goto(guest,'/account');
  await guest.locator('wasla-devices summary').click();
  await guest.getByText('الخروج من الأجهزة الأخرى',{exact:true}).click();
  await guest.getByText('الخروج من الأجهزة الأخرى',{exact:true}).waitFor({state:'hidden'});
  assert.equal((await owner.request.get(origin+'/api/me')).status(),401);
  console.log('PASS revoke another browser');
  stage = 'suspended records';
  const account = await (await first.request.get(origin + '/api/me')).json();
  await post(admin, 'admin/decision', {
    id: account.id,
    version: account.version,
    kind: 'driver',
    status: 'suspended',
    reason: 'تدقيق صلاحية السجل',
  });
  await goto(first, '/drive/join');
  await first.locator('main a[href="/drive/finance"]').first().click();
  await first.waitForURL(origin + '/drive/finance');
  await first.locator('wasla-live-finance').waitFor({ state: 'attached' });
  assert.equal((await first.request.get(origin + '/api/driver/me')).status(), 403);
  console.log('PASS retry after coverage loss and suspended driver finance');
  assert.deepEqual(errors, []);
  console.log('PASS audit Chrome RTL and route inventory', inventory.length);
} catch (e) {
  console.error('FAIL audit', stage, e instanceof Error ? e.message.slice(0, 240) : 'unknown');
  process.exitCode = 1;
} finally {
  await browser.close();
  await new Promise<void>((done) => io.close(() => done()));
  await db.close();
}
