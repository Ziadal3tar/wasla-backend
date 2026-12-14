import request from 'supertest';
import { it, expect } from 'vitest';
import sharp from 'sharp';
import {
  a,
  b,
  db,
  admin,
  driver,
  register,
  get,
  post,
  order,
  bid,
  choose,
  review,
  pickup,
  common,
  type Agent,
} from './offer-fixture.js';
import { race } from './lock-race.js';
const uuid = () => crypto.randomUUID();
const png = async () =>
  (
    await sharp({ create: { width: 25, height: 30, channels: 3, background: '#12aaff' } })
      .png()
      .toBuffer()
  ).toString('base64');
const shop = {
  ...common,
  kind: 'shopping',
  shop: '',
  products: [{ name: 'موز', quantity: 2 }],
  budgetPiasters: 10000,
  alternatives: 'ask',
  funding: 'driver',
};
const parcel = {
  ...common,
  kind: 'parcel',
  parcelDescription: 'ملابس',
  recipientName: 'مستلم',
  recipientPhone: '01000000123',
  payer: 'sender',
};
const act = (user: Agent, id: number, version: number, action: string, extra = {}) =>
  post(user, 'orders/' + id + '/actions', { version, action, ...extra });
const report = (user: Agent, orderId: number, extra = {}) =>
  post(user, 'tickets', {
    orderId,
    attempt: uuid(),
    reason: 'service',
    details: 'تفاصيل خاصة بالمبلغ',
    ...extra,
  });
const detail = (user: Agent, id: number) => get(user, 'tickets/' + id);
const action = (user: Agent, id: number, version: number, kind: string, extra = {}) =>
  post(user, 'tickets/' + id + '/actions', {
    kind,
    version,
    attempt: uuid(),
    body: 'مراجعة الواقعة',
    ...extra,
  });
const decide = (user: Agent, id: number, extra = {}) =>
  action(user, id, 0, 'decide', { note: 'داخلي فقط', plan: { kind: 'none' }, ...extra });
const apply = (user: Agent, id: number, decisionId: number) =>
  post(user, 'admin/tickets/' + id + '/apply', { decisionId });
const inspect = (user: Agent, id: number, orderId: number, resource: string, v = 0, query = '') =>
  get(
    user,
    'admin/tickets/' +
      id +
      '/orders/' +
      orderId +
      '/' +
      resource +
      '?version=' +
      v +
      '&purpose=verify_incident' +
      query,
  );
async function setup(base?: object) {
  const d = await driver(),
    id = await order(a, { destination: pickup }, base);
  const q = (await bid(d.client, id).expect(200)).body;
  await choose(a, id, q).expect(200);
  return { d, id };
}
let n = 0;
async function reviewer() {
  const phone = '0159888888' + ++n;
  const { id } = (
    await db.pool.query(
      "INSERT INTO accounts(phone,name,password_hash,role,can_review,can_finance,can_manage_accounts) SELECT $1,'مراجع',password_hash,'admin',true,false,false FROM accounts WHERE phone=$2 RETURNING id",
      [phone, db.admin.phone],
    )
  ).rows[0];
  const client = request.agent(db.app);
  await post(client, 'auth/login', { ...db.admin, phone }).expect(200);
  return { id, client };
}
const cases = async (id: number) =>
  (
    await db.pool.query('SELECT id,reason,source_version,urgent FROM tickets WHERE order_id=$1 ORDER BY id', [
      id,
    ])
  ).rows;
const reason = { reason: 'بيانات الاعتراض الخاصة' };
it('scopes every private read, records only metadata and fails closed even on deferred audit failure', async () => {
  const { id, d } = await setup(shop),
    other = await setup(),
    r = await reviewer(),
    data = await png();
  const file = (
    await post(d.client, 'orders/' + id + '/messages', {
      attempt: uuid(),
      text: 'نص خاص 01011111111',
      image: { kind: 'invoice', data },
    }).expect(200)
  ).body.id;
  await inspect(r.client, 999999, id, 'messages').expect(404);
  await get(r.client, 'orders/' + id + '/messages').expect(403);
  await get(r.client, 'admin/accounts').expect(403);
  await get(r.client, 'admin/violations').expect(403);
  await get(r.client, 'admin/discipline').expect(403);
  await get(r.client, 'orders/' + id).expect(403);
  await act(r.client, id, 0, 'cancel', { reason: 'بدون صلاحية' }).expect(403);
  await report(b, id).expect(404);
  await report(a, await order()).expect(404);
  const attempt = uuid(),
    body = { attempt, reason: 'incident', images: [data] };
  const pair = await race(db.pool, 'orders', id, [report(a, id, body), report(a, id, body)]);
  expect(pair.map((x) => x.status)).toEqual([200, 200]);
  const ticket = pair[0].body.id;
  expect(pair[1].body.id).toBe(ticket);
  await report(a, id, { ...body, details: 'حادث آخر' }).expect(409);
  await report(a, id, { reason: 'price' }).expect(200);
  expect(await cases(id)).toHaveLength(2);
  expect((await get(r.client, 'tickets')).body[0].urgent).toBe(true);
  const own = (await detail(a, ticket).expect(200)).body;
  const proof = own.files[0];
  await get(a, 'tickets/' + ticket + '/evidence/' + proof).expect(200);
  await get(d.client, 'tickets/' + ticket + '/evidence/' + proof).expect(404);
  await detail(d.client, ticket).expect(404);
  await detail(b, ticket).expect(404);
  await inspect(r.client, ticket, other.id, 'messages').expect(404);
  await inspect(r.client, ticket, id, 'messages', 0, '&purpose=01011111111').expect(400);
  await inspect(b, ticket, id, 'messages').expect(403);
  await get(r.client, 'settlements/1/proof').expect(403);
  expect((await detail(r.client, ticket)).body.details).toBeUndefined();
  expect((await inspect(r.client, ticket, id, 'record').expect(200)).body.details).toBe(own.details);
  expect((await inspect(r.client, ticket, id, 'messages').expect(200)).body.rows[0].text).toContain('خاص');
  for (const path of ['image/' + file, 'evidence/' + proof])
    await inspect(r.client, ticket, id, path).expect(200);
  await db.pool.query('UPDATE accounts SET can_review=false WHERE id=$1', [r.id]);
  for (const path of ['messages', 'image/' + file, 'evidence/' + proof])
    await inspect(r.client, ticket, id, path).expect(403);
  await db.pool.query('UPDATE accounts SET can_review=true WHERE id=$1', [r.id]);
  await db.pool
    .query(`CREATE FUNCTION reject_audit() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'test';END;$$;
 CREATE CONSTRAINT TRIGGER reject_access AFTER INSERT ON ticket_access DEFERRABLE INITIALLY DEFERRED FOR EACH ROW EXECUTE FUNCTION reject_audit()`);
  try {
    for (const path of ['messages', 'image/' + file, 'evidence/' + proof]) {
      const failed = await inspect(r.client, ticket, id, path).expect(503);
      expect(failed.body).toEqual({ error: 'unavailable' });
    }
  } finally {
    await db.pool.query('DROP TRIGGER reject_access ON ticket_access');
  }
  await decide(r.client, ticket).expect(200);
  for (const v of [0, 1])
    for (const path of ['record', 'messages', 'image/' + file, 'evidence/' + proof])
      await inspect(r.client, ticket, id, path, v).expect(404);
  const log = (await db.pool.query('SELECT * FROM ticket_access WHERE ticket_id=$1 ORDER BY id', [ticket]))
    .rows;
  expect(log.map((x) => x.resource)).toEqual(['record', 'messages', 'image', 'evidence']);
  expect(
    log.every(
      (x) => x.actor === r.id && x.order_id === id && x.accessed_at && x.purpose === 'verify_incident',
    ),
  ).toBe(true);
  expect(JSON.stringify(log)).not.toMatch(/خاص|01011111111/);
  await expect(db.pool.query('DELETE FROM ticket_access WHERE ticket_id=$1', [ticket])).rejects.toThrow(
    'Append-only',
  );
});
it('separates replies, evidence, public decision, internal notes and controlled appeal window', async () => {
  const { id, d } = await setup(),
    ticket = (await report(d.client, id).expect(200)).body.id;
  await action(admin, ticket, 0, 'ask', { note: 'خاص بالإدارة' }).expect(200);
  await action(d.client, ticket, 1, 'reply', { body: 'توضيح سري' }).expect(200);
  await decide(admin, ticket, { version: 2 }).expect(200);
  const own = (await detail(d.client, ticket)).body;
  expect(JSON.stringify(own)).not.toMatch(/داخلي|خاص بالإدارة/);
  const publicView = (await detail(a, ticket)).body;
  expect(JSON.stringify(publicView)).not.toMatch(/داخلي|خاص بالإدارة|توضيح سري|تفاصيل خاصة/);
  expect(publicView.history.map((x: any) => x.kind)).toEqual(['decide']);
  await action(b, ticket, 3, 'appeal').expect(404);
  await db.pool.query("UPDATE tickets SET appeal_until=now()-interval '1 second' WHERE id=$1", [ticket]);
  await action(a, ticket, 3, 'appeal').expect(409);
  expect((await detail(a, ticket)).body.canAppeal).toBe(false);
});
it('serializes two reviewers, replays the lost decision and applies exactly one final commission correction', async () => {
  const { id, d } = await setup(),
    other = await reviewer();
  await act(d.client, id, 0, 'arrive').expect(200);
  await act(d.client, id, 1, 'start').expect(200);
  await act(d.client, id, 2, 'complete').expect(200);
  await report(a, id, { reason: 'incident' }).expect(409);
  const ticket = (await report(d.client, id).expect(200)).body.id;
  const settlement = await post(d.client, 'driver/settlements', {
    attempt: uuid(),
    methodId: 1,
    kind: 'partial',
    amount: 1000,
    proof: await png(),
    reference: null,
  }).expect(200);
  const proofPath = 'settlements/' + settlement.body.id + '/proof';
  await get(d.client, proofPath).expect(200);
  await inspect(other.client, ticket, id, 'record').expect(200);
  await get(other.client, proofPath).expect(403);
  const plan = { kind: 'reduce', amount: 750 },
    keys = [uuid(), uuid()],
    people = [admin, other.client];
  const vote = (i: number) => decide(people[i], ticket, { plan, attempt: keys[i] });
  const pair = await race(db.pool, 'tickets', ticket, [vote(0), vote(1)]);
  expect(pair.map((r) => r.status).sort()).toEqual([200, 409]);
  const winner = pair.findIndex((r) => r.status === 200);
  const saved = (await vote(winner).expect(200)).body.id;
  expect(saved).toBe(pair[winner].body.id);
  await apply(admin, ticket, saved).expect(409);
  await action(a, ticket, 1, 'appeal').expect(200);
  await inspect(admin, ticket, id, 'messages', 0).expect(404);
  await inspect(admin, ticket, id, 'messages', 2).expect(200);
  const decision = (await action(admin, ticket, 2, 'final', { plan }).expect(200)).body.id;
  await apply(admin, ticket, decision).expect(409);
  await db.pool.query('UPDATE tickets SET appeal_until=now() WHERE id=$1', [ticket]);
  await apply(other.client, ticket, decision).expect(403);
  await apply(admin, ticket, saved).expect(409);
  const approvals = await race(db.pool, 'tickets', ticket, [
    apply(admin, ticket, decision),
    apply(admin, ticket, decision),
  ]);
  expect(approvals.map((r) => r.status)).toEqual([200, 200]);
  await apply(admin, ticket, decision).expect(200);
  expect(
    (
      await db.pool.query(
        `SELECT c.amount_piasters,b.debt::int FROM finance_corrections c JOIN ticket_effects e ON e.correction_id=c.id
 JOIN driver_balances b ON b.driver_id=$1 WHERE e.decision_id=$2`,
        [d.id, decision],
      )
    ).rows,
  ).toEqual([{ amount_piasters: -750, debt: 1250 }]);
  expect(
    (await db.pool.query('SELECT count(*)::int AS n FROM finance_corrections WHERE commission_id=$1', [id]))
      .rows[0].n,
  ).toBe(1);
  expect(
    (
      await db.pool.query(
        'SELECT event,count(*)::int AS n FROM notifications WHERE ticket_id=$1 GROUP BY event ORDER BY event',
        [ticket],
      )
    ).rows,
  ).toEqual([
    { event: 'caseDecision', n: 2 },
    { event: 'caseFinal', n: 2 },
  ]);
  expect((await db.pool.query('SELECT FROM ticket_events WHERE ticket_id=$1', [ticket])).rowCount).toBe(3);
});
it('links reinstatement to the account version and the existing decision log, without duplicate effects', async () => {
  const { id, d } = await setup();
  const ticket = (await report(d.client, id).expect(200)).body.id;
  await review(d.id, 2, 'suspended');
  const decision = (await decide(admin, ticket, { plan: { kind: 'reinstate' } }).expect(200)).body.id;
  const inbox = await get(d.client, 'notifications').expect(200);
  const notice = inbox.body.rows.find((n: { ticketId: number }) => n.ticketId === ticket);
  expect(notice.event).toBe('caseDecision');
  await post(d.client, 'notifications/' + notice.id + '/read', {}).expect(200);
  await db.pool.query('UPDATE tickets SET appeal_until=now() WHERE id=$1', [ticket]);
  await apply(admin, ticket, decision).expect(200);
  await apply(admin, ticket, decision).expect(200);
  const rows = await db.pool.query(
    `SELECT a.driver_status,d.action FROM ticket_effects e JOIN decisions d ON d.id=e.account_decision_id JOIN accounts a ON a.id=d.target WHERE e.decision_id=$1`,
    [decision],
  );
  expect(rows.rows).toEqual([{ driver_status: 'approved', action: 'driver:approved' }]);
});
it('links execution incidents once and keeps parcel custody until documented execution handover', async () => {
  const { id, d } = await setup(parcel);
  await act(d.client, id, 0, 'arrive').expect(200);
  await act(d.client, id, 1, 'pickup').expect(200);
  for (let i = 0; i < 2; i++) await act(d.client, id, 2, 'failed', reason).expect(200);
  const tickets = await cases(id);
  expect(tickets).toHaveLength(1);
  expect(tickets[0]).toMatchObject({ source_version: 3, reason: 'delivery', urgent: true });
  await decide(admin, tickets[0].id).expect(200);
  expect((await get(a, 'orders/' + id)).body.execution).toMatchObject({
    phase: 'review',
    custody: 'driver',
    releasedAt: null,
  });
  await act(admin, id, 3, 'handover', reason).expect(400);
  await act(admin, id, 3, 'handover', { ...reason, holder: 'المرسل', reference: 'مرجع المستند' }).expect(200);
  expect((await get(a, 'orders/' + id)).body.execution.custody).toBe('transferred');
  expect((await detail(d.client, tickets[0].id)).body.custodyAction).toMatchObject({
    action: 'handover',
    version: 4,
  });
  const next = await setup(shop);
  await act(next.d.client, next.id, 0, 'arrive').expect(200);
  await act(next.d.client, next.id, 1, 'purchase', { costPiasters: 9000, proposalVersion: null }).expect(200);
  await act(a, next.id, 2, 'cancel', reason).expect(200);
  expect((await cases(next.id))[0].reason).toBe('custody');
});
it('keeps separate arrival and completion disputes on one order', async () => {
  const { id, d } = await setup();
  await act(d.client, id, 0, 'arrive').expect(200);
  await act(a, id, 1, 'disputeArrival', reason).expect(200);
  await act(admin, id, 2, 'resolve', reason).expect(200);
  await act(d.client, id, 3, 'start').expect(200);
  await act(d.client, id, 4, 'complete').expect(200);
  await act(a, id, 5, 'disputeCompletion', reason).expect(200);
  expect((await cases(id)).map((t) => t.reason)).toEqual(['arrival', 'completion']);
});
