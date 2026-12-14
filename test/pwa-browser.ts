import { once } from 'node:events';
import { readFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';
import assert from 'node:assert/strict';
import express from 'express';
import { chromium } from 'playwright-core';
import { sandbox } from './sandbox.js';
import { keys } from './push-fixture.js';

const origin = (process.env.ORIGIN = 'http://127.0.0.1:43228');
const assets = resolve('../dist/trust-prod/browser');
const manifest = JSON.parse(await readFile(resolve(assets, 'ngsw.json'), 'utf8'));
const cleanup = keys(),
  db = await sandbox(),
  site = express();
let update = false;
site.get('/ngsw.json', (_req, res) =>
  res
    .set('Cache-Control', 'no-store')
    .json(update ? { ...manifest, appData: { revision: 'candidate' } } : manifest),
);
site.use((req, res, next) => (req.path.startsWith('/api/') ? db.app(req, res, next) : next()));
site.use(express.static(assets));
site.get('/{*rest}', (_, res) => res.sendFile(resolve(assets, 'index.html')));
const server = site.listen(43228, '127.0.0.1');
await once(server, 'listening');
const browser = await chromium.launch({ channel: 'chrome', headless: true });
try {
  const ctx = await browser.newContext({ viewport: { width: 390, height: 844 } });
  await ctx.grantPermissions([], { origin });
  const page = await ctx.newPage();
  page.setDefaultTimeout(12000);
  const user = { phone: '01032890909', password: crypto.randomUUID() };
  assert.equal(
    (
      await page.request.post(origin + '/api/auth/register', { headers: { Origin: origin }, data: user })
    ).status(),
    200,
  );
  await page.goto(origin + '/notifications');
  await page.locator('wasla-device-push summary').first().click();
  await page.getByText(/الإذن مرفوض/).waitFor();
  assert.equal(await page.getByRole('button', { name: 'تفعيل إشعارات الجهاز' }).count(), 0);
  assert.equal((await db.pool.query('SELECT FROM push_devices')).rowCount, 0);
  await ctx.grantPermissions(['notifications'], { origin });
  await page.reload();
  await page.locator('wasla-device-push summary').first().click();
  await page.getByRole('button', { name: 'تفعيل إشعارات الجهاز' }).waitFor();
  assert.equal((await db.pool.query('SELECT FROM push_devices')).rowCount, 0);
  await page.locator('wasla-device-push details details summary').click();
  await mkdir('../review/push', { recursive: true });
  await page.screenshot({ path: '../review/push/settings.png' });
  await page.waitForFunction(() => !!navigator.serviceWorker.controller);
  update = true;
  await page.evaluate(() => window.dispatchEvent(new Event('online')));
  const reload = page.getByRole('button', { name: 'تحديث وصلة', exact: true });
  await reload.waitFor();
  const navigation = page.waitForEvent('load');
  await reload.click();
  await navigation;
  await page.locator('wasla-device-push').waitFor();
  assert.equal(await reload.count(), 0);
  await ctx.addInitScript('delete window.PushManager');
  await page.reload();
  await page.locator('wasla-device-push summary').first().click();
  await page.getByText(/الإشعارات غير متاحة هنا/).waitFor();
  console.log(
    'PWA PASS denied, no automatic opt-in, real ngsw revision prompt, reload, mocked unsupported device',
  );
} finally {
  await browser.close();
  server.close();
  await db.close();
  cleanup();
}
