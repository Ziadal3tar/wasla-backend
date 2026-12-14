import { z } from 'zod';
import { pool, transaction } from './db.js';
import { Failure } from './security.js';
import { reviewer } from './tickets.js';
import { pageSize } from './communication.js';

export const purpose = z.enum(['verify_incident', 'check_agreement', 'verify_delivery', 'review_appeal']);
export const auditQuery = z.strictObject({ purpose, version: z.coerce.number().int().nonnegative() });
const resource = z.enum(['record', 'evidence', 'messages', 'image']);
export async function ownFile(actor: string, id: number, file: number) {
  const r = await pool.query(
    'SELECT jpeg FROM ticket_files f JOIN tickets t ON f.ticket_id=t.id WHERE f.id=$1 AND t.id=$2 AND t.reporter=$3',
    [file, id, actor],
  );
  if (!r.rowCount) throw new Failure(404, 'missing');
  return r.rows[0].jpeg as Buffer;
}

export function inspect(
  actor: string,
  digest: string,
  id: number,
  order: number,
  kind: z.infer<typeof resource>,
  query: z.infer<typeof auditQuery>,
  item?: number,
) {
  return transaction(async (c) => {
    // Hold both grants until the audit transaction commits. No stream or browser response inside this callback.
    const ticket = (
      await c.query(
        `SELECT details FROM tickets WHERE id=$1 AND order_id=$2 AND version=$3 AND status IN ('open','waiting','appealed') FOR SHARE`,
        [id, order, query.version],
      )
    ).rows[0];
    if (!ticket) throw new Failure(404, 'missing');
    await reviewer(c, actor);
    const session = await c.query(
      'SELECT FROM sessions WHERE digest=$1 AND account_id=$2 AND expires>clock_timestamp() FOR SHARE',
      [digest, actor],
    );
    if (!session.rowCount) throw new Failure(401, 'expired');
    await c.query(
      `INSERT INTO ticket_access(actor,ticket_id,order_id,resource,resource_id,purpose) VALUES($1,$2,$3,$4,$5,$6)`,
      [actor, id, order, kind, item, query.purpose],
    );
    if (kind === 'record') {
      const events = await c.query(
        `SELECT e.kind,e.body,e.internal_note AS note,e.happened_at AS at,
          CASE e.actor WHEN o.driver_id THEN 'driver' WHEN o.owner_id THEN 'customer' ELSE 'admin' END AS author
          FROM ticket_events e JOIN tickets t ON t.id=e.ticket_id JOIN orders o ON o.id=t.order_id
          WHERE e.ticket_id=$1 ORDER BY e.version`,
        [id],
      );
      const files = await c.query('SELECT id FROM ticket_files WHERE ticket_id=$1 ORDER BY id', [id]);
      return { details: ticket.details, history: events.rows, files: files.rows.map((r) => r.id) };
    }
    if (kind === 'messages') {
      const r = await c.query(
        `SELECT m.id,m.body AS text,m.attachment,m.created_at AS "createdAt",CASE WHEN m.sender_id=o.owner_id THEN 'customer' ELSE 'driver' END AS sender
 FROM order_messages m JOIN orders o ON m.order_id=o.id WHERE m.order_id=$1 AND ($2::int IS NULL OR m.id<$2) ORDER BY m.id DESC LIMIT $3`,
        [order, item, pageSize + 1],
      );
      return { rows: r.rows.slice(0, pageSize).reverse(), more: r.rows.length > pageSize };
    }
    const binary =
      kind === 'evidence'
        ? await c.query('SELECT jpeg FROM ticket_files WHERE id=$1 AND ticket_id=$2', [item, id])
        : await c.query('SELECT jpeg FROM order_messages WHERE id=$1 AND order_id=$2 AND jpeg IS NOT NULL', [
            item,
            order,
          ]);
    if (!binary.rowCount) throw new Failure(404, 'missing');
    return binary.rows[0].jpeg as Buffer;
  });
}
