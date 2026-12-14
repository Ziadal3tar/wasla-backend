import { createHash, createCipheriv, createDecipheriv, randomBytes, ECDH } from 'node:crypto';
import type { Server } from 'node:http';
import { sendNotification, type PushSubscription, type RequestOptions } from 'web-push';
import { z } from 'zod';
import { pool, production, transaction, env } from './db.js';
import { events } from './communication.js';
import { authorized, sessionId, Failure } from './security.js';
import { readPushKeys } from './push-keys.js';
import type { Register } from './ticket-routes.js';

const digest = (s: string) => createHash('sha256').update(s).digest('hex');
const binding = (sid: string) => digest('push:' + sid);
const subject = process.env.VAPID_SUBJECT || (production ? '' : 'mailto:developer@wasla.invalid');
function configure() {
  const dir = process.env.WASLA_PUSH_DIR;
  if (!dir) return;
  try {
    if (!/^mailto:[^\s@]+@[^\s@]+$/.test(subject)) throw Error();
    return readPushKeys(dir);
  } catch {
    console.error('Push disabled. Check key directory and VAPID subject.');
    return;
  }
}
const config = configure();
const subscription = z.strictObject({
  endpoint: z
    .url({ protocol: /^https$/ })
    .max(2048)
    .refine((s) => {
      if (!URL.canParse(s)) return false;
      const u = new URL(s);
      return (
        !u.username &&
        !u.password &&
        !u.port &&
        !u.hash &&
        u.pathname.length > 1 &&
        /^(fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/.test(
          u.hostname,
        )
      );
    }),
  keys: z.strictObject({
    auth: z.string().regex(/^[\w-]{22}$/),
    p256dh: z
      .string()
      .regex(/^[\w-]{87}$/)
      .refine((value) => {
        try {
          return (
            ECDH.convertKey(Buffer.from(value, 'base64url'), 'prime256v1', undefined, 'base64url') === value
          );
        } catch {
          return false;
        }
      }),
  }),
});
function encrypt(data: PushSubscription, hash: string) {
  const iv = randomBytes(12),
    cipher = createCipheriv('aes-256-gcm', config!.key, iv);
  cipher.setAAD(Buffer.from(hash));
  return Buffer.concat([iv, cipher.update(JSON.stringify(data)), cipher.final(), cipher.getAuthTag()]);
}
function decrypt(data: Buffer, hash: string) {
  const cipher = createDecipheriv('aes-256-gcm', config!.key, data.subarray(0, 12));
  cipher.setAAD(Buffer.from(hash));
  cipher.setAuthTag(data.subarray(-16));
  return subscription.parse(
    JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString()),
  );
}

const bind = z.strictObject({ binding: z.string().length(64) });
const registerDevice = bind.extend({
  subscription,
  kinds: z.array(events).min(1).max(events.options.length),
});
const interaction = z.strictObject({ id: z.uuid(), action: z.enum(['show', 'open']) });
const ok = z.toJSONSchema(z.object({ ok: z.boolean() }));
export function pushRoutes(register: Register) {
  register(
    'push/config',
    'Session-bound device and public VAPID key. Null key disables registration.',
    null,
    z.toJSONSchema(
      z.object({
        binding: z.string(),
        publicKey: z.string().nullable(),
        kinds: z.array(events),
        endpointHash: z.string().nullable(),
      }),
    ),
    async (req) => {
      await authorized(req, 'customer');
      const sid = sessionId(req);
      const d = (
        await pool.query('SELECT endpoint_hash,kinds FROM push_devices WHERE session_digest=$1', [sid])
      ).rows[0];
      return {
        binding: binding(sid),
        publicKey: config?.publicKey ?? null,
        kinds: d?.kinds ?? [],
        endpointHash: d?.endpoint_hash ?? null,
      };
    },
  );
  register(
    'push/device',
    'Opt in this session or replace event preferences. HTTPS push services only.',
    registerDevice,
    ok,
    async (req) => {
      await authorized(req, 'customer');
      const sid = sessionId(req),
        data = registerDevice.parse(req.body);
      if (data.binding !== binding(sid)) throw new Failure(403, 'forbidden');
      if (!config) throw new Failure(503, 'unavailable');
      const hash = digest(data.subscription.endpoint);
      await transaction(async (c) => {
        const valid = await c.query('SELECT FROM sessions WHERE digest=$1 AND expires>now() FOR UPDATE', [
          sid,
        ]);
        if (!valid.rowCount) throw new Failure(401, 'expired');
        await c.query('SELECT pg_advisory_xact_lock(hashtextextended($1,17))', [hash]);
        await c.query(
          `DELETE FROM push_devices WHERE
          (session_digest=$1 AND endpoint_hash<>$2) OR (endpoint_hash=$2 AND session_digest<>$1)`,
          [sid, hash],
        );
        await c.query(
          `INSERT INTO push_devices(session_digest,endpoint_hash,encrypted,kinds)
          VALUES($1,$2,$3,$4) ON CONFLICT(session_digest) DO UPDATE SET encrypted=excluded.encrypted,kinds=excluded.kinds`,
          [sid, hash, encrypt(data.subscription, hash), [...new Set(data.kinds)]],
        );
        await c.query(
          `UPDATE push_jobs j SET status='skipped' FROM push_devices d, notifications n
          WHERE d.session_digest=$1 AND d.id=j.device_id AND n.id=j.notice_id
          AND j.status IN ('ready','sending') AND NOT n.event=ANY(d.kinds)`,
          [sid],
        );
      });
      return { ok: true };
    },
  );
  register(
    'push/disable',
    'Remove this session subscription and queued deliveries',
    bind,
    ok,
    async (req) => {
      await authorized(req, 'customer');
      const sid = sessionId(req);
      if (bind.parse(req.body).binding !== binding(sid)) throw new Failure(403, 'forbidden');
      await pool.query('DELETE FROM push_devices WHERE session_digest=$1', [sid]);
      return { ok: true };
    },
  );
  register(
    'push/delivery',
    'Service worker. Revalidate session and freshness before showing once or resolving click.',
    interaction,
    z.toJSONSchema(z.object({ path: z.string().nullable() })),
    async (req) => {
      await authorized(req, 'customer');
      const { id, action } = interaction.parse(req.body);
      return transaction(async (c) => {
        const row = (
          await c.query(
            `SELECT n.* FROM push_jobs j ${joins}
          WHERE j.id=$1 AND d.session_digest=$2 AND j.status IN ('sending','sent')
          AND ${allowed} AND (${action === 'show' ? 'j.displayed_at IS NULL AND ' + fresh : 'j.displayed_at IS NOT NULL'})
          FOR UPDATE OF j`,
            [id, sessionId(req)],
          )
        ).rows[0];
        if (!row) throw new Failure(404, 'unavailable');
        if (action === 'show') {
          // A provider timeout can race a real receipt. A claimed delivery must stay clickable.
          await c.query("UPDATE push_jobs SET displayed_at=now(),status='sent' WHERE id=$1", [id]);
          return { path: null };
        }
        await c.query('UPDATE notifications SET read_at=coalesce(read_at,now()) WHERE id=$1', [row.id]);
        const base = row.audience === 'driver' ? '/drive' : '';
        return {
          path:
            base +
            (row.violation_id
              ? '/violations?decision=' + row.violation_id
              : row.ticket_id
                ? '/support?ticket=' + row.ticket_id
                : '/orders/' + row.order_id),
        };
      });
    },
  );
}

const joins = `JOIN push_devices d ON d.id=j.device_id JOIN notifications n ON n.id=j.notice_id
 JOIN sessions s ON s.digest=d.session_digest AND s.account_id=n.recipient_id
 JOIN accounts a ON a.id=s.account_id LEFT JOIN orders o ON o.id=n.order_id`;
const allowed = `s.expires>now() AND NOT a.suspended AND a.role='customer' AND n.event=ANY(d.kinds)
 AND (n.audience='customer' OR a.driver_status='approved' OR n.ticket_id IS NOT NULL OR n.violation_id IS NOT NULL)`;
// The durable inbox keeps history. The external channel only announces still relevant events.
const fresh = `n.read_at IS NULL AND n.created_at>now()-interval '10 minutes' AND CASE
 WHEN n.event IN ('offer','offerChanged','declined','replyExpired','offerExpired','invitation') THEN
  o.status='awaiting_offers' AND (o.scheduled_at IS NULL OR o.scheduled_at>now()) AND CASE n.event
   WHEN 'invitation' THEN o.direct_state='waiting' AND o.reply_until>now() AND o.direct_driver_id=n.recipient_id
   WHEN 'replyExpired' THEN o.direct_state='waiting' AND o.reply_until<=now()
   WHEN 'declined' THEN o.direct_state='declined'
   WHEN 'offerExpired' THEN o.direct_state='offered' AND NOT EXISTS(SELECT FROM offers WHERE order_id=o.id AND status='active' AND expires_at>now())
   ELSE EXISTS(SELECT FROM offers WHERE order_id=o.id AND status='active' AND COALESCE(continued_notice,notice_source)=n.source_id AND expires_at>now()) END
 WHEN n.event='assigned' THEN o.status='assigned' AND (o.scheduled_at IS NULL OR o.scheduled_at>now())
 WHEN n.event='reminder' THEN o.status='assigned' AND o.scheduled_at>now()
 WHEN n.event='notChosen' THEN o.driver_id<>n.recipient_id AND o.status='assigned'
 WHEN n.event='cancelled' THEN o.status='cancelled'
 WHEN n.event='complete' THEN o.status='completed'
 WHEN n.event='message' THEN o.status='assigned' AND n.recipient_id IN (o.owner_id,o.driver_id)
 WHEN n.event IN ('arrive','propose','withdraw','approve','reject') THEN o.status='assigned' AND (o.execution->>'version')::int=n.source_id
 WHEN n.ticket_id IS NOT NULL THEN EXISTS(SELECT FROM tickets t WHERE t.id=n.ticket_id AND t.order_id=o.id
  AND CASE n.event WHEN 'caseQuestion' THEN t.status='waiting' AND t.reporter=n.recipient_id
   WHEN 'caseDecision' THEN t.status='decided' ELSE t.status='final' END)
 WHEN n.violation_id IS NOT NULL THEN EXISTS(SELECT FROM violations v WHERE v.id=n.violation_id AND v.target=n.recipient_id
   AND (n.event='violationReview')=EXISTS(SELECT FROM violation_reviews WHERE violation_id=v.id))
 ELSE false END`;

export async function visible(sid: string, ids: unknown) {
  if (
    !Array.isArray(ids) ||
    !ids.length ||
    ids.length > 50 ||
    !ids.every((id) => Number.isSafeInteger(id) && id > 0 && id <= 2147483647)
  )
    return;
  await pool.query(
    `UPDATE push_jobs j SET status='skipped' FROM push_devices d
    WHERE j.device_id=d.id AND d.session_digest=$1 AND j.notice_id=ANY($2::int[])
      AND j.status IN ('ready','sending') AND j.displayed_at IS NULL`,
    [sid, ids],
  );
}

type Gateway = (sub: PushSubscription, body: string, options: RequestOptions) => Promise<unknown>;
export async function processPush(send: Gateway = sendNotification) {
  if (!config || (env.NODE_ENV === 'test' && send === sendNotification)) return;
  const { rows } = await pool.query(`WITH batch AS (
    SELECT id FROM push_jobs WHERE status IN ('ready','sending') AND due_at<=now()
    ORDER BY due_at,id LIMIT 6 FOR UPDATE SKIP LOCKED)
    UPDATE push_jobs j SET status='sending',attempts=attempts+1,due_at=now()+interval '45 seconds'
    FROM batch WHERE j.id=batch.id RETURNING j.id,j.attempts`);
  const vapidDetails = { subject, publicKey: config.publicKey, privateKey: config.privateKey };
  await Promise.all(
    rows.map(async ({ id, attempts }) => {
      const row = (
        await pool.query(
          `SELECT d.id,d.encrypted,d.endpoint_hash FROM push_jobs j ${joins}
        WHERE j.id=$1 AND j.status='sending' AND j.attempts=$2 AND j.displayed_at IS NULL AND ${allowed} AND ${fresh}`,
          [id, attempts],
        )
      ).rows[0];
      let status = 'skipped';
      if (row && attempts <= 5) {
        try {
          await send(decrypt(row.encrypted, row.endpoint_hash), JSON.stringify({ delivery: id }), {
            TTL: 60,
            timeout: 8000,
            topic: id.replaceAll('-', ''),
            vapidDetails,
          });
          status = 'sent';
        } catch (e) {
          const code = (e as { statusCode?: number })?.statusCode;
          if (code === 404 || code === 410) {
            await pool.query('DELETE FROM push_devices WHERE id=$1', [row.id]);
            return;
          }
          status = attempts < 5 && (!code || code === 408 || code === 429 || code >= 500) ? 'ready' : 'dead';
        }
      }
      await pool.query(
        `UPDATE push_jobs SET status=$3, due_at=now()+make_interval(secs=>$4)
      WHERE id=$1 AND attempts=$2 AND status='sending'`,
        [id, attempts, status, 5 * 2 ** Math.min(5, attempts)],
      );
    }),
  );
}

export function startPush(server: Server, send?: Gateway) {
  if (!config || (env.NODE_ENV === 'test' && !send)) return;
  let busy = false;
  const timer = setInterval(async () => {
    if (busy) return;
    busy = true;
    try {
      await processPush(send);
    } catch {
      console.error('Push queue temporarily unavailable');
    } finally {
      busy = false;
    }
  }, 2000);
  timer.unref();
  server.once('close', () => clearInterval(timer));
}
