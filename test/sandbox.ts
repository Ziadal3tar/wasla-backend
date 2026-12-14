import { randomBytes } from 'node:crypto';
import { Pool } from 'pg';
import dotenv from 'dotenv';
import { readFile } from 'node:fs/promises';
import argon2 from 'argon2';
dotenv.config({ quiet: true });

export async function sandbox(
  withLegacy = false,
  beforeFinance?: (pool: Pool) => Promise<void>,
  beforeDiscipline?: (pool: Pool) => Promise<void>,
  beforeKeyVersions?: (pool: Pool) => Promise<void>,
) {
  const url = new URL(process.env.DATABASE_URL!);
  if (!['localhost', '127.0.0.1'].includes(url.hostname) || process.env.NODE_ENV === 'production')
    throw Error('Local tests only');
  const root = new Pool({ connectionString: url.href });
  const database = 'wasla_test_' + randomBytes(10).toString('hex');
  await root.query('CREATE DATABASE ' + database + ' TEMPLATE template0');
  url.pathname = '/' + database;
  process.env.DATABASE_URL = url.href;
  process.env.NODE_ENV = 'test';
  const { pool } = await import('../src/db.js');
  async function close() {
    await pool.end();
    await root.query('DROP DATABASE ' + database);
    await root.end();
  }
  try {
    if ((await pool.query('SELECT current_database() AS db')).rows[0].db !== database)
      throw Error('Test database not selected');
    const legacy = { phone: '01598765432', password: crypto.randomUUID() };
    const { migrate } = await import('../src/migrations.js');
    if (withLegacy) {
      await migrate('001_accounts.sql');
      await pool.query(
        "INSERT INTO accounts(phone,name,password_hash,verification) VALUES($1,'قديم',$2,'verified')",
        [legacy.phone, await argon2.hash(legacy.password)],
      );
    }
    if (beforeFinance) {
      await migrate('005_execution.sql');
      await beforeFinance(pool);
    }
    if (beforeDiscipline) {
      await migrate('009_tickets.sql');
      await beforeDiscipline(pool);
    }
    if (beforeKeyVersions) {
      await migrate('015_identity.sql');
      await beforeKeyVersions(pool);
    }
    await migrate();
    if (beforeFinance) await migrate();
    await pool.query(await readFile('development.sql', 'utf8'));
    const { createApp } = await import('../src/app.js');
    const { hash } = await import('../src/security.js');
    const admin = { phone: '01599999999', password: crypto.randomUUID() };
    await pool.query(
      "INSERT INTO accounts(phone,name,password_hash,role,can_review) VALUES($1,'إدارة',$2,'admin',true)",
      [admin.phone, await hash(admin.password)],
    );
    return { pool, app: createApp(), admin, legacy, close };
  } catch (error) {
    await close();
    throw error;
  }
}
