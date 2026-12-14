import {verify} from './identity-fixture.js';
import { beforeEach, beforeAll, afterAll, it, expect } from 'vitest';
import request from 'supertest';
import { sandbox } from './sandbox.js';
let db: Awaited<ReturnType<typeof sandbox>>;
beforeAll(async () => {
  db = await sandbox(true);
});
// Each case gets independent in-memory limits, with real shared PostgreSQL constraints.
beforeEach(async () => {
  db.app = (await import('../src/app.js')).createApp();
});
afterAll(async () => {
  await db?.close();
});
const mobile = '01012345678';
const credentials = { phone: mobile, password: crypto.randomUUID() };
const post = (client: ReturnType<typeof request.agent>, path: string, data: object) =>
  client
    .post('/api/' + path)
    .set('Origin', process.env.ORIGIN!)
    .send(data);
const agent = () => request.agent(db.app);
async function signup(phone: string) {
  const a = agent();
  const result = await post(a, 'auth/register', { ...credentials, phone, name: 'وصلة' }).expect(200);
  return { a, user: result.body };
}
it('normalizes Egyptian numbers and rejects invalid prefixes', async () => {
  const { phone } = await import('../src/security.js');
  expect(phone.parse('٠١٠-١٢٣٤٥٦٧٨')).toBe(mobile);
  expect(phone.safeParse('01312345678').success).toBe(false);
});
it('requires trusted origin, strict input and no admin claims', async () => {
  const a = agent();
  await a.post('/api/auth/login').send(credentials).expect(403);
  await post(a, 'auth/register', { ...credentials, name: 'x', role: 'admin' }).expect(400);
  await post(a, 'auth/login', credentials).expect(401);
  await a.get('/api/admin/accounts').expect(401);
  await a.get('/api/health/ready').expect(200);
  const paths = (await a.get('/api/openapi.json')).body.paths;
  expect(paths['/api/auth/code']).toBeUndefined();
  expect(
    paths['/api/auth/register'].post.requestBody.content['application/json'].schema.required.sort(),
  ).toEqual(['password', 'phone']);
  expect(paths['/api/recovery-code'].post.security).toEqual([{ session: [] }]);
  await post(a, 'auth/register', { ...credentials, phoneVerified: true }).expect(400);
});
it('creates exactly one account for concurrent local and international signups', async () => {
  const results = await Promise.all(
    [mobile, '+20' + mobile.slice(1)].map((phone) =>
      post(agent(), 'auth/register', { ...credentials, phone }),
    ),
  );
  expect(results.map((r) => r.status).sort()).toEqual([200, 409]);
  const stored = await db.pool.query(
    'SELECT phone,phone_verified,verification,role,recovery_hash FROM accounts WHERE phone=$1',
    [mobile],
  );
  expect(stored.rowCount).toBe(1);
  const row = stored.rows[0];
  expect(row.phone).toBe(mobile);
  expect(row.phone_verified).toBe(false);
  expect(row.verification).toBe('unverified');
  expect(row.role).toBe('customer');
  const raw = results.find((r) => r.status === 200)!.body.recoveryCode;
  const { createHash } = await import('node:crypto');
  expect(
    row.recovery_hash === createHash('sha256').update(raw.replaceAll('-', '').toLowerCase()).digest('hex'),
  ).toBe(true);
});
it('limits failed resets across normalized phone formats', async () => {
  const a = agent();
  for (let i = 0; i < 5; i++)
    await post(a, 'auth/reset', { ...credentials, code: crypto.randomUUID() }).expect(400);
  await post(a, 'auth/reset', {
    ...credentials,
    phone: '0020' + mobile.slice(1),
    code: crypto.randomUUID(),
  }).expect(429);
});
it('preserves a pre-migration identity and requires a real session and password for recovery issuance', async () => {
  const a = agent();
  await post(a, 'recovery-code', { password: db.legacy.password }).expect(401);
  const user = (await post(a, 'auth/login', db.legacy).expect(200)).body;
  expect(user.phoneVerified).toBe(false);
  expect(user.verification).toBe('unverified');
  expect((await db.pool.query("SELECT verification FROM accounts WHERE id=$1",[user.id])).rows[0].verification).toBe('verified');
  expect(user.name).toBe('قديم');
  expect(
    (await db.pool.query('SELECT recovery_hash IS NULL as missing FROM accounts WHERE id=$1', [user.id]))
      .rows[0].missing,
  ).toBe(true);
  await post(a, 'recovery-code', { password: crypto.randomUUID() }).expect(400);
  const issue = async () =>
    (await post(a, 'recovery-code', { password: db.legacy.password }).expect(200)).body.recoveryCode;
  const old = await issue(),
    code = await issue();
  await post(agent(), 'auth/reset', { ...db.legacy, code: old }).expect(400);
  await post(agent(), 'auth/reset', { ...db.legacy, code, password: crypto.randomUUID() }).expect(200);
  await a.get('/api/me').expect(401);
});
it('rejects wrong and reused codes, rotates on success, never returns secrets from me', async () => {
  const phone = '01112340000',
    { a, user } = await signup(phone);
  const me = (await a.get('/api/me').expect(200)).body;
  expect(['password_hash', 'recovery_hash', 'recoveryCode'].some((k) => k in me)).toBe(false);
  const data = { phone, password: crypto.randomUUID(), code: user.recoveryCode };
  await post(agent(), 'auth/reset', { ...data, code: crypto.randomUUID() }).expect(400);
  await a.get('/api/me').expect(200);
  const next = (await post(agent(), 'auth/reset', data).expect(200)).body.recoveryCode;
  expect(Boolean(next && next !== data.code)).toBe(true);
  await post(agent(), 'auth/reset', data).expect(400);
  await post(agent(), 'auth/reset', { ...data, code: next, password: crypto.randomUUID() }).expect(200);
});
it('serializes reset, revokes both sessions, supports logout and expiry', async () => {
  const phone = '01112345678',
    { a, user } = await signup(phone),
    b = agent();
  const response = await post(b, 'auth/login', { ...credentials, phone }).expect(200);
  expect(response.headers['set-cookie'][0].includes('HttpOnly')).toBe(true);
  expect('recoveryCode' in response.body).toBe(false);
  const inputs = [a, b].map(() => ({ phone, password: crypto.randomUUID(), code: user.recoveryCode }));
  const results = await Promise.all([a, b].map((c, i) => post(c, 'auth/reset', inputs[i])));
  expect(results.map((r) => r.status).sort()).toEqual([200, 400]);
  for (const c of [a, b]) await c.get('/api/me').expect(401);
  await post(a, 'auth/login', { ...credentials, phone }).expect(401);
  const next = { phone, password: inputs[results.findIndex((r) => r.status === 200)].password };
  await post(a, 'auth/login', next).expect(200);
  await post(a, 'logout', {}).expect(200);
  await a.get('/api/me').expect(401);
  await post(b, 'auth/login', next).expect(200);
  await db.pool.query('UPDATE sessions SET expires=now() WHERE account_id=$1', [user.id]);
  await b.get('/api/me').expect(401);
});
it('checks driver approval, stale decisions, edits, verification and suspension', async () => {
  const { a, user } = await signup('01212345678'),
    admin = agent();
  await post(admin, 'auth/login', db.admin).expect(200);
  await a.get('/api/admin/accounts').expect(403);
  const profile = {
    name: 'أحمد',
    village: 'المعادي',
    vehicle: 'سيارة',
    services: ['ride'],
    payments: ['cash'],
    document: true,
  };
  await post(a, 'driver/apply', { ...profile, status: 'approved' }).expect(400);
  await post(a, 'driver/apply', profile).expect(200);
  await post(a, 'driver/apply', profile).expect(409);
  await a.get('/api/driver/me').expect(403);
  const review = (version: number, status: string, kind = 'driver') =>
    post(admin, 'admin/decision', { id: user.id, version, kind, status, reason: 'مراجعة' });
  const race = await Promise.all([review(1, 'approved'), review(1, 'approved')]);
  expect(race.map((r) => r.status).sort()).toEqual([200, 409]);
  await a.get('/api/driver/me').expect(200);
  await post(a, 'driver/apply', { ...profile, vehicle: 'تعديل' }).expect(200);
  expect((await a.get('/api/me')).body.driver.vehicle).toBe(profile.vehicle);
  await review(3, 'rejected', 'change').expect(200);
  await post(a, 'verification', {}).expect(404);
  await review(4, 'verified', 'verification').expect(400);
  await verify(db.pool,a,admin);
  expect((await a.get('/api/me')).body.phoneVerified).toBe(false);
  await review(4, 'suspended').expect(200);
  await a.get('/api/driver/me').expect(403);
  await a.get('/api/me').expect(200);
  await review(5, 'suspended', 'account').expect(200);
  await a.get('/api/me').expect(401);
  await post(a, 'auth/login', { ...credentials, phone: user.phone }).expect(401);
  expect(
    (await db.pool.query('SELECT count(*) FROM decisions WHERE target=$1', [user.id])).rows[0].count,
  ).toBe('4');
});

it('allows resubmission after rejection and only applies accepted edits', async () => {
  const { a, user } = await signup('01512345678'),
    admin = agent();
  await post(admin, 'auth/login', db.admin).expect(200);
  const profile = {
    name: 'وصلة',
    village: 'المعادي',
    vehicle: 'سيارة',
    services: ['ride'],
    payments: ['cash'],
    document: true,
  };
  const review = (version: number, status: string, kind = 'driver') =>
    post(admin, 'admin/decision', { id: user.id, version, kind, status, reason: 'قرار' });
  await post(a, 'driver/apply', profile).expect(200);
  await review(1, 'reviewing').expect(200);
  await review(2, 'rejected').expect(200);
  await review(3, 'approved').expect(409);
  await post(a, 'driver/apply', profile).expect(200);
  await review(4, 'approved').expect(200);
  await post(a, 'driver/apply', { ...profile, village: 'الدقي' }).expect(200);
  await post(a, 'driver/apply', profile).expect(409);
  await review(6, 'approved', 'change').expect(200);
  expect((await a.get('/api/driver/me')).body.village).toBe('الدقي');
});
it('keeps admin credentials outside customer recovery', async () => {
  const a = agent(),
    phone = db.admin.phone;
  await post(a, 'auth/code', { phone, purpose: 'reset' }).expect(404);
  await post(a, 'auth/reset', { ...credentials, phone, code: crypto.randomUUID() }).expect(400);
  await post(a, 'auth/login', db.admin).expect(200);
  await post(a, 'recovery-code', { password: db.admin.password }).expect(403);
  await post(a, 'name', { name: 'تعديل' }).expect(403);
});

it('cannot create a stale session after password verification races with a reset', async () => {
  const phone = '01098760001';
  const { user } = await signup(phone);
  const { login, start } = await import('../src/security.js');
  const { transaction } = await import('../src/db.js');
  const checked = await login(phone, credentials.password);
  await post(agent(), 'auth/reset', { phone, password: crypto.randomUUID(), code: user.recoveryCode }).expect(
    200,
  );
  const blocked = await transaction((c) => start(c, checked.id, '', checked.password_hash)).then(
    () => false,
    (e) => e.status === 401,
  );
  expect(blocked).toBe(true);
  expect(
    (await db.pool.query('SELECT count(*) FROM sessions WHERE account_id=$1', [user.id])).rows[0].count,
  ).toBe('0');
});
