import { test, expect } from 'vitest';
import request from 'supertest';
import { Pool } from 'pg';
import { createHash, randomBytes } from 'node:crypto';
import dotenv from 'dotenv';
dotenv.config({ quiet: true });
test('13 expired tour schemas cannot exhaust the login transaction or block active visitors', async () => {
  const url = new URL(process.env.DATABASE_URL!);
  if (!['127.0.0.1', 'localhost'].includes(url.hostname) || process.env.NODE_ENV === 'production')
    throw Error('Loopback tests only');
  const root = new Pool({ connectionString: url.href });
  const db = 'wasla_portfolio_test_' + randomBytes(10).toString('hex');
  await root.query('create database ' + db + ' template template0');
  url.pathname = '/' + db;
  url.hostname = '127.0.0.1';
  Object.assign(process.env, {
    NODE_ENV: 'test',
    DATABASE_URL: url.href,
    PORTFOLIO_MODE: 'true',
    ORIGIN: 'http://127.0.0.1:4200',
  });
  const { raw, tour } = await import('../src/db.js');
  try {
    const { initialize, cleanupExpired } = await import('../src/portfolio.js');
    const { migrateFreshTour, migrate } = await import('../src/migrations.js');
    const { createApp } = await import('../src/app.js');
    const { visitors } = await import('../src/portfolio-seed.js');
    await initialize();
    const expired: string[] = [];
    for (let i = 0; i < 13; i++) {
      const name = 'tour_' + randomBytes(16).toString('hex');
      await raw.query('create schema ' + name);
      await tour.run(name, migrateFreshTour);
      if (i === 0) await tour.run(name, () => migrate()); // identical migration checksums
      await raw.query("insert into portfolio_tours values($1,$1,now()-interval '1 day')", [name]);
      expired.push(name);
    }
    const app = createApp();
    const login = (i: number) => {
      const { phone, password } = visitors[i];
      return request(app)
        .post('/api/auth/login')
        .set('Origin', process.env.ORIGIN!)
        .send({ phone, password })
        .expect(200);
    };
    const [a, b] = await Promise.all([login(0), login(0)]);
    expect(a.body.id).not.toEqual(b.body.id);
    for (let i = 0; i < 60; i++) {
      const removed = await cleanupExpired();
      expect(removed).toBeLessThanOrEqual(4);
      if (!(await raw.query('select 1 from pg_namespace where nspname=any($1)', [expired])).rowCount) break;
      if (!removed) await new Promise((r) => setTimeout(r, 100));
    }
    expect((await raw.query('select 1 from pg_namespace where nspname=any($1)', [expired])).rowCount).toBe(0);
    expect((await raw.query('select 1 from portfolio_tours')).rowCount).toBe(2);
    for (const visitor of [a, b]) {
      const cookies = visitor.headers['set-cookie'];
      const me = await request(app).get('/api/me').set('Cookie', cookies).expect(200);
      expect(me.body.id).toBe(visitor.body.id);
    }
    // A still-active browser may hold a lease from just before free-form places shipped.
    const legacy = 'tour_' + randomBytes(16).toString('hex');
    const token = randomBytes(32).toString('hex');
    await raw.query('create schema ' + legacy);
    await tour.run(legacy, () => migrate('021_inbox.sql'));
    await raw.query("insert into portfolio_tours values ($1,$2,now()+interval '5 minutes')", [
      legacy, createHash('sha256').update(token).digest('hex'),
    ]);
    await raw.query(`insert into ${legacy}.regions(name,enabled) values('النطاق',true);
    insert into ${legacy}.villages(id,name,name_key,area,enabled,restricted)
      values(gen_random_uuid(),'القرية','القرية','النطاق',true,false);
    insert into ${legacy}.accounts(phone,name,password_hash) values('01000000001','عميل','unused');
    insert into ${legacy}.saved_addresses(owner_id,village_id,label,street,landmark)
      select a.id,v.id,'البيت','شارع','علامة' from ${legacy}.accounts a cross join ${legacy}.villages v`);
    const read=()=>request(app).get('/api/coverage').set('Cookie','wasla_space='+token).expect(200);
    await Promise.all([read(),read()]);
    expect((await raw.query(`select label,custom_place from ${legacy}.saved_addresses`)).rows)
      .toEqual([{label:'البيت',custom_place:null}]);
    expect((await raw.query(`select * from ${legacy}.public_declines`)).rowCount).toBe(0);
  } finally {
    await raw.end();
    await root.query('drop database ' + db);
    await root.end();
  }
}, 60000);
