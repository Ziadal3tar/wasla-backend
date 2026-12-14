import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium } from 'playwright-core';
import express from 'express';
import { sandbox } from './sandbox.js';
import { sessions } from './browser-sessions.js';

const port = 43225,
  origin = (process.env.ORIGIN = 'http://127.0.0.1:' + port);
if (process.argv.includes('--host')) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/wasla_test_[a-f0-9]+$/);
  const { createApp } = await import('../src/app.js');
  const { attachRealtime } = await import('../src/realtime.js');
  const api = createApp(),
    site = express(),
    root = resolve('../dist/e2e/browser');
  site.use((req, res, next) => (req.path.startsWith('/api/') ? api(req, res, next) : next()));
  site.use(express.static(root));
  site.get('/{*rest}', (_, res) => res.sendFile(resolve(root, 'index.html')));
  const server = site.listen(port, '127.0.0.1');
  attachRealtime(server);
  await once(server, 'listening');
  process.send!('ready');
  process.on('disconnect', () => process.exit());
} else {
  const db = await sandbox(); // separate DB from the preview and main Chrome suite
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  let child: ChildProcess | undefined;
  async function start(lead: number) {
    child = fork(process.argv[1], ['--host'], {
      env: { ...process.env, BOOKING_REMINDER_SECONDS: String(lead) },
      stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
    });
    await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => {
        throw Error('host stopped');
      }),
    ]);
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const closed = once(child, 'exit');
      child.kill();
      await closed;
    }
    child = undefined;
  }
  try {
    const now = Date.now(),
      instant = Math.ceil((now + 105000) / 60000) * 60000;
    const lead = Math.floor((instant - now) / 1000) - 23;
    await start(lead);
    const admin = await browser.newPage();
    assert.equal(
      (
        await admin.request.post(origin + '/api/auth/login', { data: db.admin, headers: { Origin: origin } })
      ).status(),
      200,
    );
    const { screens, owner, first, post } = await sessions(browser, admin, '0108723000', ['حجز', 'آخر']);
    const point = {
      villageId: '10000000-0000-4000-8000-000000000003',
      village: 'المعادي',
      landmark: 'المحطة',
    };
    const scheduledAt = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Africa/Cairo',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
    })
      .format(instant)
      .replace(' ', 'T');
    const { id } = await post(
      owner,
      'orders',
      {
        kind: 'ride',
        pickup: point,
        destination: point,
        payment: 'cash',
        pricePiasters: 8500,
        passengers: 2,
        luggage: '',
        other: null,
        scheduledAt,
      },
      { 'Idempotency-Key': crypto.randomUUID() },
    );
    const q = await post(first, 'driver/orders/' + id + '/offers', { pricePiasters: 8500, eta: 1 });
    await post(owner, 'orders/' + id + '/confirm', { offerId: q.id, pricePiasters: q.pricePiasters });
    const states = await Promise.all([owner, first].map((p) => p.context().storageState()));
    for (const p of [...screens, admin]) await p.context().close();
    await stop();
    await start(1);
    const due = instant - lead * 1000;
    assert(Date.now() < due);
    const check = async () =>
      (
        await db.pool.query(
          "SELECT audience,count(*)::int n,min(created_at) first FROM notifications WHERE event='reminder' AND order_id=$1 GROUP BY audience ORDER BY audience",
          [id],
        )
      ).rows;
    assert.equal((await check()).length, 0);
    console.log('Restarted before deadline', new Date(due), scheduledAt);
    await delay(due - Date.now() + 2400);
    const rows = await check();
    assert.equal(rows.length,2);
    assert.deepEqual(
      rows.map((r) => [r.audience, r.n]),
      [
        ['customer', 1],
        ['driver', 1],
      ],
    );
    assert(rows.every((r) => +r.first >= due));
    const { processDue } = await import('../src/deadlines.js');
    await Promise.all([processDue(), processDue()]);
    assert.deepEqual(await check(), rows);
    console.log('PASS persisted reminders with closed browsers #' + id, rows);
    for (const [index, storageState] of states.entries()) {
      const prefix = index ? '/drive' : '';
      const p = await browser.newPage({ storageState, timezoneId: 'America/Los_Angeles' });
      p.setDefaultTimeout(8000);
      await p.goto(origin + prefix + '/notifications');
      const item = p.locator('[data-event=reminder]').filter({ hasText: '#' + id });
      await item.getByText(/بتوقيت مصر/).waitFor();
      const cairo = new Intl.DateTimeFormat('ar-EG', {
        timeZone: 'Africa/Cairo',
        dateStyle: 'medium',
        timeStyle: 'short',
      }).format(instant);
      assert((await item.innerText()).includes(cairo));
      await item.getByText('تفاصيل الطلب').click();
      await p.waitForURL(origin + prefix + '/orders/' + id);
      await p.locator('wasla-execution').waitFor();
    }
    console.log('PASS both Cairo reminder links #' + id);
  } finally {
    await browser.close();
    await stop();
    await db.close();
  }
}
