import { it, expect } from 'vitest';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { io, type Socket } from 'socket.io-client';
import sharp from 'sharp';
import { race } from './lock-race.js';
import {
  db,
  admin,
  a,
  b,
  register,
  driver,
  review,
  post,
  get,
  order,
  common,
  pickup,
  bid,
  choose,
  type Agent,
} from './offer-fixture.js';

const path = (id: number) => 'orders/' + id + '/messages';
const send = (user: Agent, id: number, text: string, attempt = crypto.randomUUID(), image?: object) =>
  post(user, path(id), { attempt, text, image });
const inbox = async (user: Agent, id: number) =>
  (await get(user, 'notifications').expect(200)).body.rows.filter(
    (r: { orderId: number }) => r.orderId === id,
  );
const act = (p: Agent, id: number, version: number, action: string, data = {}) =>
  post(p, 'orders/' + id + '/actions', { version, action, ...data });
const shopping = {
  ...common,
  destination: pickup,
  kind: 'shopping',
  products: [{ name: 'تمر', quantity: 2 }],
  alternatives: 'ask',
  funding: 'driver',
  shop: '',
  budgetPiasters: 15000,
};
const png = async () =>
  (
    await sharp({ create: { width: 48, height: 30, channels: 3, background: '#226677' } })
      .png()
      .toBuffer()
  ).toString('base64');
async function setup(shop = false) {
  const d = await driver(),
    other = await driver(),
    beneficiary = await register();
  const id = await order(
    a,
    { other: { name: 'مستفيد', phone: beneficiary.credentials.phone } },
    shop ? shopping : undefined,
  );
  await get(a, path(id)).expect(404);
  const q = (await bid(d.client, id).expect(200)).body;
  await bid(other.client, id).expect(200);
  await choose(a, id, q).expect(200);
  await choose(a, id, q).expect(200);
  return { id, d, other, beneficiary };
}
it('restricts chat and invoices to both parties, blocks outsiders and keeps financial proof independent', async () => {
  const { id, d, other, beneficiary } = await setup(true);
  const data = await png();
  await send(a, id, '', crypto.randomUUID(), { kind: 'invoice', data }).expect(403);
  await send(a, id, 'صورة المنتج', crypto.randomUUID(), { kind: 'product', data }).expect(200);
  const attempt = crypto.randomUUID();
  const upload = () => send(d.client, id, '', attempt, { kind: 'invoice', data });
  const pair = await race(db.pool, 'orders', id, [upload(), upload()]);
  expect(pair.map((p) => p.status)).toEqual([200, 200]);
  const saved = pair[0].body;
  expect(pair[1].body).toEqual(saved);
  expect(saved).toEqual({
    id: expect.any(Number),
    mine: true,
    attachment: 'invoice',
    text: '',
    createdAt: expect.any(String),
  });
  const file = path(id) + '/' + saved.id + '/image';
  for (const client of [b, other.client, beneficiary.client, admin]) {
    const status = client === admin ? 403 : 404;
    await get(client, path(id)).expect(status);
    await send(client, id, 'محاولة').expect(status);
    await get(client, file).expect(status);
  }
  for (const client of [d.client, a]) {
    const r = await get(client, file).expect(200);
    expect(r.headers['cache-control']).toBe('no-store');
    expect((await sharp(r.body).metadata()).format).toBe('jpeg');
  }
  const method = (await db.pool.query('SELECT id FROM collection_methods LIMIT 1')).rows[0].id;
  expect(
    (await db.pool.query('SELECT FROM order_messages WHERE order_id=$1 AND attachment=$2', [id, 'invoice']))
      .rowCount,
  ).toBe(1);
  await act(d.client, id, 0, 'arrive').expect(200);
  await act(d.client, id, 1, 'purchase', { costPiasters: 12000, proposalVersion: null }).expect(200);
  await act(d.client, id, 2, 'complete').expect(200);
  const proof = await post(d.client, 'driver/settlements', {
    attempt: crypto.randomUUID(),
    methodId: method,
    amount: 100,
    kind: 'partial',
    reference: null,
    proof: data,
  }).expect(200);
  await get(a, 'settlements/' + proof.body.id + '/proof').expect(404);
  await get(d.client, 'settlements/' + proof.body.id + '/proof').expect(200);
  await upload().expect(200);
  await send(a, id, 'بعد الإغلاق').expect(409);
  expect((await get(a, path(id))).body.open).toBe(false);
  await get(a, file).expect(200);
});
it('serializes retries, keeps intentional duplicates, pages history in order and scopes read receipts', async () => {
  const { id, d } = await setup();
  const key = crypto.randomUUID();
  const pair = await race(db.pool, 'orders', id, [send(a, id, 'حاضر', key), send(a, id, 'حاضر', key)]);
  expect(pair.map((x) => x.status)).toEqual([200, 200]);
  expect(pair[0].body.id).toBe(pair[1].body.id);
  await send(a, id, 'تعديل', key).expect(409);
  await send(a, id, '', crypto.randomUUID(), { kind: 'product', data: await png() }).expect(403);
  await send(a, id, 'حاضر').expect(200);
  const entries = await inbox(d.client, id);
  expect(entries.map((e: { event: string }) => e.event)).toEqual(['message', 'message', 'assigned']);
  expect(Object.keys(entries[0]).sort()).toEqual(['audience', 'createdAt', 'event', 'id', 'orderId', 'read']);
  const read = 'notifications/' + entries[0].id + '/read';
  await post(a, read, {}).expect(404);
  await post(d.client, read, {}).expect(200);
  await post(d.client, read, {}).expect(200);
  expect((await inbox(d.client, id))[0].read).toBe(true);
  for (let i = 0; i < 31; i++) await send(a, id, 'رسالة ' + i).expect(200);
  const latest = (await get(d.client, path(id)).expect(200)).body;
  expect(latest.rows.length).toBe(30);
  expect(latest.more).toBe(true);
  const earlier = (await get(d.client, path(id) + '?before=' + latest.rows[0].id)).body;
  const missed = (await get(d.client, path(id) + '?after=' + earlier.rows.at(-1).id)).body;
  expect(earlier.rows.map((x: { text: string }) => x.text)).toEqual(['حاضر', 'حاضر', 'رسالة 0']);
  expect(missed.rows).toEqual(latest.rows);
  expect(
    (await get(d.client, 'notifications?before=' + (await inbox(d.client, id)).at(-1).id)).body.rows,
  ).toHaveLength(4);
});
it('rolls back message, bytes and notification together and retries the same attempt after an injected database failure', async () => {
  const { id, d } = await setup(true);
  const attempt = crypto.randomUUID(),
    data = await png();
  for (const bad of [Buffer.from('invalid').toString('base64'), Buffer.alloc(2097153).toString('base64')])
    await send(d.client, id, '', attempt, { kind: 'invoice', data: bad }).expect(400);
  const upload = () => send(d.client, id, 'فاتورة', attempt, { kind: 'invoice', data });
  await db.pool
    .query(`CREATE FUNCTION fail_after_notice() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test';END;$$;
 CREATE CONSTRAINT TRIGGER fail_commit AFTER INSERT ON notifications DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION fail_after_notice()`);
  try {
    await upload().expect(503);
    await act(d.client, id, 0, 'arrive').expect(503);
  } finally {
    await db.pool.query('DROP TRIGGER fail_commit ON notifications');
  }
  expect((await db.pool.query('SELECT FROM order_messages WHERE order_id=$1', [id])).rowCount).toBe(0);
  expect((await db.pool.query('SELECT FROM order_events WHERE order_id=$1', [id])).rowCount).toBe(0);
  expect(await inbox(a, id)).toHaveLength(3);
  await upload().expect(200);
  await upload().expect(200);
  expect(
    (await db.pool.query('SELECT FROM order_messages WHERE order_id=$1 AND jpeg IS NOT NULL', [id])).rowCount,
  ).toBe(1);
  expect(await inbox(a, id)).toHaveLength(4);
});
it('delivers each execution notification to the correct account once and never approves a proposal via chat', async () => {
  const { id, d } = await setup(true);
  const action = async (p: Agent, v: number, name: string, more = {}) => {
    for (let i = 0; i < 2; i++) await act(p, id, v, name, more).expect(200);
  };
  await action(d.client, 0, 'arrive');
  const proposal = { lines: [{ name: 'بلح', quantity: 1 }], limitPiasters: 16000 };
  await action(d.client, 1, 'propose', proposal);
  await send(a, id, 'موافق').expect(200);
  await send(d.client, id, '', crypto.randomUUID(), { kind: 'invoice', data: await png() }).expect(200);
  const state = (await get(a, 'orders/' + id)).body;
  expect(state.execution.proposal.decision).toBe('pending');
  expect(state.request.budgetPiasters).toBe(15000);
  await act(d.client, id, 2, 'purchase', { proposalVersion: 2, costPiasters: 16000 }).expect(409);
  await action(a, 2, 'reject', { proposalVersion: 2 });
  await action(d.client, 3, 'propose', proposal);
  await act(a, id, 4, 'approve', { proposalVersion: 2 }).expect(409);
  await action(a, 4, 'approve', { proposalVersion: 4 });
  await action(d.client, 5, 'purchase', { proposalVersion: 4, costPiasters: 16000 });
  await action(d.client, 6, 'complete');
  const kinds = async (p: Agent) => (await inbox(p, id)).map((n: { event: string }) => n.event).reverse();
  expect(await kinds(a)).toEqual(['offer','offer','assigned', 'arrive', 'propose', 'message', 'propose', 'complete']);
  expect(await kinds(d.client)).toEqual(['assigned', 'message', 'reject', 'approve']);
});
it('checks socket origin, participant, revocation and driver suspension on already-open connections', async () => {
  const { id, d, other, beneficiary } = await setup();
  const { attachRealtime } = await import('../src/realtime.js');
  const server = db.app.listen(0, '127.0.0.1');
  const hub = attachRealtime(server);
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw Error('No local listener');
  const base = 'http://127.0.0.1:' + address.port;
  const nextEvent = (s: Socket, name: string) =>
    new Promise<unknown[]>((resolve) => s.once(name, (...args: unknown[]) => resolve(args)));
  const sockets: Socket[] = [];
  const connect = async (person: typeof d, origin = process.env.ORIGIN!) => {
    const r = await post(person.client, 'auth/login', person.credentials).expect(200);
    const Cookie = String(r.headers['set-cookie'][0]).split(';')[0];
    const socket = io(base, {
      extraHeaders: { Origin: origin, Cookie },
      transports: ['websocket'],
      reconnection: false,
      forceNew: true,
    });
    sockets.push(socket);
    return socket;
  };
  const watch = async (p: typeof d, ok: boolean) => {
    const s = await connect(p);
    await nextEvent(s, 'connect');
    expect(await s.timeout(1500).emitWithAck('watch', id)).toEqual({ ok });
    return s;
  };
  try {
    await nextEvent(await connect(other, 'http://127.0.0.1:49999'), 'connect_error');
    const outsider = await watch(other, false),
      guest = await watch(beneficiary, false),
      selected = await watch(d, true);
    let leaks = 0;
    for (const s of [outsider, guest]) s.onAny(() => leaks++);
    const received = nextEvent(selected, 'chat:changed');
    await send(a, id, 'رسالة للمختار').expect(200);
    expect(await received).toEqual([{ orderId: id }]);
    const logout = nextEvent(selected, 'disconnect');
    selected.onAny(() => leaks++);
    await post(d.client, 'logout', {}).expect(200);
    await send(a, id, 'بعد الخروج').expect(200);
    await logout;
    const expired = await watch(d, true);
    expired.onAny(() => leaks++);
    const closed = nextEvent(expired, 'disconnect');
    await db.pool.query(
      "UPDATE sessions SET expires=clock_timestamp()-interval '1 second' WHERE account_id=$1",
      [d.id],
    );
    await send(a, id, 'بعد انتهاء الجلسة').expect(200);
    await closed;
    const again = await watch(d, true);
    again.onAny(() => leaks++);
    const suspended = nextEvent(again, 'disconnect');
    await review(d.id, 2, 'suspended');
    await send(a, id, 'بعد الإيقاف').expect(200);
    await suspended;
    expect(await inbox(d.client, id)).toEqual([]);
    await delay(100);
    expect(leaks).toBe(0);
  } finally {
    for (const s of sockets) s.close();
    await hub.close();
  }
}, 15000);
