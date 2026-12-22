import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';

const origin = process.env.TOUR_ORIGIN || 'http://127.0.0.1:4207';
assert(/^http:\/\/127\.0\.0\.1:\d+$/.test(origin), 'Local synthetic tour only');
const browser = await chromium.launch({ channel: 'chrome' });
const issues: string[] = [];
const page = async (width: number) => {
  const p = await browser.newPage({ viewport: { width, height: 860 } });
  p.setDefaultTimeout(12000);
  p.on('pageerror', (e) => issues.push(e.name));
  p.on('response', (r) => {
    if (r.status() >= 400 && !(r.status() === 404 && r.url().endsWith('/api/shared/read')))
      issues.push(r.status() + ' ' + new URL(r.url()).pathname);
  });
  return p;
};
const go = async (p: Page, path: string) => {
  await p.goto(origin + path);
  await p.locator('main').waitFor();
  await p.waitForURL(origin + path);
  assert.equal(new URL(p.url()).pathname, path.split('?')[0]);
  assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1), path);
};
const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
const field = (p: Page, name: string) => p.locator('[name="' + name + '"]');
const write = async (p: Page, name: string, path: string) => {
  const pending = p.waitForResponse(
    (r) => r.request().method() === 'POST' && new URL(r.url()).pathname === '/api/' + path,
  );
  const [r] = await Promise.all([pending, button(p, name).click()]);
  assert.equal(r.status(), 200, path + ' HTTP ' + r.status());
  return r.json();
};
const c = await page(375),
  d = await page(360),
  a = await page(1330);
try {
  const start = Date.now();
  await go(c, '/help');
  await c
    .getByText(/السياسات/)
    .first()
    .waitFor();
  for (const [p, role, path] of [
    [c, 'customer', '/orders'],
    [d, 'driver', '/drive'],
    [a, 'admin', '/admin'],
  ] as const) {
    if (p !== c)
      await p
        .context()
        .addCookies((await c.context().cookies()).filter((k) => /wasla[-_]space/.test(k.name)));
    await go(p, '/login');
    if (p === c) {
      for (const width of [320, 360, 390, 375]) {
        await p.setViewportSize({ width, height: 860 });
        assert(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), 'login ' + width);
      }
    }
    await p.locator('[data-role=' + role + ']').click();
    await p.waitForURL(origin + path);
  }
  if (process.argv.includes('--scheduled')) {
    for (const [index, kind] of ['ride', 'parcel', 'shopping'].entries()) {
      await go(c, '/request/' + kind);
      const fill = (key: string, value: string) => field(c, key).fill(value);
      await fill('pickup-village', 'ميدان التجربة');
      await fill('destination-village', 'بجوار الجامعة');
      await fill('proposedPrice', '60');
      if (kind === 'ride') await fill('passengers', '2');
      if (kind === 'parcel') await fill('parcelDescription', 'كتب');
      if (kind === 'shopping') {
        await fill('product-0', 'خبز');
        await fill('quantity-0', '2');
        await fill('budget', '80');
      }
      await field(c, 'timing').selectOption('scheduled');
      await fill('scheduledAt', '2090-06-1' + index + 'T13:00');
      await field(c, 'payment').selectOption('wallet');
      await button(c, 'راجع الطلب').click();
      const { id } = await write(c, 'أرسل الطلب', 'orders');
      await go(d, '/drive/orders/' + id);
      await d
        .getByText(/ميدان التجربة.*بجوار الجامعة/)
        .first()
        .waitFor();
      await write(d, 'إرسال العرض', 'driver/orders/' + id + '/offers');
      await go(c, '/orders/' + id);
      await c.locator('.offer-option').click();
      await write(c, 'تأكيد اختيار السائق', 'orders/' + id + '/confirm');
      await go(d, '/drive/bookings');
      await d
        .getByText('#' + id, { exact: true })
        .first()
        .waitFor();
      await go(a, '/admin/orders/' + id);
      await a.reload();
      await a
        .getByText(/بجوار الجامعة/)
        .first()
        .waitFor();
      assert.equal((await (await a.request.get(origin + '/api/orders/' + id)).json()).status, 'assigned');
      console.log('scheduled custom', kind, id, 'PASS');
    }
    assert.deepEqual(issues, []);
  } else if (process.argv.includes('--controls')) {
    await go(d, '/drive');
    await write(d, 'أوقف استقبال طلبات جديدة', 'driver/availability');
    await write(d, 'فعّل متاح الآن', 'driver/availability');
    await go(d, '/drive/orders/6');
    await write(d, 'رفض الطلب وإخفاؤه عندي', 'driver/orders/6/decline');
    await d.reload();
    await d.getByText('الطلب غير متاح حاليًا.').first().waitFor();
    assert.equal((await (await c.request.get(origin + '/api/orders/6')).json()).status, 'awaiting_offers');
    await go(c, '/request/ride');
    await field(c, 'pickup-village').fill('المعادي');
    await field(c, 'destination-village').fill('المعادي');
    await field(c, 'pickup-landmark').fill('الميدان');
    await field(c, 'destination-landmark').fill('المدرسة');
    await field(c, 'proposedPrice').fill('50');
    await field(c, 'passengers').fill('2');
    await field(c, 'favorite').selectOption({ index: 1 });
    await button(c, 'راجع الطلب').click();
    const { id } = await write(c, 'أرسل الطلب', 'orders');
    await go(d, '/drive/orders/' + id);
    await write(d, 'رفض الطلب المباشر', 'driver/orders/' + id + '/decline');
    await go(c, '/orders/' + id);
    await write(c, 'اعرض الطلب على باقي السائقين', 'orders/' + id + '/publish');
    await button(c, 'إلغاء الطلب').click();
    await write(c, 'أكّد الإلغاء', 'orders/' + id + '/cancel-pending');
    console.log('availability, direct, decline, publish and cancel PASS');
    await go(a, '/admin/finance');
    await a.getByText('تغيير وسيلة التحصيل').click();
    await field(a, 'channel').selectOption('bank');
    await write(a, 'حفظ وسيلة التحصيل', 'admin/collection');
    await field(a, 'driverSearch').fill('عمر');
    await button(a, 'بحث').click();
    await a.getByText('عمر نبيل').first().waitFor();
    await go(a, '/admin/appeals');
    await a
      .getByText(/سياسة العقوبات التجريبية/)
      .first()
      .click();
    await field(a, 'appealHours').fill('72');
    await field(a, 'policyReason').fill('مراجعة دورية');
    await write(a, 'حفظ السياسة للقرارات الجديدة', 'admin/discipline');
    console.log('collection, finance filter and policy PASS');
    await go(a, '/admin/areas');
    for (const title of ['أوقف المنطقة', 'فعّل المنطقة']) {
      await field(a, 'reason').fill('تجربة الإدارة');
      const result = a.waitForResponse(
        (r) => r.request().method() === 'POST' && r.url().endsWith('/admin/coverage'),
      );
      await button(a, title).first().click();
      assert.equal((await result).status(), 200);
    }
    await go(c, '/drive/join');
    await field(c, 'village').fill('المعادي');
    for (const group of await c.locator('fieldset.driver-choices').all())
      await group.locator('input').first().check();
    await write(c, 'أرسل طلب الانضمام', 'driver/apply');
    await go(d, '/drive/join');
    await button(d, 'عدّل بيانات السائق').click();
    await d.locator('fieldset.driver-choices input').last().uncheck();
    await write(d, 'احفظ بيانات السائق', 'driver/apply');
    console.log('region, application, profile change PASS');
    const post = async (p: Page, path: string, data: unknown, status: number) =>
      assert.equal(
        (await p.request.post(origin + '/api/' + path, { headers: { Origin: origin }, data })).status(),
        status,
        path,
      );
    await post(d, 'driver/settlements', { proof: 'actual-file', reference: null }, 403);
    await post(c, 'admin/coverage', { kind: 'village', data: { name: 'نص@example.org', area: 'مصر' } }, 400);
    await post(a, 'admin/decision', { kind: 'driver', status: 'suspended' }, 403);
    await post(a, 'admin/violations', { permanent: true }, 403);
    await post(a, 'tickets', { images: ['test'] }, 403);
    console.log('tour safety limits PASS');
    assert.deepEqual(issues, []);
  } else {
    await a.locator('a[href*="/results/"]').first().waitFor();
    const destinations = await a
      .locator('a[href*="/results/"]')
      .evaluateAll((els) => Array.from(new Set(els.map((e) => e.getAttribute('href')!))));
    for (const path of destinations) {
      await a
        .locator('a[href="' + path + '"]')
        .first()
        .click();
      await a.waitForURL(origin + path);
      await a.locator('main h1').first().waitFor();
      await a.goBack();
      await a.waitForURL(origin + '/admin');
    }
    assert(destinations.length >= 15);
    console.log('Dashboard destinations', destinations.length);
    await go(a, '/admin/areas');
    const reason = () => field(a, 'reason').fill('اختبار معزول');
    const village = 'قرية الندى';
    await reason();
    await field(a, 'name').fill(village);
    await field(a, 'area').fill('منطقة النور');
    await write(a, 'احفظ القرية', 'admin/coverage');
    await a.reload();
    await a.getByRole('heading', { name: village, exact: true }).waitFor();
    await field(a, 'from').selectOption({ label: 'المعادي' });
    await field(a, 'to').selectOption({ label: village });
    await reason();
    await write(a, 'احفظ المسار', 'admin/coverage');
    await go(c, '/addresses');
    await field(c, 'label').fill('العمل');
    await button(c, 'اقتراحات القرى').click();
    await c.locator('wasla-place .options button').filter({ hasText: village }).click();
    await c.waitForFunction(
      (v) => document.querySelector<HTMLInputElement>('[name=village]')?.value === v,
      village,
    );
    assert.equal(await field(c, 'village').inputValue(), village);
    await field(c, 'village').fill('ميدان التجربة');
    await field(c, 'street').fill('باب داخلي');
    await field(c, 'landmark').fill('مدخل خاص');
    const addr = await write(c, 'احفظ العنوان', 'addresses');
    await c.reload();
    const row = c.locator('article').filter({ hasText: 'العمل' });
    await row.getByText(/ميدان التجربة/).waitFor();
    await row.getByText('عدّل').click();
    await c.waitForFunction(()=>document.querySelector<HTMLInputElement>('[name=label]')?.value==='العمل' &&
      document.querySelector<HTMLInputElement>('[name=village]')?.value==='ميدان التجربة');
    await field(c,'label').clear();
    await field(c, 'village').fill('ساحة الربيع');
    await field(c, 'label').fill('الشغل');
    assert.equal(await field(c,'label').inputValue(),'الشغل');
    await write(c, 'احفظ العنوان', 'addresses/' + addr.id);
    await c.reload();
    await c
      .getByText(/ساحة الربيع/)
      .first()
      .waitFor();
    await go(c, '/request/ride');
    await field(c, 'pickup-saved').selectOption({ label: 'الشغل' });
    await c.waitForFunction(
      () => document.querySelector<HTMLInputElement>('[name=pickup-village]')?.value === 'ساحة الربيع',
    );
    assert.equal(await field(c, 'pickup-village').inputValue(), 'ساحة الربيع');
    assert.equal(await field(c, 'pickup-street').inputValue(), 'باب داخلي');
    await go(c, '/addresses');
    c.once('dialog', (dialog) => void dialog.accept());
    await c.locator('article').filter({ hasText: 'الشغل' }).getByText('احذف').click();
    await c.getByRole('heading', { name: 'الشغل' }).waitFor({ state: 'detached' });
    const outsider = await browser.newContext();
    assert(
      !(await (await outsider.request.get(origin + '/api/coverage')).json()).villages.some(
        (v: { name: string }) => v.name === village,
      ),
    );
    await go(a, '/admin/settings');
    await field(a, 'debtLimit').fill('15000');
    await reason();
    await write(a, 'احفظ إعدادات التشغيل', 'admin/coverage');
    await field(a, 'shareMinutes').fill('25');
    await write(a, 'احفظ إعدادات المشاركة والشارات', 'admin/trust');
    await go(a, '/admin/content');
    await field(a, 'faq').fill('رسالة مساعدة تجريبية');
    await a.locator('form button[type=submit]').click();
    await reason();
    await write(a, 'احفظ وانشر المحتوى', 'admin/help');
    await go(c, '/help');
    await c.getByText('رسالة مساعدة تجريبية').waitFor();
    console.log('Tour coverage, address CRUD, dashboard settings, trust, help and guest isolation PASS');
    for (const kind of ['ride', 'parcel', 'shopping']) {
      await go(c, '/request/' + kind);
      const fill = (n: string, v: string) => field(c, n).fill(v);
      await fill('pickup-village', 'ساحة الربيع');
      if (kind === 'ride') await field(c, 'dispatchZone').selectOption({ label: 'المعادي · القاهرة' });
      await fill('pickup-street', 'باب داخلي');
      await fill('destination-village', kind === 'ride' ? village : 'حدائق الاختبار');
      if (kind !== 'shopping') await fill('pickup-landmark', 'الميدان');
      await fill('destination-landmark', 'مدرسة');
      await fill('proposedPrice', '70');
      if (kind === 'ride') await fill('passengers', '2');
      if (kind === 'parcel') await fill('parcelDescription', 'مجموعة كتب');
      if (kind === 'shopping') {
        await fill('product-0', 'فاكهة');
        await fill('quantity-0', '2');
        await fill('budget', '200');
      }
      await button(c, 'راجع الطلب').click();
      const { id } = await write(c, 'أرسل الطلب', 'orders');
      await c.waitForURL('**/orders?created=*');
      await go(d, '/drive/available');
      await d
        .locator('article')
        .filter({ hasText: '#' + id })
        .getByText('تفاصيل الطلب')
        .click();
      await d
        .getByText(/ساحة الربيع/)
        .first()
        .waitFor();
      assert(!(await d.locator('main').innerText()).includes('باب داخلي'));
      await field(d, 'offerMode').selectOption('alternative');
      await field(d, 'offerPrice').fill('80');
      await field(d, 'eta').fill('6');
      if (kind === 'ride') {
        await d.waitForResponse((r) => r.url().endsWith('/api/driver/market'), { timeout: 18000 });
        await d.waitForTimeout(250);
        assert.equal(await field(d, 'eta').inputValue(), '6');
        assert.equal(await field(d, 'offerPrice').inputValue(), '80');
      }
      await write(d, 'إرسال العرض', 'driver/orders/' + id + '/offers');
      await go(c, '/orders/' + id);
      await c.locator('.offer-option').click();
      if (kind === 'ride') {
        await c.waitForResponse((r) => r.url().endsWith('/offers'), { timeout: 18000 });
        await c.waitForTimeout(250);
        assert(await field(c, 'offer').isChecked());
      }
      await write(c, 'تأكيد اختيار السائق', 'orders/' + id + '/confirm');
      await c.getByText('تم تأكيد اختيارك').waitFor();
      if (kind === 'ride') {
        await button(c, 'مشاركة الطلب مع شخص موثوق').click();
        const shared = await write(c, 'أنشئ رابط المشاركة', 'orders/' + id + '/share');
        const viewer = await outsider.newPage();
        await viewer.goto(origin + '/shared#' + shared.token);
        await viewer.locator('wasla-shared-card').waitFor({ timeout: 9000 });
        await write(c, 'إلغاء المشاركة', 'orders/' + id + '/share');
        await viewer.reload();
        await viewer.getByText(/الرابط غير صالح/).waitFor({ timeout: 9000 });
        await viewer.close();
      }
      await go(d, '/drive/orders/' + id);
      const act = (name: string) => write(d, name, 'orders/' + id + '/actions');
      await act('أقرّ بوصولي');
      if (kind === 'ride') await act('ابدأ المشوار');
      if (kind === 'parcel') await act('استلمت الطرد من المرسل');
      if (kind === 'shopping') {
        await d.getByText('اقتراح تعديل المشتريات', { exact: true }).click();
        await field(d, 'line0').fill('بديل تجريبي');
        await field(d, 'limit').fill('210');
        await act('إرسال الاقتراح');
        await c.reload();
        await write(c, 'أوافق على البنود والمبلغ', 'orders/' + id + '/actions');
        await d.reload();
        await field(d, 'actualCost').fill('158');
        await act('سجّل شراء القائمة المعتمدة');
      }
      await act(kind === 'ride' ? 'أعلن إتمام المشوار' : 'أعلن إتمام التسليم');
      if (kind === 'ride') {
        await write(d, 'ارجع للقرية الأساسية', 'driver/return-home');
        await d.reload();
        await d
          .getByText(/قرية الاستقبال.*المعادي/)
          .first()
          .waitFor();
      }
      for (const [p, path] of [
        [c, '/orders/'],
        [a, '/admin/orders/'],
      ] as const) {
        await go(p, path + id);
        await p.locator('wasla-execution').waitFor();
        const actual = await (await p.request.get(origin + '/api/orders/' + id)).json();
        assert.equal(actual.status, 'completed');
        assert.equal(actual.request.pickup.village, 'ساحة الربيع');
        assert.equal(actual.request.pickup.street, 'باب داخلي');
      }
      console.log(kind, id, 'completed');
      // Split the synthetic burst across real IP rate windows without changing the server limit.
      if (kind === 'ride') await a.waitForTimeout(Math.max(0, 63000 - (Date.now() - start)));
    }
    await go(a, '/admin/settlements/2');
    await field(a, 'confirmed').check();
    await field(a, 'decisionReason').fill('اعتماد تجريبي');
    await write(a, 'اعتمد التسوية', 'admin/settlements/2/decision');
    await go(d, '/drive/finance');
    const balance = (await (await d.request.get(origin + '/api/driver/finance')).json()).balance;
    assert.equal(balance.paid, 1000);
    assert.equal(balance.commissions, 8000);
    assert.equal(balance.debt, 7000);
    console.log('Finance PASS', balance.commissions, balance.paid, balance.debt);
    await field(d, 'settlementType').selectOption('partial');
    await field(d, 'settlementAmount').fill('20');
    const settlement = await write(d, 'إرسال طلب التسوية', 'driver/settlements');
    await go(a, '/admin/settlements/' + settlement.id);
    await field(a, 'decisionReason').fill('تجربة الرفض');
    await write(a, 'ارفض التسوية', 'admin/settlements/' + settlement.id + '/decision');
    assert.equal((await (await d.request.get(origin + '/api/driver/finance')).json()).balance.debt, 7000);
    await go(a, '/admin/appeals/1');
    await field(a, 'review').selectOption('lift');
    await field(a, 'reviewReason').fill('قبول تجريبي');
    await write(a, 'اعتماد نتيجة الاعتراض', 'admin/violations/1/review');
    await go(a, '/admin/tickets/1');
    await field(a, 'purpose').selectOption('verify_delivery');
    await button(a, 'فتح تفاصيل البلاغ').click();
    await a.getByText('مراجعة تجريبية لموعد الوصول').first().waitFor();
    await button(a, 'عرض محادثة الطلب').click();
    await a
      .getByText(/أنتظرك عند ميدان المحطة/)
      .first()
      .waitFor();
    await field(a, 'caseBody').fill('مراجعة تجربة');
    await write(a, 'تسجيل القرار', 'tickets/1/actions');
    await go(c, '/support');
    await field(c, 'ticketOrder').fill('8');
    await field(c, 'ticketDetails').fill('سؤال عن الخدمة');
    await write(c, 'تسجيل الشكوى', 'tickets');
    await go(a, '/admin/accounts');
    const application = a.locator('article').filter({ hasText: 'ياسمين فؤاد' });
    await application.locator('input').fill('تجربة مراجعة');
    await write(a, 'اعتماد السائق', 'admin/decision');
    await go(a, '/admin/audit');
    await a.getByText('قرار حساب', { exact: false }).first().waitFor();
    console.log('Discipline, complaint review, driver approval and audit PASS');
    assert.deepEqual(issues, []);
  }
} catch (err) {
  for (const p of [c, d, a])
    console.log(
      new URL(p.url()).pathname,
      await p
        .locator('main [role=alert],main .feedback')
        .allTextContents()
        .then((t) => t.join(' ').slice(-100)),
    );
  console.log('HTTP issues', issues);
  throw err;
} finally {
  await browser.close();
}
