import { readFile } from 'node:fs/promises';
import { pool, env } from './db.js';
if (
  env.NODE_ENV !== 'development' ||
  !['127.0.0.1', 'localhost'].includes(new URL(env.DATABASE_URL).hostname)
)
  throw Error('Local development only');
try {
  await pool.query(await readFile('development.sql', 'utf8'));
} finally {
  await pool.end();
}
