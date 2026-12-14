import {cancelJourney} from './cancel-browser.js';
import {ticketsJourney} from './tickets-browser.js';
import {communicationJourney} from './communication-browser.js';
import {directJourney} from './direct-browser.js';
import {financeJourney} from './finance-browser.js';
import {offerJourney} from './offers-browser.js';
import {orderJourney} from './orders-browser.js';
import { chromium, type Page } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { once } from 'node:events';
import assert from 'node:assert/strict';
import express from 'express';
import { resolve } from 'node:path';
process.env.ORIGIN = 'http://127.0.0.1:43219';
const db = await sandbox(true);
const site = express();
const assets = resolve('../dist/e2e/browser');
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43219, '127.0.0.1');
const {attachRealtime}=await import('../src/realtime.js');
const io=attachRealtime(server);
let stage = 'startup';
let browser;
try {
  await once(server, 'listening');
  browser = await chromium.launch({ channel: 'chrome', headless: true });
  const origin = process.env.ORIGIN!;
  const phone = '01098765432',
    password = crypto.randomUUID();
  const customer = await browser.newPage({ timezoneId:'America/Los_Angeles',viewport: { width: 390, height: 844 } });
  const admin = await (await browser.newContext()).newPage();
  const other = await browser.newPage();
  const errors: string[] = [];
  let otpRequests = 0;
  const actions: number[] = [];
  customer.on('response', (r) => {
    if (r.url().endsWith('/api/driver/me')) actions.push(r.status());
  });
  for (const p of [customer, admin, other]) {
    p.setDefaultTimeout(8000);
    p.on('pageerror', () => errors.push('Page error'));
    p.on('request', (r) => {
      if (r.url().includes('/api/auth/code')) otpRequests++;
    });
  }
  const field = (page: Page, name: string) => page.locator('input[name="' + name + '"]');
  const submit = (page: Page) => page.locator('form button[type=submit]').first().click();
  async function login(p: Page, number: string, secret: string) {
    await p.goto(origin + '/login');
    await field(p, 'phone').fill(number);
    await field(p, 'password').fill(secret);
    await submit(p);
  }
  await customer.goto(origin + '/account');
  await customer.waitForURL('**/login?**');
  async function saveCode(p: Page) {
    const label = p.locator('dialog code');
    await label.waitFor();
    const value = (await label.innerText()).trim();
    assert.ok(/^[A-F0-9]{4}(-[A-F0-9]{4}){7}$/.test(value));
    await p.getByRole('button', { name: 'حفظت الكود، كمّل' }).click();
    await label.waitFor({ state: 'detached' });
    assert.ok(
      await p.evaluate((code) => {
        const stores = JSON.stringify([localStorage, sessionStorage, location.href])
          .toLowerCase()
          .replaceAll('-', '');
        return !stores.includes(code.toLowerCase().replaceAll('-', ''));
      }, value),
    );
    return value;
  }
  stage = 'visitor ride form';
  await customer.goto(origin + '/request/ride');
  for (const [key, value] of Object.entries({
    'pickup-village': 'المعادي',
    'pickup-landmark': 'مكتبة وصلة',
    'destination-village': 'الدقي',
    'destination-landmark': 'باب الحديقة',
    passengers: '3',
    luggage: 'حقيبة زرقاء',
    proposedPrice: '137',
  })) {
    await field(customer, key).fill(value);
  }
  await submit(customer);
  const summary = customer.locator('wasla-request-summary').first();
  const original = await summary.innerText();
  assert.ok(
    original.includes('مكتبة وصلة') && original.includes('باب الحديقة') && original.includes('حقيبة زرقاء'),
  );
  await customer.getByRole('button', { name: 'ادخل حسابك وكمّل الطلب' }).click();
  await customer.getByRole('link', { name: 'إنشاء حساب' }).click();
  stage = 'register without OTP';
  await customer.waitForURL('**/register?**');
  await field(customer, 'name').waitFor();
  await field(customer, 'phone').fill(phone);
  await field(customer, 'password').fill(password);
  await submit(customer);
  const code = await saveCode(customer);
  stage = 'restore ride after registration and reload';
  await customer.waitForURL('**/request/ride?resume=1');
  await customer.getByRole('button', { name: 'أرسل الطلب' }).waitFor();
  assert.equal(await summary.innerText(), original);
  await customer.reload();
  await customer.getByRole('button', { name: 'أرسل الطلب' }).waitFor();
  assert.equal(await summary.innerText(), original);
  await customer.getByRole('link', { name: 'حسابي', exact: true }).first().click();
  await customer.getByText('رقم الموبايل غير موثّق', { exact: true }).waitFor();
  console.log('PASS: visitor ride summary unchanged after signup and reload, mobile unverified');
  stage = 'driver approval';
  await customer.getByText('اشتغل سائق مع وصلة', { exact: true }).first().click();
  await field(customer, 'village').fill('المعادي');
  await field(customer, 'vehicle').fill('سيارة تجريبية');
  const checks = customer.locator('form input[type=checkbox]');
  await checks.nth(0).check();
  await checks.nth(3).check();

  await submit(customer);
  await customer.getByText('في انتظار المراجعة', { exact: true }).waitFor();
  await customer.goto(origin + '/drive');
  await customer.waitForURL('**/drive/join');
  await login(admin, db.admin.phone, db.admin.password);
  await admin.waitForURL('**/admin');
  await admin.locator('[data-metric=joining]').click();
  await admin.locator('wasla-reviews a[href="/admin/accounts"]').last().click();
  await admin.waitForURL('**/admin/accounts');
  const article = admin.locator('article').filter({ hasText: phone });
  await article.locator('input').fill('مراجعة تجريبية');
  await article.getByRole('button', { name: 'اعتماد السائق' }).click();
  await article.getByRole('button', { name: 'إيقاف القيادة' }).waitFor();
  await customer.goto(origin + '/drive');
  await customer.locator('wasla-driver-hub').waitFor();
  stage = 'driver suspension on open page';
  const toggle = customer.locator('button[aria-pressed]');
  await toggle.waitFor();
  await article.locator('input').fill('إيقاف القيادة مؤقتًا');
  await article.getByRole('button', { name: 'إيقاف القيادة' }).click();
  await article.getByRole('button', { name: 'إعادة القيادة' }).waitFor();
  const before = actions.length;
  await toggle.click();
  await customer.waitForURL('**/drive/join');
  assert.equal(actions[before], 403);
  await customer.goto(origin + '/account');
  await customer.getByText('رقم الموبايل غير موثّق', { exact: true }).waitFor();
  await field(customer, 'name').fill('عميل وصلة');
  await submit(customer);
  await customer.getByText('حفظنا اسمك.').waitFor();
  console.log('PASS: next driver operation denied 403, customer profile update succeeded');
  stage='order journey';
  await orderJourney(customer,admin,db.pool);
  stage = 'recover from second browser context';
  const replacement = crypto.randomUUID();
  async function recover(input: string) {
    await other.goto(origin + '/recover');
    await field(other, 'phone').fill(phone);
    await field(other, 'code').fill(input);
    await field(other, 'password').fill(replacement);
    await submit(other);
  }
  await recover(crypto.randomUUID());
  await other.getByRole('alert').waitFor();
  await recover(code);
  const rotated = await saveCode(other);
  assert.ok(rotated !== code);
  await other.getByText(/كلمة المرور اتغيّرت/).waitFor();
  stage = 'session revoked in open browser';
  const revoked = customer.waitForResponse((r) => r.url().endsWith('/api/name'));
  await submit(customer);
  assert.equal((await revoked).status(), 401);
  await customer.waitForURL('**/login');
  await recover(code);
  await other.getByRole('alert').waitFor();
  await login(customer, phone, replacement);
  await customer.waitForURL('**/orders');
  console.log(
    'PASS: wrong and reused code rejected, replacement issued, previous browser redirected to login',
  );
  stage = 'legacy customer creates a recovery code';
  await login(other, db.legacy.phone, db.legacy.password);
  await other.waitForURL('**/orders');
  await other.goto(origin + '/account');
  await other.getByText('رقم الموبايل غير موثّق', { exact: true }).waitFor();
  await other.locator('summary').filter({ hasText: 'كود الاسترداد' }).click();
  await field(other, 'currentPassword').fill(db.legacy.password);
  await other.getByRole('button', { name: 'إصدار كود جديد' }).click();
  await saveCode(other);
  await other.getByRole('button', { name: 'تسجيل الخروج' }).click();
  await other.waitForURL(origin + '/');
  stage = 'suspend account and verify demo isolation';
  await admin.reload();
  await article.locator('input').fill('إيقاف تجريبي');
  await article.getByRole('button', { name: 'إيقاف الحساب' }).click();
  await article.getByRole('button', { name: 'تنشيط الحساب' }).waitFor();
  await customer.reload();
  await customer.waitForURL('**/login?**');
  await customer.goto(origin + '/demo');
  await customer.getByRole('button', { name: 'ادخل كشخصية مسؤول المنصة' }).click();
  await customer.waitForURL('**/admin');
  await customer.getByText('اخرج من المعاينة').waitFor();
  assert.equal((await customer.request.get(origin + '/api/admin/accounts')).status(), 401);
  assert.equal((await customer.request.get(origin + '/api/driver/market')).status(),401);
  await customer.getByText('اخرج من المعاينة').click();
  await customer.waitForURL(origin + '/');
  await customer.goto(origin + '/admin');
  await customer.waitForURL('**/admin-access');
  console.log('PASS: legacy customer issued code after re-authentication, demo admin API denied 401');
  assert.equal(otpRequests, 0);
  stage='driver and customer offers';
  await offerJourney(browser,admin,db.pool);
  stage='driver finance';
  await financeJourney(browser,admin,db.pool,db.admin);
  stage='feedback and direct requests';
  await directJourney(browser,admin,db.pool);
  stage='communication';
  await communicationJourney(browser,admin,db.pool);
  stage='tickets';
  await ticketsJourney(browser,admin,db.pool);
  stage='cancel pending';
  await cancelJourney(browser,admin,db.pool);
  stage='dashboard pagination';
  await admin.goto(origin+'/admin');
  const total=(await db.pool.query("SELECT count(*)::int n FROM accounts WHERE role='customer'")).rows[0].n;
  assert.ok(total>10);
  const tile=admin.locator('[data-metric=customers]');
  assert.equal(await tile.getAttribute('data-value'),String(total));
  await tile.click();
  await admin.locator('wasla-reviews').getByText(new RegExp(total+' نتيجة')).first().waitFor();
  const list=admin.locator('wasla-reviews article');
  assert.equal(await list.count(),10);
  const first=await list.first().innerText();
  await admin.getByRole('button',{name:'التالي',exact:true}).click();
  await admin.waitForFunction(first=>document.querySelector<HTMLElement>('wasla-reviews article')?.innerText!==first,first);
  assert.equal(await list.count(),Math.min(10,total-10));
  console.log('PASS dashboard paginated customers total '+total);
  assert.deepEqual(errors, []);
  console.log('Browser workflows passed');
} catch (e) {
  for (const context of browser?.contexts() ?? [])
    for (const page of context.pages()) {
      console.error(
        'state',
        new URL(page.url()).pathname,
        await page.locator('input').evaluateAll((inputs) => inputs.map((i) => i.getAttribute('name'))),
        await page.locator('[role=alert]').count(),
      );
    }
  console.error('Browser check failed:', stage, e instanceof Error ? [e.name,...(e.stack??'').split('\n').filter(s=>/browser.ts:\d+|waiting for locator/.test(s)).slice(0,5)] : 'unknown');
  process.exitCode = 1;
} finally {
  await browser?.close();
  await io.close();
  await db.close();
}
