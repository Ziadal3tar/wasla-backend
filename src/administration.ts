import { z } from 'zod';
import { pool, transaction } from './db.js';
import { authorized, Failure } from './security.js';
import type { Register } from './ticket-routes.js';
import { orderId } from './orders.js';

const text = (max: number) => z.string().trim().min(1).max(max);
const content = z.strictObject({
  contact: text(160),
  supportHours: text(160),
  faq: text(2000),
  policies: text(1800),
});
const published = z.strictObject({ version: z.int().nonnegative(), content });
const change = published.extend({ reason: text(300) });
const initial = {
  version: 0,
  content: {
    contact: 'سجّل شكوى من تفاصيل الطلب لمتابعتها مع الإدارة.',
    supportHours: 'المراجعة يدوية من غير ساعات استجابة مضمونة.',
    faq: 'إزاي أتابع طلبي؟ افتح طلباتي واختار رقم الطلب لمراجعة حالته. البلاغ أثناء الخدمة له أولوية في المراجعة.',
    policies:
      'الدفع مباشرة بين العميل والسائق. راجع تفاصيل الطلب والسعر قبل اختيار العرض. استخدم بيانات اصطناعية في المعاينة المحلية.',
  },
};
const latest = 'SELECT version,content FROM help_revisions ORDER BY version DESC LIMIT 1';
const query = z.strictObject({
  q: z.string().trim().max(100).default(''),
  period: z.enum(['today', 'week', 'all']).default('all'),
  offset: z.coerce.number().int().min(0).max(2147483647).default(0),
});
const entry = z.object({
  actor: z.string(),
  at: z.iso.datetime(),
  action: z.string(),
  target: z.string(),
  reason: z.string().nullable(),
  result: z.string().nullable(),
});
// Read existing records under the permission of the source. Never project evidence, contact data or internal notes.
const history = `WITH history(kind,key,actor,at,action,target,reason,result) AS (
 SELECT 'security',id::text,account_id,happened_at,'أمان الإدارة',account_id::text,NULL,action FROM access_events WHERE $1
 UNION ALL SELECT 'account',id::text,actor,created,'قرار حساب',target::text,reason,action FROM decisions WHERE $1
 UNION ALL SELECT 'coverage',version::text,actor,created_at,'نطاق الخدمة والإعدادات',version::text,change->>'reason',change->>'kind' FROM coverage_changes WHERE $1
 UNION ALL SELECT 'help',version::text,actor,created_at,'نشر المساعدة',version::text,reason,'نشر' FROM help_revisions WHERE $1
 UNION ALL SELECT 'trust',version::text,actor,changed_at,'المشاركة وشارات الثقة',version::text,null,'تحديث' FROM trust_policy WHERE $1
 UNION ALL SELECT 'execution',order_id||':'||version,actor_id,happened_at,'تنفيذ طلب',order_id::text,NULL,phase FROM order_events WHERE actor='admin' AND $1
 UNION ALL SELECT 'payment',settlement_id::text,actor,decided_at,'تسوية',settlement_id::text,reason,CASE WHEN approved THEN 'اعتماد' ELSE 'رفض' END FROM settlement_decisions WHERE $2
 UNION ALL SELECT 'correction',id::text,actor,posted_at,'تصحيح مالي',id::text,reason,'قيد تصحيح' FROM finance_corrections WHERE $2
 UNION ALL SELECT 'collection',id::text,actor,created_at,'وسيلة التحصيل',id::text,NULL,'تحديث' FROM collection_methods WHERE $2
 UNION ALL SELECT 'ticket',id::text,actor,happened_at,'مراجعة شكوى',ticket_id::text,NULL,kind FROM ticket_events WHERE $3
 UNION ALL SELECT 'access',id::text,actor,accessed_at,'اطلاع داخل شكوى',ticket_id::text,purpose,resource FROM ticket_access WHERE $3
 UNION ALL SELECT 'effect',decision_id::text,actor,applied_at,'تنفيذ قرار شكوى',decision_id::text,NULL,'تنفيذ' FROM ticket_effects WHERE $3
 UNION ALL SELECT 'policy',version::text,actor,issued_at,'سياسة المخالفات',version::text,reason,'تحديث' FROM discipline_policies WHERE $1 AND $3
 UNION ALL SELECT 'violation',id::text,actor,starts_at,'مراجعة واقعة',id::text,reason,outcome FROM violations WHERE $1 AND $3
 UNION ALL SELECT 'appeal',violation_id::text,actor,reviewed_at,'اعتراض مخالفة',violation_id::text,reason,outcome FROM violation_reviews WHERE $1 AND $3
 UNION ALL SELECT 'safety',violation_id::text,actor,reviewed_at,'مراجعة سلامة',violation_id::text,reason,'مراجعة' FROM safety_reviews WHERE $1 AND $3
 UNION ALL SELECT 'identity',id::text,actor,happened_at,'مراجعة مستند',document_id::text,NULL,action FROM identity_audit WHERE $4
)
SELECT a.name AS actor,h.at,h.action,h.target,h.reason,h.result FROM history h JOIN accounts a ON a.id=h.actor AND a.role='admin'
 WHERE ($5='all' OR (h.at AT TIME ZONE 'Africa/Cairo')::date BETWEEN
 (now() AT TIME ZONE 'Africa/Cairo')::date - CASE WHEN $5='week' THEN 6 ELSE 0 END AND (now() AT TIME ZONE 'Africa/Cairo')::date)
 AND strpos(lower(concat_ws(' ',a.name,h.action,h.target,h.reason,h.result)),lower($6))>0
 ORDER BY h.at DESC,h.kind,h.key DESC LIMIT 21 OFFSET $7`;
export function administration(register: Register) {
  register(
    'help',
    'Current public help. No editor or publication reason.',
    null,
    z.toJSONSchema(published),
    async () => (await pool.query(latest)).rows[0] ?? initial,
  );
  register(
    'admin/help',
    'Operations only. Publish reviewed help with expected version. 409 on stale version.',
    change,
    z.toJSONSchema(published),
    async (req) => {
      const actor = await authorized(req, 'admin', 'can_manage_accounts');
      const data = change.parse(req.body);
      return transaction(async (c) => {
        await c.query('SELECT pg_advisory_xact_lock(734018)');
        const current = (await c.query(latest)).rows[0] ?? initial;
        if (current.version !== data.version) throw new Failure(409, 'stale');
        if (Object.entries(data.content).every(([k, v]) => current.content[k] === v))
          throw new Failure(400, 'input');
        return (
          await c.query(
            'INSERT INTO help_revisions(version,actor,reason,content) VALUES ($1,$2,$3,$4) RETURNING version,content',
            [current.version + 1, actor.id, data.reason, data.content],
          )
        ).rows[0];
      });
    },
  );
  register(
    'admin/audit',
    'Read only the decision metadata allowed for this admin. Cairo calendar days, 20 rows per page.',
    null,
    z.toJSONSchema(z.object({ rows: z.array(entry), more: z.boolean() })),
    async (req) => {
      const p = (await authorized(req, 'admin')).permissions;
      if (!p || !Object.values(p).some(Boolean)) throw new Failure(403, 'forbidden');
      const { period, offset, q } = query.parse(req.query);
      const { rows } = await pool.query(history, [
        p.operations,
        p.finance,
        p.review,
        p.identity,
        period,
        q,
        offset,
      ]);
      return { rows: rows.slice(0, 20), more: rows.length > 20 };
    },
    Object.entries(query.shape).map(([name, s]) => ({
      name,
      in: 'query',
      schema: z.toJSONSchema(s, { io: 'input' }),
    })),
  );
  register(
    'admin/orders/:id/offers',
    'Operations only. Offer history for one order, including expired and replaced offers.',
    null,
    z.toJSONSchema(
      z.array(
        z.object({
          name: z.string(),
          price: z.int(),
          eta: z.int(),
          issued: z.iso.datetime(),
          state: z.enum(['selected', 'active', 'expired', 'closed', 'replaced']),
        }),
      ),
    ),
    async (req) => {
      await authorized(req, 'admin', 'can_manage_accounts');
      return (
        await pool.query(
          `SELECT coalesce(a.profile->>'name',a.name) AS name, q.price_piasters AS price,q.eta,q.issued_at AS issued,
    CASE WHEN q.status='active' AND q.expires_at<=now() THEN 'expired' ELSE q.status END AS state
    FROM offers q JOIN accounts a ON q.driver_id=a.id WHERE q.order_id=$1 ORDER BY q.issued_at,q.id`,
          [orderId.parse(req.params.id)],
        )
      ).rows;
    },
    [{ name: 'id', in: 'path', required: true, schema: { type: 'integer', minimum: 1 } }],
  );
}
