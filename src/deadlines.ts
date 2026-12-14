import { transaction } from './db.js';
import { notify, invalidate } from './communication.js';
import type { Server } from 'node:http';

// Only tests pass a clock. No browser input can advance the deadline.
export async function processDue(at?: Date) {
  return transaction(async (c, after) => {
    const { rows } = await c.query(
      `SELECT id,owner_id,driver_id,direct_driver_id,status,direct_state,scheduled_at FROM orders
 WHERE notice_due_at<=coalesce($1::timestamptz,statement_timestamp())
 ORDER BY notice_due_at,id LIMIT 32 FOR UPDATE SKIP LOCKED`,
      [at],
    );
    for (const o of rows) {
      const {
        rows: [{ future }],
      } = await c.query(
        `UPDATE orders SET notice_due_at=NULL WHERE id=$1
 RETURNING scheduled_at IS NULL OR scheduled_at>coalesce($2::timestamptz,clock_timestamp()) AS future`,
        [o.id, at],
      );
      if (!future) continue;
      if (o.status === 'assigned' && o.scheduled_at) {
        await notify(c, after, o.id, o.owner_id, 'customer', 'reminder', 0);
        await notify(c, after, o.id, o.driver_id, 'driver', 'reminder', 0);
      } else if (o.status === 'awaiting_offers' && ['waiting', 'offered'].includes(o.direct_state)) {
        invalidate(after, o.id, o.direct_driver_id, 'driver');
        await notify(
          c,
          after,
          o.id,
          o.owner_id,
          'customer',
          o.direct_state === 'waiting' ? 'replyExpired' : 'offerExpired',
          0,
        );
      }
    }
    return rows.length;
  });
}

export function startDeadlines(server: Server) {
  let stopped = false,
    timer: ReturnType<typeof setTimeout>;
  server.once('close', () => {
    stopped = true;
    clearTimeout(timer);
  });
  async function tick() {
    let full = false;
    try {
      full = (await processDue()) === 32;
    } catch {
      console.error('Notification deadline scan failed');
    }
    if (!stopped) timer = setTimeout(tick, full ? 10 : 1000).unref();
  }
  void tick();
}
