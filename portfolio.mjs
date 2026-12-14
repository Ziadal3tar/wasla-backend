import dotenv from 'dotenv';
import pg from 'pg';
import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, existsSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { homedir } from 'node:os';
const config = dotenv.config({ quiet: true }).parsed;
const url = new URL(process.env.LOCAL_PG_URL || config?.DATABASE_URL);
if (!['localhost', '127.0.0.1'].includes(url.hostname)) throw Error('Local database only');
url.pathname = '/postgres';
const db = new pg.Client({ connectionString: url.href });
await db.connect();
if (!(await db.query("select 1 from pg_database where datname='wasla_portfolio'")).rowCount)
  await db.query('create database wasla_portfolio');
await db.end();
url.pathname = '/wasla_portfolio';
const dir = join(homedir(), '.wasla-portfolio');
mkdirSync(dir, { recursive: true, mode: 0o700 });
const key = join(dir, 'identity');
if (!existsSync(key)) writeFileSync(key, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
Object.assign(process.env, {
  DATABASE_URL: url.href,
  NODE_ENV: 'development',
  PORTFOLIO_MODE: 'true',
  ORIGIN: 'http://127.0.0.1:4207',
  PORT: '4207',
  IDENTITY_KEY: readFileSync(key, 'utf8'),
  WASLA_KEY_DIR: '',
  WASLA_PUSH_DIR: '',
  SERVE_BUILD: '1',
  BIND_ALL: '0',
});
if (process.argv.includes('--seed')) {
  const { initialize } = await import('./dist/portfolio.js');
  await initialize();
  await (await import('./dist/db.js')).pool.end();
} else await import('./dist/server.js');
