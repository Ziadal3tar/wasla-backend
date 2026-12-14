import { it, expect, afterAll, beforeEach } from 'vitest';
import { generateRequestDetails } from 'web-push';
import request from 'supertest';
import { keys, synthetic } from './push-fixture.js';
import {
  db,
  a,
  b,
  post,
  get,
  register,
  review,
  driver,
  order,
  bid,
  choose,
  type Agent,
  admin,
} from './offer-fixture.js';
const clean = keys();
afterAll(clean);
beforeEach(async () => {
  await db.pool.query('DELETE FROM push_devices');
});
async function attach(who: Agent, kinds = ['offer'], subscription = synthetic()) {
  const { binding } = (await get(who, 'push/config').expect(200)).body;
  const data = { binding, subscription, kinds };
  await post(who, 'push/device', data).expect(200);
  return data;
}
async function offer(who = a) {
  const d = await driver(),
    id = await order(who);
  const quote = (await bid(d.client, id).expect(200)).body;
  return { id, quote, d };
}
const due = () => db.pool.query("UPDATE push_jobs SET due_at=now()-interval '1 second'");
const jobs = async () => (await db.pool.query('SELECT * FROM push_jobs')).rows;
const act = (who: Agent, id: string, action = 'show') => post(who, 'push/delivery', { id, action });
it('isolates sessions and preferences, signs and encrypts once per device across two workers', async () => {
  const member = await register(),
    one = member.client,
    two = request.agent(db.app);
  await post(two, 'auth/login', member.credentials).expect(200);
  const data = await attach(one);
  await post(one, 'push/device', data).expect(200);
  await attach(two);
  await post(b, 'push/device', data).expect(403);
  await get(admin, 'push/config').expect(403);
  await post(one, 'push/device', {
    ...data, subscription: { ...data.subscription, endpoint: 'invalid' },
  }).expect(400);
  await post(one, 'push/device', {
    ...data,
    subscription: { ...data.subscription, endpoint: 'https://127.0.0.1/private' },
  }).expect(400);
  await post(one, 'push/device', {
    ...data,
    subscription: { ...data.subscription, endpoint: 'https://fcm.googleapis.com.invalid/push' },
  }).expect(400);
  const { processPush } = await import('../src/push.js');
  const { id } = await offer(one);
  expect(await jobs()).toHaveLength(2);
  const blob = (await db.pool.query('SELECT encrypted FROM push_devices')).rows;
  expect(blob.every((d) => !d.encrypted.includes('https'))).toBe(true);
  await due();
  const sent: string[] = [];
  const gateway: NonNullable<Parameters<typeof processPush>[0]> = async (sub, body, options) => {
    const signed = generateRequestDetails(sub, body, options);
    if (
      String(signed.headers.Authorization).startsWith('vapid ') &&
      !signed.body!.includes(body) &&
      Object.keys(JSON.parse(body)).join() === 'delivery'
    )
      sent.push(JSON.parse(body).delivery);
  };
  await Promise.all([processPush(gateway), processPush(gateway)]);
  expect(new Set(sent).size).toBe(2);
  expect(sent.length).toBe(2);
  const delivery = (
    await db.pool.query(
      "SELECT j.id FROM push_jobs j JOIN push_devices d ON d.id=j.device_id WHERE endpoint_hash=encode(sha256(convert_to($1,'UTF8')),'hex')",
      [data.subscription.endpoint],
    )
  ).rows[0].id;
  await act(two, delivery).expect(404);
  await act(b, delivery).expect(404);
  const results = await Promise.all([act(one, delivery), act(one, delivery)]);
  expect(results.map((r) => r.status).sort()).toEqual([200, 404]);
  expect((await act(one, delivery, 'open')).body.path).toBe('/orders/' + id);
  await post(one, 'logout', {}).expect(200);
  expect(await jobs()).toHaveLength(1);
  await act(one, delivery, 'open').expect(401);
  await post(two, 'push/device', { ...(await attach(two, ['assigned'])), kinds: ['reminder'] }).expect(200);
  await offer(two);
  expect(await jobs()).toHaveLength(0);
});
it('recovers leases and retries transient failures, removes gone devices, keeps the inbox', async () => {
  const { processPush } = await import('../src/push.js');
  await attach(a);
  await offer();
  await db.pool.query("UPDATE push_jobs SET status='sending',attempts=1,due_at=now()");
  for (const [code, state] of [
    [429, 'ready'],
    [503, 'ready'],
    [400, 'dead'],
  ] as const) {
    await due();
    await processPush(async () => {
      throw { statusCode: code };
    });
    expect((await jobs())[0].status).toBe(state);
  }
  await offer();
  await due();
  await processPush(async () => {
    throw { statusCode: 410 };
  });
  expect(await jobs()).toHaveLength(0);
  expect((await get(a, 'push/config')).body.endpointHash).toBeNull();
  expect((await get(a, 'notifications')).body.unread).toBeGreaterThanOrEqual(2);
});
it('suppresses stale quotes, cancelled reminders and read or expired notices at consumption', async () => {
  const { processPush } = await import('../src/push.js');
  const { processDue } = await import('../src/deadlines.js');
  await attach(a, ['offer', 'reminder']);
  const d = await driver(),
    id = await order(a, { scheduledAt: '2096-05-02T16:00' });
  const q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  await processDue(new Date('2096-05-02T12:59:59Z'));
  expect(await jobs()).toHaveLength(2);
  await post(a, 'orders/' + id + '/actions', { action: 'cancel', reason: 'إلغاء', version: 0 }).expect(200);
  await offer();
  await db.pool.query("UPDATE notifications SET created_at=now()-interval '11 minutes' WHERE order_id<>$1", [
    id,
  ]);
  await offer();
  const last = (await db.pool.query('SELECT max(notice_id) id FROM push_jobs')).rows[0].id;
  await post(a, 'notifications/' + last + '/read', {}).expect(200);
  await due();
  let calls = 0;
  await processPush(async () => calls++);
  expect(calls).toBe(0);
  expect((await jobs()).every((j) => j.status === 'skipped')).toBe(true);
});
it('does not replay rolled-back events, rechecks live state on display and cascades on account switch', async () => {
  const { processPush } = await import('../src/push.js');
  const { transaction } = await import('../src/db.js');
  const { notify } = await import('../src/communication.js');
  const member = await register();
  await attach(member.client, ['offer', 'assigned']);
  const id = await order(member.client);
  await expect(
    transaction(async (c, after) => {
      await notify(c, after, id, member.id, 'customer', 'assigned', 0);
      throw Error('rollback');
    }),
  ).rejects.toThrow('rollback');
  expect(await jobs()).toHaveLength(0);
  const { id: job, quote } = await offer(member.client);
  await due();
  await processPush(async () => {});
  const delivery = (await jobs())[0].id;
  await choose(member.client, job, quote).expect(200);
  await act(member.client, delivery).expect(404);
  await post(member.client, 'auth/login', (await register()).credentials).expect(200);
  expect(await jobs()).toHaveLength(0);
  await act(member.client, delivery).expect(404);
});

it('keeps a claimed alert clickable if gateway confirmation is lost and stops after explicit disable', async () => {
  const { processPush } = await import('../src/push.js');
  const member = await register(),
    who = member.client;
  const { binding } = await attach(who);
  const { id } = await offer(who);
  await due();
  const delivery = (await jobs())[0].id;
  let shown = 0;
  await processPush(async () => {
    shown = (await act(who, delivery)).status;
    throw Error('response lost');
  });
  expect(shown).toBe(200);
  expect((await jobs())[0].status).toBe('sent');
  await due();
  let retries = 0;
  await processPush(async () => retries++);
  expect(retries).toBe(0);
  expect((await act(who, delivery, 'open')).body.path).toBe('/orders/' + id);
  await post(who, 'push/disable', { binding }).expect(200);
  await post(who, 'push/disable', { binding }).expect(200);
  await act(who, delivery, 'open').expect(404);
  await offer(who);
  expect(await jobs()).toHaveLength(0);
});
it('checks driver permission again at click and expired sessions before delivery', async () => {
  const { processPush } = await import('../src/push.js');
  const d = await driver();
  await attach(d.client, ['assigned']);
  const id = await order(),
    q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  await due();
  await processPush(async () => {});
  const delivery = (await jobs())[0].id;
  await act(d.client, delivery).expect(200);
  await review(d.id, 2, 'suspended');
  await act(d.client, delivery, 'open').expect(404);
  const member = await register();
  await attach(member.client);
  await offer(member.client);
  await db.pool.query('UPDATE sessions SET expires=now() WHERE account_id=$1', [member.id]);
  await due();
  let attempts = 0;
  await processPush(async () => attempts++);
  expect(attempts).toBe(0);
});

it('keeps one live push through identical renewals but retires it on any real revision', async () => {
  const { processPush } = await import('../src/push.js');
  const member = await register();
  await attach(member.client, ['offer', 'offerChanged']);
  const { id, d, quote } = await offer(member.client);
  const renew = async (replaceId: string, eta = 10) =>
    (await bid(d.client, id, { replaceId, eta }).expect(200)).body;
  const second = await renew(quote.id);
  const third = await renew(second.id);
  expect(new Set([quote.id, second.id, third.id]).size).toBe(3);
  await choose(member.client, id, quote).expect(409);
  await due();
  let sends = 0;
  await processPush(async () => sends++);
  expect(await jobs()).toHaveLength(1);
  expect(sends).toBe(1);
  const firstJob = (await jobs())[0].id;
  const revision = await renew(third.id, 15);
  await renew(revision.id);
  await act(member.client, firstJob).expect(404);
  await due();
  await processPush(async () => sends++);
  expect(sends).toBe(2);
  expect(await jobs()).toHaveLength(3);
});
