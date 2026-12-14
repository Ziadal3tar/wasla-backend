import assert from 'node:assert/strict';
import type { Page } from 'playwright-core';
import type { Pool } from 'pg';

export async function orderJourney(customer: Page, admin: Page, pool: Pool) {
  const origin = process.env.ORIGIN!;
  const field = (name: string) => customer.locator('[name="' + name + '"]');
  const button = (name: string) => customer.getByRole('button', { name, exact: true });
  const ids: number[] = [];
  const count = async () => Number((await pool.query('SELECT count(*) FROM orders')).rows[0].count);
  const keys: string[] = [];
  customer.on('request', (r) => {
    if (r.url() === origin + '/api/orders' && r.method() === 'POST')
      keys.push(r.headers()['idempotency-key']);
  });
  async function review(kind: string) {
    await customer.goto(origin + '/request/' + kind);
    if (await button('عدّل البيانات').count()) await button('عدّل البيانات').click();
    for (const [key, value] of Object.entries({
      'pickup-village': 'كفر النور',
      'destination-village': 'العزبة الجديدة',
      'destination-landmark': 'باب المدرسة',
      proposedPrice: '85.25',
    }))
      await field(key).fill(value);
    if (kind !== 'shopping') await field('pickup-landmark').fill('المكتبة');
    if (kind === 'ride') await field('passengers').fill('3');
    if (kind === 'parcel') {
      await field('parcelDescription').fill('مجموعة كتب');
      await field('recipientName').fill('عميل تجريبي');
      await field('recipientPhone').fill('01011111111');
      await field('payer').selectOption('recipient');
      await field('timing').selectOption('scheduled');
      await field('scheduledAt').fill('2032-07-12T11:30');
    }
    if (kind === 'shopping') {
      await field('product-0').fill('تفاح');
      await field('quantity-0').fill('3');
      await field('budget').fill('420.75');
      await field('alternatives').selectOption('skip');
    }
    await button('راجع الطلب').click();
    await button('أرسل الطلب').waitFor();
  }
  async function verify(kind: string) {
    await customer.waitForURL('**/orders?created=*');
    const id = Number(new URL(customer.url()).searchParams.get('created'));
    assert.ok(id && !ids.includes(id));
    ids.push(id);
    const link = customer.locator('.order-card .button[href="/orders/' + id + '"]');
    await link.click();
    await customer.waitForURL(origin + '/orders/' + id);
    await customer.reload();
    await customer
      .locator('.detail-heading bdi')
      .getByText('#' + id, { exact: true })
      .or(customer.locator('.detail-heading bdi').filter({ hasText: '#' + id }))
      .first()
      .waitFor();
    const summary = await customer.locator('wasla-request-summary').innerText();
    assert.ok(summary.includes('كفر النور') && summary.includes('العزبة الجديدة'));
    if (kind === 'parcel') {
      const cairo = new Intl.DateTimeFormat('ar-EG', {
        dateStyle: 'medium',
        timeStyle: 'short',
        timeZone: 'Africa/Cairo',
      }).format(new Date('2032-07-12T08:30:00Z'));
      assert.ok(summary.replace(/\s/g, '').includes(cairo.replace(/\s/g, '')));
    }
    await admin.goto(origin + '/admin/orders');
    const found = admin.waitForResponse((r) => r.url().endsWith('/api/admin/orders?number=' + id));
    await admin.locator('[name=adminSearch]').fill(String(id));
    assert.equal((await found).status(), 200);
    await admin.locator('a[href="/admin/orders/' + id + '"]').click();
    await admin.waitForURL(origin + '/admin/orders/' + id);
    await admin.reload();
    await admin
      .locator('h2 bdi')
      .filter({ hasText: '#' + id })
      .waitFor();
    assert.equal(await admin.locator('wasla-request-summary').innerText(), summary);
    if (kind === 'shopping') {
      await customer.locator('main').screenshot({ path: '../dist/evidence/customer.png' });
      await admin
        .locator('wasla-admin-record .admin-main')
        .screenshot({
          path: '../dist/evidence/admin.png',
          style:
            'wasla-admin-record .panel p bdi {font-size:0} wasla-admin-record .panel p bdi::after {content:"••••";font-size:16px}',
        });
    }
    console.log(
      'PASS: ' + kind + ' customer and admin details #' + id + ', same saved summary after refresh',
    );
  }
  console.log('Testing dropped response');
  await customer.goto(origin + '/request/ride');
  await button('عدّل البيانات').click();
  for (const [key, value] of Object.entries({
    'pickup-village': 'كفر النور',
    'destination-village': 'العزبة الجديدة',
    'pickup-landmark': 'المكتبة',
    'destination-landmark': 'باب المدرسة',
    proposedPrice: '85.25',
  }))
    await field(key).fill(value);
  await button('راجع الطلب').click();
  let committed = false;
  await customer.route(
    '**/api/orders',
    async (route) => {
      const response = await route.fetch();
      committed = response.ok();
      await route.abort('failed');
    },
    { times: 1 },
  );
  await button('أرسل الطلب').click();
  await button('إعادة محاولة الإرسال').waitFor();
  assert.ok(committed);
  assert.equal(await count(), 1);
  await customer.reload();
  await button('إعادة محاولة الإرسال').click();
  await verify('ride');
  assert.ok(keys[0] && keys[0] === keys[1]);
  assert.equal(await count(), 1);
  console.log('PASS: retry after committed response loss and reload, PostgreSQL count 1');
  for (const kind of ['parcel', 'shopping']) {
    await review(kind);
    await button('أرسل الطلب').click();
    await verify(kind);
  }
  assert.equal(await count(), 3);
  console.log('Testing route suspension during checkout');
  await review('ride');
  await admin.goto(origin + '/admin/areas');
  await admin.locator('[name=reason]').fill('اختبار مسار موقوف');
  await admin.getByRole('button', { name: 'أوقف المسار' }).first().click();
  await admin.getByText(/حالة المسار اتحدّثت/).waitFor();
  await button('أرسل الطلب').click();
  await customer.getByRole('alert').filter({ hasText: 'المسار غير متاح' }).waitFor();
  await customer.reload();
  await button('عدّل البيانات').click();
  assert.equal(await field('destination-landmark').inputValue(), 'باب المدرسة');
  assert.equal(await count(), 3);
  console.log('PASS: stopped direction rejected at checkout, editable draft survived reload');
  const village = admin
    .locator('.compact-record')
    .filter({ hasText: 'كفر النور' })
    .filter({ has: admin.getByRole('button', { name: 'عدّل القرية' }) });
  await village.getByRole('button').click();
  // Wait for Angular to bind the selected row before replacing its value.
  await admin.waitForFunction(() => document.querySelector<HTMLInputElement>('#village-name')?.value === 'كفر النور');
  await admin.locator('#village-name').fill('اسم جديد للتجربة');
  await admin.locator('[name=villageOn]').uncheck();
  await admin.locator('[name=reason]').fill('اختبار العناوين القديمة');
  const savedVillage = admin.waitForResponse(r => r.url() === origin + '/api/admin/coverage' && r.request().method()==='POST');
  await admin.getByRole('button', { name: 'احفظ القرية' }).click();
  assert.equal((await savedVillage).status(),200);
  assert.equal((await pool.query("SELECT FROM villages WHERE name='اسم جديد للتجربة' AND NOT enabled")).rowCount,1);
  await admin.getByText('إعداد القرية اتحفظ.').waitFor();
  const reading=admin.waitForResponse(r => r.url()===origin+'/api/coverage' && r.request().method()==='GET');
  await admin.reload();
  assert.equal((await reading).status(),200);
  await admin.getByRole('heading', { name: 'اسم جديد للتجربة', exact: true }).waitFor();
  await customer.goto(origin + '/orders/' + ids[2]);
  assert.ok((await customer.locator('wasla-request-summary').innerText()).includes('كفر النور'));
  await admin.goto(origin + '/admin/settings');
  await admin.locator('[name=commission-ride]').fill('2175');
  // The execution journey completes three services before testing late cancellation.
  await admin.locator('[name=debtLimit]').fill('10000');
  await admin.locator('[name=purchaseVerificationLimit]').fill('350');
  await admin.locator('[name=reason]').fill('اختبار سياسة الطلبات');
  await admin.getByRole('button', { name: 'احفظ إعدادات التشغيل' }).click();
  await admin.getByText(/إعدادات التشغيل اتحفظت/).waitFor();
  await admin.reload();
  assert.equal(await admin.locator('[name=purchaseVerificationLimit]').inputValue(), '350');
  assert.equal(await admin.locator('[name=commission-ride]').inputValue(), '2175');
  console.log('PASS: historical village snapshot after rename and stop, settings persisted after reload');
  await admin.goto(origin + '/admin/accounts');
  await customer.goto(origin + '/account');
  await field('name').waitFor();
}
