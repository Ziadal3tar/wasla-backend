import { AsyncLocalStorage } from 'node:async_hooks';
import dotenv from 'dotenv';
import { z } from 'zod';
import { Pool, type PoolClient } from 'pg';
dotenv.config({ quiet: true });
const schema = z.object({
  NODE_ENV: z.enum(['development', 'test', 'production']),
  BOOKING_REMINDER_SECONDS: z.coerce.number().int().min(1).max(86400).default(1800),
  CASE_APPEAL_HOURS: z.coerce.number().int().min(1).max(720).default(48),
  RATING_MIN_REVIEWERS: z.coerce.number().int().min(2).max(100).default(3),
  PORT: z.coerce.number().int().min(1).max(65535).default(3000),
  DATABASE_URL: z.url({ protocol: /^postgres(ql)?$/ }),
  ORIGIN: z.url({ protocol: /^https?$/ }).refine((v) => new URL(v).origin === v),
});
const parsed = schema.safeParse(process.env);
if (!parsed.success)
  throw Error('Check configuration: ' + parsed.error.issues.map((i) => i.path.join('.')).join(', '));
export const env = parsed.data;
export const production = env.NODE_ENV === 'production';
if (production && !env.ORIGIN.startsWith('https://')) throw Error('HTTPS origin required');
export const portfolio = process.env.PORTFOLIO_MODE === 'true';
if (portfolio) {
  const url = new URL(env.DATABASE_URL);
  if (
    (url.pathname !== '/wasla_portfolio' &&
      !(
        env.NODE_ENV === 'test' &&
        url.hostname === '127.0.0.1' &&
        /^\/wasla_portfolio_test_[a-f0-9]{20}$/.test(url.pathname)
      )) ||
    (production && url.searchParams.get('sslmode') !== 'verify-full')
  )
    throw Error('Isolated portfolio database required');
}
export const tour = new AsyncLocalStorage<string>();
export const raw = new Pool({
  connectionString: env.DATABASE_URL,
  max: portfolio ? 4 : 10,
  connectionTimeoutMillis: portfolio ? 10000 : 3000,
  statement_timeout: 5000,
});
export const pool: Pool = portfolio
  ? new Proxy(raw, {
      get(target, key) {
        if (key === 'query' && tour.getStore())
          return (...args: [string, unknown[]?]) => transaction((c) => c.query(...args));
        const v = Reflect.get(target, key);
        return typeof v === 'function' ? v.bind(target) : v;
      },
    })
  : raw;
raw.on('error', () => console.error('Database connection lost'));
export type AfterCommit = (effect: () => void) => void;
export async function transaction<T>(work: (c: PoolClient, afterCommit: AfterCommit) => Promise<T>) {
  const effects: Array<() => void> = [];
  const c = await pool.connect();
  try {
    await c.query('BEGIN');
    const schema = tour.getStore();
    if (portfolio && schema) {
      if (!/^tour_[a-f0-9]{32}$/.test(schema)) throw Error('Invalid tour');
      await c.query('SET LOCAL search_path TO ' + schema);
    }
    const result = await work(c, (effect) => effects.push(effect));
    await c.query('COMMIT');
    // Only best-effort live hints. The durable inbox is written before commit.
    for (const effect of effects)
      try {
        effect();
      } catch {
        console.error('Live update failed');
      }
    return result;
  } catch (e) {
    await c.query('ROLLBACK');
    throw e;
  } finally {
    c.release();
  }
}
