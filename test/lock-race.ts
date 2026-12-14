import type request from 'supertest';
import type { Pool } from 'pg';
import { expect } from 'vitest';
import { setTimeout as delay } from 'node:timers/promises';
// Prove both HTTP handlers have reached independent PostgreSQL backends before releasing the blocker.
export async function race(
  pool: Pool,
  table: 'orders' | 'accounts' | 'tickets',
  id: string | number,
  requests: request.Test[],
  wait = 0,
  ordered = false,
) {
  const lock = await pool.connect();
  await lock.query('BEGIN');
  await lock.query('SELECT id FROM ' + table + ' WHERE id=$1 FOR UPDATE', [id]);
  // For deterministic winner tests, enqueue the second handler only once the first is blocked.
  const pending = ordered ? [Promise.resolve(requests[0])] : requests.map((r) => Promise.resolve(r));
  try {
    let waiting = 0;
    for (let i = 0; i < 100 && waiting < requests.length; i++) {
      if (ordered && waiting === pending.length) pending.push(Promise.resolve(requests[waiting]));
      await delay(15);
      waiting = Number(
        (
          await pool.query(
            "SELECT count(DISTINCT pid) n FROM pg_stat_activity WHERE datname=current_database() AND wait_event_type='Lock'",
          )
        ).rows[0].n,
      );
    }
    expect(waiting).toBe(requests.length);
    if (wait) await delay(wait);
  } finally {
    await lock.query('COMMIT');
    lock.release();
  }
  return Promise.all(pending);
}
