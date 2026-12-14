import { it, expect, vi } from 'vitest';
import { db, a, b, admin, post, get, register, order } from './offer-fixture.js';
import { mkdtempSync, rmSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import request from 'supertest';

it('binds session ids to the owner and cascades revocation', async () => {
  const m = await register(),
    other = request.agent(db.app);
  await post(other, 'auth/login', m.credentials).expect(200);
  const rows = (await get(m.client, 'security/devices')).body.rows;
  expect(rows).toHaveLength(2);
  const target = rows.find((s: any) => !s.current);
  expect(target.digest).toBeUndefined();
  await post(a, 'security/revoke', { id: target.id }).expect(200);
  await get(other, 'me').expect(200);
  await post(m.client, 'security/revoke', { id: target.id }).expect(200);
  await get(other, 'me').expect(401);
  await get(m.client, 'me').expect(200);
});
it('checks provider binding, disabled by default, no simulated provider in app', async () => {
  vi.stubEnv('PHONE_VERIFY_URL', undefined);
  try {
    await post(b, 'security/phone', {}).expect(503);
    vi.stubEnv('PHONE_VERIFY_URL', 'https://example.invalid');
    vi.stubEnv('PHONE_VERIFY_TOKEN', crypto.randomUUID());
    const subject = (await get(b, 'me')).body.id;
    const mock = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ subject, sent: true }))
      .mockResolvedValueOnce(Response.json({ subject: 'other', verified: true }))
      .mockResolvedValueOnce(Response.json({ subject, verified: true }));
    vi.stubGlobal('fetch', mock);
    await post(b, 'security/phone', {}).expect(200);
    const data = { code: '123456' };
    await post(b, 'security/phone', data).expect(400);
    expect((await get(b, 'me')).body.phoneVerified).toBe(false);
    await post(b, 'security/phone', data).expect(200);
    expect((await get(b, 'me')).body.phoneVerified).toBe(true);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
it('enrolls once, consumes a TOTP atomically and recovers without public reset', async () => {
  const { totp, provisionAdmin } = await import('../src/access.js');
  expect(totp(Buffer.from('12345678901234567890'), 1)).toBe('287082');
  const dir = mkdtempSync(join(tmpdir(), 'test-mfa-'));
  vi.stubEnv('WASLA_MFA_DIR', dir);
  try {
    const id = await provisionAdmin(db.admin.phone);
    await get(admin, 'me').expect(401);
    await post(admin, 'auth/login', db.admin).expect(403);
    const bits = Array.from(readFileSync(join(dir, id + '.totp'), 'ascii'), (x) =>
      'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567'.indexOf(x).toString(2).padStart(5, '0'),
    ).join('');
    const factor = totp(
      Buffer.from(bits.match(/.{8}/g)!.map((n) => parseInt(n, 2))),
      Math.floor(Date.now() / 30000),
    );
    const rs = await Promise.all(
      [admin, request.agent(db.app)].map((client) => post(client, 'auth/login', { ...db.admin, factor })),
    );
    expect(rs.map((r) => r.status).sort()).toEqual([200, 403]);
    await provisionAdmin(db.admin.phone, crypto.randomUUID());
    await post(admin, 'auth/login', db.admin).expect(401);
    expect(
      (
        await db.pool.query(
          "SELECT count(*)::int n FROM sessions s JOIN accounts a ON a.id=s.account_id WHERE role='admin'",
        )
      ).rows[0].n,
    ).toBe(0);
  } finally {
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  }
});

it('pages by exclusive ID, keeping ownership across pages and new inserts', async () => {
  const m = await register();
  const ids: number[] = [];
  for (let i = 0; i < 51; i++) ids.push(await order(m.client));
  const page = (await get(m.client, 'orders')).body;
  expect(page).toHaveLength(50);
  await order(m.client);
  const cursor = 'orders?before=' + page[49].id;
  const tail = (await get(m.client, cursor)).body;
  expect(tail.map((r: any) => r.id)).toEqual([ids[0]]);
  expect((await get(a, cursor)).body.some((r: any) => r.id === ids[0])).toBe(false);
  await get(m.client, 'orders?before=-1').expect(400);
}, 20000);

it('rejects non-operations metrics and persists phone attempt limits across clients', async () => {
  await get(a, 'security/metrics').expect(403);
  const m = await register();
  vi.stubEnv('PHONE_VERIFY_URL', 'https://example.invalid');
  vi.stubEnv('PHONE_VERIFY_TOKEN', crypto.randomUUID());
  vi.stubGlobal(
    'fetch',
    vi.fn(async () => Response.json({ subject: m.id, verified: false })),
  );
  try {
    const p = { code: '123456' };
    // Isolate the account budget from the earlier provider test's process-wide IP limiter.
    const { createApp } = await import('../src/app.js');
    const second = request.agent(createApp());
    await post(second, 'auth/login', m.credentials).expect(200);
    for (let i = 0; i < 5; i++) await post(i < 3 ? m.client : second, 'security/phone', p).expect(400);
    await post(second, 'security/phone', p).expect(429);
  } finally {
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  }
});
