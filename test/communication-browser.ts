import { sessions } from './browser-sessions.js';
import { writeFile } from 'node:fs/promises';
import type { Browser, Page } from 'playwright-core';
import type { Pool } from 'pg';
import assert from 'node:assert/strict';
import sharp from 'sharp';

export async function communicationJourney(browser: Browser, admin: Page, pool: Pool) {
  const {
    screens,
    owner,
    first: driver,
    second: rival,
    post,
    errors,
    origin,
  } = await sessions(browser, admin, '0106100000', ['مينا', 'نبيل']);
  const point = {
    villageId: '10000000-0000-4000-8000-000000000003',
    village: 'المعادي',
    landmark: 'نقطة اختبار',
  };
  const { id } = await post(
    owner,
    'orders',
    {
      pickup: point,
      destination: point,
      kind: 'shopping',
      products: [{ name: 'تفاح', quantity: 2 }],
      shop: '',
      alternatives: 'ask',
      funding: 'driver',
      budgetPiasters: 12000,
      pricePiasters: 5000,
      scheduledAt: null,
      payment: 'cash',
      other: null,
    },
    { 'Idempotency-Key': crypto.randomUUID() },
  );
  const bid = (p: Page) => post(p, 'driver/orders/' + id + '/offers', { eta: 5, pricePiasters: 5000 });
  const q = await bid(driver);
  await bid(rival);
  await post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: 5000 });
  const path = '/api/orders/' + id + '/messages';
  const chat = (p: Page) => p.locator('wasla-order-thread');
  const ready = (p: Page) => chat(p).getByText('متصل بالمحادثة', { exact: true }).waitFor();
  const button = (p: Page, name: string) => p.getByRole('button', { name, exact: true });
  const entries = (p: Page) => chat(p).locator('li[data-message] p');
  let leaks = 0,
    frames = 0,
    navigations = 0;
  const monitor = (p: Page) =>
    p.on('websocket', (ws) =>
      ws.on('framereceived', (e) => {
        if (String(e.payload).includes('chat:changed')) {
          if (p === owner) frames++;
          if (p === rival) leaks++;
        }
      }),
    );
  monitor(owner);
  monitor(rival);
  // Force a real transport break as offline emulation alone may leave established WebSockets alive.
  await owner.addInitScript(() => {
    const Original = window.WebSocket;
    window.WebSocket = class extends Original {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols);
        window.addEventListener('break-transport', () => this.close(), { once: true });
      }
    };
  });
  await rival.goto(origin + '/drive/offers');
  await rival
    .getByText(/اختار العميل سائق تاني/)
    .first()
    .waitFor();
  await owner.goto(origin + '/orders/' + id);
  await driver.goto(origin + '/drive/orders/' + id);
  await Promise.all([ready(owner), ready(driver)]);
  owner.on('framenavigated', (frame) => {
    if (frame === owner.mainFrame()) navigations++;
  });
  const send = async (p: Page, text: string) => {
    await chat(p).locator('[name=message]').fill(text);
    await button(p, 'أرسل الرسالة').click();
    await chat(p).getByText(text, { exact: true }).waitFor();
    await button(p, 'أرسل الرسالة').waitFor();
  };
  const words = ['في الطريق للمحل', 'وصلت عند المحل', 'متاح التفاح الأحمر'];
  await owner.context().setOffline(true);
  await owner.evaluate(() => window.dispatchEvent(new Event('break-transport')));
  await chat(owner)
    .getByText(/التحديث اللحظي متوقف/)
    .waitFor();
  await send(driver, words[0]);
  await send(driver, words[1]);
  await button(driver, 'أقرّ بوصولي').click();
  await driver.getByRole('heading', { name: 'السائق أعلن الوصول', exact: true }).waitFor();
  assert.equal(await entries(owner).count(), 0);
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let snapshot = false;
  await owner.route(
    '**' + path + '*',
    async (route) => {
      const r = await route.fetch();
      snapshot = (await r.json()).rows.length === 2;
      await gate;
      await route.fulfill({ response: r });
    },
    { times: 1 },
  );
  await owner.context().setOffline(false);
  const waitUntil = async (test: () => boolean) => {
    for (let i = 0; i < 100 && !test(); i++) await new Promise((r) => setTimeout(r, 50));
    assert.ok(test());
  };
  try {
    await ready(owner);
    await waitUntil(() => snapshot);
    const current = frames;
    await send(driver, words[2]);
    await waitUntil(() => frames > current);
  } finally {
    release();
  }
  await chat(owner).getByText(words[2]).waitFor();
  assert.deepEqual(await entries(owner).allTextContents(), words);
  assert.equal(navigations, 0);
  assert.equal((await rival.request.get(origin + path)).status(), 404);
  console.log(
    'PASS: chat #' +
      id +
      ', two offline messages, arrival, third live frame while the two-row snapshot was held, ordered exactly once',
  );
  await owner.route(
    '**' + path,
    async (route) => {
      if (route.request().method() !== 'POST') return route.continue();
      const r = await route.fetch();
      assert.equal(r.status(), 200);
      await route.abort();
    },
    { times: 1 },
  );
  const reply = 'موافق';
  await chat(owner).locator('[name=message]').fill(reply);
  await button(owner, 'أرسل الرسالة').click();
  await button(owner, 'إعادة إرسال نفس الرسالة').click();
  await chat(driver).getByText(reply, { exact: true }).waitFor();
  await chat(owner).getByRole('alert').waitFor({ state: 'hidden' });
  assert.equal(await entries(driver).count(), 4);
  const file = chat(driver).locator('input[type=file]');
  await chat(driver).locator('[name=attachment]').selectOption('invoice');
  await file.setInputFiles({
    name: 'invalid.png',
    mimeType: 'image/png',
    buffer: Buffer.from('not an image'),
  });
  await button(driver, 'أرسل الرسالة').click();
  await chat(driver)
    .getByText(/تعذّر الإرسال/)
    .waitFor();
  const bytes = await sharp({ create: { width: 120, height: 40, channels: 3, background: '#edc85a' } })
    .png()
    .toBuffer();
  await file.setInputFiles({ name: 'fixture.png', mimeType: 'image/png', buffer: bytes });
  await button(driver, 'أرسل الرسالة').click();
  const photo = chat(owner).getByAltText('صورة فاتورة');
  await photo.waitFor();
  await owner.waitForFunction(
    () => document.querySelector<HTMLImageElement>('wasla-order-thread img')?.naturalWidth === 120,
  );
  const url = origin + (await photo.getAttribute('src'));
  assert.equal((await rival.request.get(url)).status(), 404);
  assert.equal((await admin.request.get(url)).status(), 403);
  assert.equal(leaks, 0);
  assert.equal(navigations, 0);
  for (const [page, label] of [
    [driver, 'driver'],
    [owner, 'customer'],
  ] as const) {
    assert.deepEqual(await entries(page).allTextContents(), [...words, reply]);
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1));
    await chat(page).screenshot({ path: '../dist/evidence/chat-' + label + '.png' });
  }
  const product = await sharp({ create: { width: 96, height: 48, channels: 3, background: '#358766' } })
    .jpeg()
    .toBuffer();
  await chat(owner)
    .locator('input[type=file]')
    .setInputFiles({ name: 'fruit.jpg', mimeType: 'image/jpeg', buffer: product });
  await button(owner, 'أرسل الرسالة').click();
  await chat(driver).getByAltText('صورة منتج').waitFor();
  await driver.waitForFunction(
    () =>
      document.querySelector<HTMLImageElement>('wasla-order-thread img[alt="صورة منتج"]')?.naturalWidth ===
      96,
  );
  await chat(driver).screenshot({ path: '../dist/evidence/chat-images.png' });
  await owner.goto(origin + '/notifications');
  await owner.reload();
  const arrival = owner.locator('wasla-inbox [data-event=arrive]');
  await arrival.waitFor();
  assert.equal(await arrival.count(), 1);
  assert.equal(await owner.locator('wasla-inbox [data-event=message]').count(), 4);
  const center = await owner.locator('wasla-inbox').innerText();
  assert.ok(!center.includes(words[0]) && !center.includes(point.landmark));
  await arrival.getByText('علّم كمقروء').click();
  await arrival.getByText(/· مقروء/).waitFor();
  await owner.reload();
  await arrival.getByText(/· مقروء/).waitFor();
  await owner.locator('wasla-inbox').screenshot({ path: '../dist/evidence/chat-inbox.png' });
  await arrival.getByText('تفاصيل الطلب').click();
  await owner.waitForURL(origin + '/orders/' + id);
  await ready(owner);
  const saved = (
    await pool.query(
      `SELECT count(*)::int AS messages,count(jpeg)::int AS images,count(DISTINCT attempt)::int AS attempts,
 (SELECT count(*)::int FROM notifications WHERE order_id=$1 AND event='arrive' AND read_at IS NOT NULL) AS arrivals,
 (SELECT count(*)::int FROM notifications WHERE order_id=$1 AND event='message') AS notices
 FROM order_messages WHERE order_id=$1`,
      [id],
    )
  ).rows[0];
  assert.deepEqual(saved, { messages: 6, images: 2, attempts: 6, arrivals: 1, notices: 6 });
  const order = (
    await pool.query('SELECT body FROM order_messages WHERE order_id=$1 ORDER BY id', [id])
  ).rows.map((r) => r.body);
  assert.deepEqual(order, [...words, reply, '', '']);
  const prior = frames;
  await post(owner, 'logout', {});
  await send(driver, 'رسالة بعد إبطال الجلسة');
  await owner.waitForURL('**/login');
  assert.equal(frames, prior);
  assert.equal((await owner.request.get(url)).status(), 401);
  assert.equal(leaks, 0);
  const final = (
    await pool.query(
      "SELECT count(*)::int AS messages,(SELECT count(*)::int FROM notifications WHERE order_id=$1 AND event='arrive') AS arrivals FROM order_messages WHERE order_id=$1",
      [id],
    )
  ).rows[0];
  assert.deepEqual(final, { messages: 7, arrivals: 1 });
  await writeFile(
    '../dist/evidence/chat.json',
    JSON.stringify(
      {
        orderId: id,
        offlineSequence: order.slice(0, 3),
        beforeRevocation: saved,
        afterRevocation: final,
        rivalFrames: leaks,
        revokedFrames: frames - prior,
      },
      null,
      2,
    ),
  );
  console.log(
    'PASS: chat #' +
      id +
      ' lost response replay, rejected upload, one private invoice and one product image, one persisted read arrival, revoked session and rival got no frames',
  );
  assert.deepEqual(errors, []);
  for (const p of screens) await p.context().close();
}
