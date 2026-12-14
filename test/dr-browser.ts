import { Client } from 'pg';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { mkdir, writeFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { chromium, type Page } from 'playwright-core';
import express from 'express';
import request from 'supertest';
import { lab } from './dr-fixture.js';
import { sample, verify } from './identity-fixture.js';
import { provision } from '../src/document-keys.js';
import { backup, restore, verifyArchive } from '../src/backup.js';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43226');
const folder = '../review/recovery/';
let stage = 'start';
async function serve() {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/wasla_restore_[0-9a-f]{24}$/);
  const { createApp } = await import('../src/app.js');
  const { attachRealtime } = await import('../src/realtime.js');
  const app = createApp(),
    site = express(),
    assets = resolve('../dist/trust-prod/browser');
  site.use((req, res, next) => (req.path.startsWith('/api/') ? app(req, res, next) : next()));
  site.use(express.static(assets));
  site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
  const server = site.listen(43226, '127.0.0.1');
  attachRealtime(server);
  await once(server, 'listening');
  process.send!('ready');
  process.on('disconnect', () => process.exit());
}
async function drill() {
  const l = await lab();
  const { db, store } = l;
  const uuid = () => crypto.randomUUID();
  const agent = () => request.agent(db.app);
  const admin = agent(),
    owner = agent(),
    driver = agent();
  const customer = { phone: '01123000001', password: uuid() },
    worker = { phone: '01123000002', password: uuid() };
  const post = (a: typeof owner, path: string, body: object) =>
    a
      .post('/api/' + path)
      .set('Origin', origin)
      .set('Idempotency-Key', uuid())
      .send(body)
      .expect(200);
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  await mkdir(folder, { recursive: true });
  async function run(url: string, task: (a: Page, d: Page, c: Page) => Promise<void>) {
    const child = fork(process.argv[1], ['--host'], {
      env: { ...process.env, DATABASE_URL: url },
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    const pages: Page[] = [];
    try {
      await Promise.race([
        once(child, 'message'),
        once(child, 'exit').then(() => {
          throw Error('host');
        }),
      ]);
      for (const user of [db.admin, worker, customer]) {
        const p = await browser.newPage({ viewport: { width: user === worker ? 390 : 1200, height: 860 } });
        pages.push(p);
        p.setDefaultTimeout(10000);
        stage = 'fresh login ' + pages.length;
        await p.goto(origin + '/login');
        await p.locator('input[name=phone]').fill(user.phone);
        await p.locator('input[name=password]').fill(user.password);
        await p.locator('form button[type=submit]').first().click();
        await p.waitForURL(origin + (user === db.admin ? '/admin' : '/orders'));
      }
      await task(pages[0], pages[1], pages[2]);
    } finally {
      for (const p of pages) await p.close();
      if (child.exitCode === null) {
        const end = once(child, 'exit');
        child.kill();
        await end;
      }
    }
  }
  const inspect = async (p: Page) => {
    await p.goto(origin + '/verification');
    await p.getByRole('button', { name: 'عرض المستند' }).click();
    await p.waitForFunction(
      () => !!document.querySelector<HTMLImageElement>('wasla-identity img')?.naturalWidth,
    );
  };
  try {
    stage = 'synthetic accounts';
    await post(admin, 'auth/login', db.admin);
    await post(owner, 'auth/register', { ...customer, name: 'عميل الاختبار' });
    const { id } = (await post(driver, 'auth/register', { ...worker, name: 'سائق الاختبار' })).body;
    await post(driver, 'driver/apply', {
      name: 'سائق الاختبار',
      village: 'المعادي',
      vehicle: 'سيارة',
      services: ['ride'],
      payments: ['cash'],
    });
    await post(admin, 'admin/decision', {
      id,
      version: 1,
      kind: 'driver',
      status: 'approved',
      reason: 'اختبار',
    });
    await post(driver, 'driver/availability', { available: true });
    const data = await sample();
    const oldDoc = await verify(db.pool, owner, admin);
    const pickup = {
      villageId: '10000000-0000-4000-8000-000000000003',
      village: 'المعادي',
      landmark: 'نقطة اختبار',
    };
    async function ride(scheduledAt: string | null) {
      const { id } = (
        await post(owner, 'orders', {
          kind: 'ride',
          pickup,
          destination: pickup,
          passengers: 1,
          luggage: '',
          payment: 'cash',
          other: null,
          pricePiasters: 7500,
          scheduledAt,
        })
      ).body;
      const q = (await post(driver, 'driver/orders/' + id + '/offers', { pricePiasters: 7000, eta: 8 })).body;
      await post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters });
      return id as number;
    }
    stage = 'confirmed booking and completed order';
    const future = await ride('2032-01-10T12:00'),
      trip = await ride(null);
    await post(owner, 'orders/' + trip + '/messages', { attempt: uuid(), text: 'رسالة اختبار الاستعادة' });
    for (const [version, action] of ['arrive', 'start', 'complete'].entries())
      await post(driver, 'orders/' + trip + '/actions', { action, version });
    stage = 'payment';
    const settlement = (
      await post(driver, 'driver/settlements', {
        amount: 1200,
        reference: null,
        kind: 'partial',
        methodId: 1,
        proof: data,
        attempt: uuid(),
      })
    ).body.id;
    await post(admin, 'admin/settlements/' + settlement + '/decision', {
      approved: true,
      confirmed: true,
      verifiedReference: null,
      reason: 'اعتماد تجريبي',
    });
    stage = 'complaint and audit';
    const ticket = (
      await post(owner, 'tickets', {
        orderId: trip,
        attempt: uuid(),
        reason: 'service',
        details: 'مراجعة تجريبية',
        images: [data],
      })
    ).body.id;
    const chat =
      '/api/admin/tickets/' + ticket + '/orders/' + trip + '/messages?version=0&purpose=verify_incident';
    await admin.get(chat).expect(200);
    const token = (await post(owner, 'orders/' + future + '/share', { action: 'issue' })).body.token;
    const ticketFile = (await owner.get('/api/tickets/' + ticket).expect(200)).body.files[0];
    stage = 'archive A';
    await db.pool.query(`WITH device AS (
        INSERT INTO push_devices(session_digest,endpoint_hash,encrypted,kinds)
        SELECT s.digest, 'synthetic', decode('00','hex'),ARRAY[n.event] FROM sessions s
        JOIN notifications n ON n.recipient_id=s.account_id ORDER BY n.id LIMIT 1 RETURNING id)
      INSERT INTO push_jobs(device_id,notice_id) SELECT device.id,n.id FROM device CROSS JOIN notifications n ORDER BY n.id LIMIT 1`);
    const a = await backup(store, 'before.wbackup');
    assert.equal(a.manifest.finance.debt, '800');
    for (const kind of ['backup', 'identity'] as const) provision(store.keys, kind, 2);
    const attempt = (await db.pool.query('SELECT attempt FROM identity_documents WHERE id=$1', [oldDoc]))
      .rows[0].attempt;
    assert.equal(
      (await post(owner, 'identity', { kind: 'identity', attempt, previous: null, data })).body.id,
      oldDoc,
    );
    assert.equal((await verifyArchive(store, 'before.wbackup')).version, 1);
    stage = 'restore A under v2';
    const first = await restore(store, 'before.wbackup');
    assert.deepEqual(a.manifest, first.manifest);
    assert.deepEqual(first.invalidated, { sessions: 3, shares: 1 });
    const firstUrl = l.restored(first.target);
    assert.equal(a.manifest.tables.push_jobs.rows, 1);
    const restored = new Client({ connectionString: firstUrl });
    await restored.connect();
    try {
      for (const table of ['push_jobs', 'push_devices'])
        assert.equal((await restored.query('SELECT FROM ' + table)).rowCount, 0);
      assert.equal(
        (await restored.query('SELECT FROM notifications')).rowCount,
        a.manifest.tables.notifications.rows,
      );
      console.log('DR push PASS: queued 1 -> 0, devices 1 -> 0, inbox preserved');
    } finally {
      await restored.end();
    }
    await run(firstUrl, async (ad, d, c) => {
      stage = 'old evidence and owner boundary';
      await inspect(c);
      assert.equal(
        (
          await c.request.post(origin + '/api/shared/read', { headers: { Origin: origin }, data: { token } })
        ).status(),
        404,
      );
      assert.equal(
        (
          await d.request.post(origin + '/api/identity/inspect', {
            headers: { Origin: origin },
            data: { id: oldDoc },
          })
        ).status(),
        404,
      );
      stage = 'new v2 submission';
      await d.goto(origin + '/verification');
      await d
        .locator('wasla-identity input[type=file]')
        .setInputFiles({ name: 'synthetic.png', mimeType: 'image/png', buffer: Buffer.from(data, 'base64') });
      await d.getByRole('button', { name: 'إرسال المستند' }).click();
      await d.getByText('تم إرسال المستند. راجع حالته هنا.').waitFor();
      stage = 'new approval';
      await ad.goto(origin + '/admin/identity');
      await ad.getByRole('button', { name: 'عرض المستند' }).click();
      await ad.locator('wasla-identity input[type=date]').fill('2099-01-01');
      await ad.getByRole('button', { name: 'اعتماد بعد المطابقة' }).click();
      await ad.getByText('تم تسجيل القرار.').waitFor();
    });
    stage = 'archive B and restore B';
    const b = await backup({ ...store, url: firstUrl }, 'both.wbackup');
    assert.deepEqual(b.manifest.versions, [1, 2]);
    const second = await restore(store, 'both.wbackup');
    assert.deepEqual(b.manifest, second.manifest);
    assert.equal(second.version, 2);
    const secondUrl = l.restored(second.target);
    await run(secondUrl, async (ad, d, c) => {
      stage = 'two generations';
      await inspect(c);
      await inspect(d);
      await d
        .locator('wasla-identity article')
        .first()
        .screenshot({ path: folder + 'approved.png' });
      stage = 'customer order and chat';
      await c.goto(origin + '/orders/' + trip);
      const summary = await c.locator('wasla-request-summary').innerText();
      assert.ok(summary.includes('المعادي'));
      await c.getByText('رسالة اختبار الاستعادة', { exact: false }).first().waitFor();
      await c.locator('wasla-request-summary').screenshot({ path: folder + 'order.png' });
      stage = 'driver finance';
      await d.goto(origin + '/drive/finance');
      await d.locator('wasla-live-finance [data-piasters="800"]').first().waitFor();
      await d
        .locator('wasla-live-finance .driver-grid')
        .filter({ hasText: 'صافي المديونية' })
        .screenshot({ path: folder + 'debt.png' });
      await d
        .locator('wasla-live-finance .summary-grid')
        .filter({ hasText: 'إجمالي العمولات' })
        .screenshot({ path: folder + 'totals.png' });
      stage = 'booking';
      await d.goto(origin + '/drive/orders/' + future);
      assert.ok((await d.locator('main').innerText()).length > 0);
      await d.getByText('المعادي', { exact: false }).first().waitFor();
      stage = 'admin order, proof and scoped access';
      await ad.goto(origin + '/admin/orders/' + trip);
      assert.equal(await ad.locator('wasla-request-summary').innerText(), summary);
      assert.equal((await ad.request.get(origin + chat)).status(), 200);
      const proof = origin + '/api/tickets/' + ticket + '/evidence/' + ticketFile;
      assert.equal((await c.request.get(proof)).status(), 200);
      assert.equal((await d.request.get(proof)).status(), 404);
      assert.equal(
        (await ad.request.get(origin + '/api/settlements/' + settlement + '/proof')).status(),
        200,
      );
      assert.equal((await c.request.get(origin + '/api/settlements/' + settlement + '/proof')).status(), 404);
      await ad.goto(origin + '/admin/identity');
      await ad.locator('wasla-identity select').first().selectOption('verified');
      await ad.locator('wasla-identity article').nth(1).waitFor();
      for (const index of [0, 1]) {
        await ad
          .locator('wasla-identity article')
          .nth(index)
          .getByRole('button', { name: 'عرض المستند' })
          .click();
        await ad.waitForFunction(
          () => !!document.querySelector<HTMLImageElement>('wasla-identity img')?.naturalWidth,
        );
        await ad.getByRole('button', { name: 'إخفاء الصورة' }).click();
      }
    });
    function evidence(before: typeof a, after: typeof first) {
      return {
        bytes: after.bytes,
        backupMs: before.ms,
        restoreMs: after.ms,
        backupVersion: after.version,
        documentVersions: after.manifest.versions,
        invalidatedAfterComparison: after.invalidated,
        finance: after.manifest.finance,
        sequences: after.manifest.sequences,
        comparison: Object.entries(before.manifest.tables).map(([table, t]) => ({
          table,
          before: t.rows,
          after: after.manifest.tables[table].rows,
          sha256Equal: t.digest === after.manifest.tables[table].digest,
        })),
      };
    }
    await writeFile(
      folder + 'results.json',
      JSON.stringify(
        { trip, future, settlement, ticket, old: evidence(a, first), mixed: evidence(b, second) },
        null,
        2,
      ) + '\n',
    );
    console.log('PASS disaster recovery', trip, future, a.bytes, first.ms, b.bytes, second.ms);
  } finally {
    await browser.close();
    await l.close();
  }
}
try {
  if (process.argv.includes('--host')) await serve();
  else await drill();
} catch (e) {
  console.error(
    'FAIL recovery',
    stage,
    e instanceof Error ? [e.name, e.stack?.match(/dr-browser.ts:\d+/g)] : [],
  );
  process.exitCode = 1;
}
