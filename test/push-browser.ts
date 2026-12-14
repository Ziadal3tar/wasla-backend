import { fork, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { chromium, type Page } from 'playwright-core';
import express from 'express';
import { sandbox } from './sandbox.js';
import { sessions } from './browser-sessions.js';
import { synthetic, keys } from './push-fixture.js';
const port = 43227,
  origin = (process.env.ORIGIN = 'http://127.0.0.1:' + port);
if (process.argv.includes('--host')) {
  assert.equal(process.env.NODE_ENV, 'test');
  assert.match(new URL(process.env.DATABASE_URL!).pathname, /^\/wasla_test_[a-f0-9]+$/);
  const { createApp } = await import('../src/app.js');
  const { attachRealtime } = await import('../src/realtime.js');
  const { startPush } = await import('../src/push.js');
  const api = createApp(),
    site = express(),
    assets = resolve('../dist/trust-prod/browser');
  // Simulate a short outage during the first display check.
  if (!process.argv.includes('--real')) {
    let first = true;
    site.post('/api/push/delivery', (_req, res, next) => {
      if (!first) return next();
      first = false;
      process.send!({ outage: true });
      res.sendStatus(503);
    });
  }
  site.use((req, res, next) => (req.path.startsWith('/api/') ? api(req, res, next) : next()));
  site.use(express.static(assets));
  site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
  const server = site.listen(port, '127.0.0.1');
  attachRealtime(server);
  if (!process.argv.includes('--real'))
    startPush(server, async (_sub, body) => process.send!({ payload: body }));
  await once(server, 'listening');
  process.send!('ready');
  process.on('disconnect', () => process.exit());
} else {
  const cleanup = keys(),
    db = await sandbox();
  const browser = await chromium.launch({ channel: 'chrome', headless: true });
  let child: ChildProcess | undefined,
    stage = 'boot';
  let outages = 0;
  const deliveries: string[] = [];
  async function start(real = false) {
    child = fork(process.argv[1], real ? ['--host', '--real'] : ['--host'], {
      stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
    });
    child.on('message', (m: any) => {
      if (m.payload) deliveries.push(m.payload);
      if (m.outage) outages++;
    });
    await Promise.race([
      once(child, 'message'),
      once(child, 'exit').then(() => {
        throw Error('child exited');
      }),
    ]);
  }
  async function stop() {
    if (child && child.exitCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  }
  const until = async (test: () => Promise<boolean>) => {
    for (let i = 0; i < 100; i++) {
      if (await test()) return;
      await delay(120);
    }
    throw Error('wait failed at ' + stage);
  };
  const count = async (table: string, where = 'true') =>
    (await db.pool.query('SELECT FROM ' + table + ' WHERE ' + where)).rowCount;
  const panel = async (p: Page) => {
    await p.goto(origin + '/notifications');
    await p.locator('wasla-device-push summary').first().click();
    await p.getByText('تفعيل إشعارات الجهاز', { exact: true }).waitFor();
  };
  try {
    await start();
    const admin = await browser.newPage();
    assert.equal(
      (
        await admin.request.post(origin + '/api/auth/login', { data: db.admin, headers: { Origin: origin } })
      ).status(),
      200,
    );
    const { owner, first, post, errors } = await sessions(browser, admin, '0108659000', ['تجربة', 'آخر']);
    const point = {
      villageId: '10000000-0000-4000-8000-000000000003',
      village: 'المعادي',
      landmark: 'المحطة',
    };
    const ride = () =>
      post(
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
          scheduledAt: null,
        },
        { 'Idempotency-Key': crypto.randomUUID() },
      );
    const bid = (id: number) =>
      post(first, 'driver/orders/' + id + '/offers', { pricePiasters: 8500, eta: 2 });
    const ctx = owner.context();
    await ctx.grantPermissions(['notifications'], { origin });
    const probe = await ctx.newPage();
    const cdp = await ctx.newCDPSession(probe);
    let registrationId = '';
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      for (const r of registrations) if (r.scopeURL === origin + '/') registrationId = r.registrationId;
    });
    await cdp.send('ServiceWorker.enable');
    await probe.goto(origin + '/manifest.webmanifest');
    await ctx.addInitScript(`(()=>{const data=${JSON.stringify(synthetic())};
      const mock={...data,options:{},toJSON:()=>data,unsubscribe:async()=>{localStorage.removeItem('fake');return true}};
      Object.defineProperties(PushManager.prototype,{
        subscribe:{value:async()=>{localStorage.setItem('fake','yes');return mock}},
        getSubscription:{value:async()=>localStorage.getItem("fake")?mock:null}
      });
    })()`);
    stage = 'mobile settings';
    await panel(owner);
    await owner.getByText('تفعيل إشعارات الجهاز', { exact: true }).click();
    await owner.getByText('إيقاف على الجهاز', { exact: true }).waitFor();
    await owner.locator('wasla-device-push details details summary').click();
    assert.equal(await owner.locator('wasla-device-push input').count(), 22);
    await owner.getByLabel('تم إلغاء الطلب').uncheck();
    await owner.getByText('حفظ الاختيارات', { exact: true }).click();
    await until(async () => (await count('push_devices', "NOT 'cancelled'=ANY(kinds)")) === 1);
    assert.ok(await owner.evaluate(() => document.body.scrollWidth <= window.innerWidth));
    const mobile = await ctx.newCDPSession(owner);
    const install = await mobile.send('Page.getInstallabilityErrors');
    console.log(
      'Installability errors',
      install.installabilityErrors.map((e) => e.errorId),
    );
    stage = 'visible socket suppression';
    await owner.bringToFront();
    const shown = await ride();
    await bid(shown.id);
    await owner.locator('[data-event=offer]').first().waitFor();
    await until(async () => (await count('push_jobs', "status='skipped'")) === 1);
    assert.equal(deliveries.length, 0);
    const hidden = await ride();
    stage = 'closed tab, database restart recovery';
    await owner.close();
    await bid(hidden.id);
    assert.equal(await count('push_jobs', "status='ready'"), 1);
    await stop();
    await start();
    await until(async () => deliveries.length === 1);
    await until(async () => !!registrationId);
    await probe.reload();
    const inject = () =>
      cdp.send('ServiceWorker.deliverPushMessage', { origin, registrationId, data: deliveries[0] });
    const notifications = () =>
      probe.evaluate(async () =>
        (await (await navigator.serviceWorker.ready).getNotifications()).map((n) => ({
          title: n.title,
          body: n.body,
        })),
      );
    stage = 'CDP simulated push';
    await inject();
    await until(async () => (await count('push_jobs', 'displayed_at IS NOT NULL')) === 1);
    await until(async () => (await notifications()).length === 1);
    await inject();
    await delay(400);
    const list = await notifications();
    assert.equal(outages, 1);
    assert.deepEqual(list, [{ title: 'وصلة', body: 'عندك تحديث جديد. افتح وصلة للاطّلاع عليه.' }]);
    assert.equal(await count('notifications', "event='offer'"), 2);
    console.log(
      'Push CDP PASS: 503 recovered, closed tab, host restart, 1 foreground skipped, duplicate -> 1 generic Chrome notification for order',
      hidden.id,
    );
    stage = 'click route';
    const dest = await ctx.newPage();
    await dest.goto(origin + '/notifications');
    await dest.locator('[data-event=offer]').first().waitFor();
    await ctx.serviceWorkers()[0].evaluate(async () => {
      const worker = globalThis as any;
      const [n] = await worker.registration.getNotifications();
      worker.dispatchEvent(new worker.NotificationEvent('notificationclick', { notification: n }));
    });
    await dest.waitForURL(origin + '/orders/' + hidden.id, { timeout: 6000 });
    await until(async () => (await count('notifications', "read_at IS NOT NULL AND event='offer'")) === 1);
    stage = 'offline reload';
    await dest.goto(origin + '/');
    await dest.waitForFunction(() => !!navigator.serviceWorker.controller);
    await ctx.setOffline(true);
    await dest.reload({ waitUntil: 'domcontentloaded' });
    await dest.getByText(/الاتصال مقطوع/).waitFor({ timeout: 8000 });
    assert.equal(
      await dest.evaluate(async () => {
        for (const name of await caches.keys()) {
          const entries = await (await caches.open(name)).keys();
          if (entries.some((r) => /^\/(api|shared|socket\.io)(\/|$)/.test(new URL(r.url).pathname)))
            return false;
        }
        return true;
      }),
      true,
    );
    // The cold offline shell has no authenticated state. AccountService reloads on session recovery.
    stage = 'online session recovery';
    const restored = dest.waitForResponse(r => r.url() === origin + '/api/me' && r.ok(), { timeout:12000 });
    await ctx.setOffline(false);
    await restored;
    await dest.getByText(/الاتصال مقطوع/).waitFor({ state: 'hidden' });
    stage = 'permission revoked';
    const permissionTab = await ctx.newPage();
    await permissionTab.goto(origin + '/notifications');
    await permissionTab.locator('wasla-device-push').waitFor({ timeout: 9000 });
    await ctx.clearPermissions();
    await permissionTab.bringToFront();
    await until(async () => (await count('push_devices')) === 0);
    assert.deepEqual(errors, []);
    console.log(
      'Push PASS: simulated click resolved, offline shell + online recovery, no private cache, permission removed',
    );
    stage = 'native subscription probe';
    const real = await chromium.launchPersistentContext('', {
      channel: 'chrome',
      headless: true,
      ignoreDefaultArgs: ['--disable-background-networking'],
    });
    try {
      await real.grantPermissions(['notifications'], { origin });
      const p = await real.newPage();
      p.setDefaultTimeout(45000);
      const login = await p.request.post(origin + '/api/auth/register', {
        headers: { Origin: origin },
        data: { phone: '01086590008', password: crypto.randomUUID() },
      });
      assert.equal(login.status(), 200);
      await panel(p);
      const native = await real.newCDPSession(p);
      const installability = await native.send('Page.getInstallabilityErrors');
      console.log(
        'Persistent profile installability',
        installability.installabilityErrors.map((i) => i.errorId),
      );
      await p.getByText('تفعيل إشعارات الجهاز', { exact: true }).click();
      const result = await Promise.race([
        p
          .getByText('إيقاف على الجهاز', { exact: true })
          .waitFor()
          .then(() => 'subscribed'),
        p
          .getByText(/تعذّر حفظ إعدادات الجهاز/)
          .waitFor()
          .then(() => 'unavailable'),
        delay(40000).then(() => 'timeout'),
      ]);
      console.log('Native Chrome PushManager probe:', result);
      if (result === 'subscribed') {
        const job = await post(
          p,
          'orders',
          {
            kind: 'ride',
            pickup: point,
            destination: point,
            payment: 'cash',
            pricePiasters: 8500,
            passengers: 1,
            luggage: '',
            other: null,
            scheduledAt: null,
          },
          { 'Idempotency-Key': crypto.randomUUID() },
        );
        const onlyWorker = await real.newPage();
        await onlyWorker.goto(origin + '/manifest.webmanifest');
        await p.close();
        await stop();
        await start(true);
        await bid(job.id);
        await db.pool.query("UPDATE push_jobs SET due_at=now() WHERE status='ready'");
        const { processPush } = await import('../src/push.js');
        const { sendNotification } = await import('web-push');
        let accepted = false;
        await processPush(async (s, b, o) => {
          if (!s.endpoint.startsWith('https://fcm.googleapis.com/') || s.endpoint.length < 85) throw Error();
          await sendNotification(s, b, o);
          accepted = true;
        });
        console.log('Actual gateway acceptance', accepted);
        for (let i = 0; i < 40; i++) {
          if ((await count('push_jobs', 'displayed_at IS NOT NULL')) === 1) break;
          await delay(500);
        }
        await delay(600);
        const received = await onlyWorker.evaluate(
          async () =>
            (await (await navigator.serviceWorker.ready).getNotifications()).filter((n) => n.title === 'وصلة')
              .length,
        );
        const claimed = await count('push_jobs', "status='sent' AND displayed_at IS NOT NULL");
        console.log(
          'Real FCM close-tab, job',
          job.id,
          'claimed',
          claimed,
          'Chrome notification count',
          received,
        );
        const verified = accepted && claimed === 1 && received === 1;
        console.log(verified ? 'Real FCM PASS' : 'Real FCM unverified');
        if (verified) {
          const { mkdir, writeFile } = await import('node:fs/promises');
          await mkdir('../review/push', { recursive: true });
          await writeFile(
            '../review/push/chrome.json',
            JSON.stringify(
              {
                browser: browser.version(),
                mode: 'desktop headless, persistent temporary profile, permission granted by test',
                provider: 'FCM',
                order: job.id,
                angularTabClosed: true,
                accepted,
                claimed,
                notifications: received,
                installabilityErrors: installability.installabilityErrors.map((e) => e.errorId),
                simulated: {
                  order: hidden.id,
                  foregroundSkipped: 1,
                  validation503: outages,
                  duplicateCdpEvents: 2,
                  notifications: list.length,
                },
              },
              null,
              2,
            ) + '\n',
          );
        }
      }
    } finally {
      await real.close();
    }
  } catch (e) {
    console.error('Push E2E FAIL at', stage, e instanceof Error ? e.message.slice(0, 240) : 'unknown');
    process.exitCode = 1;
  } finally {
    await browser.close();
    await stop();
    await db.close();
    cleanup();
  }
}
