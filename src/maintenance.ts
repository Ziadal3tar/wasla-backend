import 'dotenv/config';
import { scheduled } from './schedule.js';
import { Client } from 'pg';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
const interval = Number(process.env.BACKUP_INTERVAL_MINUTES) * 60000;
const store = {
  url: process.env.DATABASE_URL!,
  keys: process.env.WASLA_KEY_DIR!,
  backups: process.env.WASLA_BACKUP_DIR!,
};
async function tick() {
  try {
    console.log('backup', await scheduled(store, interval, process.env.BACKUP_MIRROR_DIR));
  } catch {
    console.error('backup failed');
    process.exitCode = 1;
  }
}
try {
  switch (process.argv[2]) {
    case 'retention': {
      if (!store.url) throw Error();
      const client = new Client({ connectionString: store.url });
      await client.connect();
      try {
        await client.query('BEGIN READ ONLY');
        for (const [kind, from] of Object.entries({
          chat: "order_messages m JOIN orders o ON o.id=m.order_id WHERE o.status IN ('completed','cancelled') AND NOT EXISTS(SELECT FROM tickets t WHERE t.order_id=o.id) AND m.created_at",
          proof: 'settlements s JOIN settlement_decisions d ON d.settlement_id=s.id WHERE d.decided_at',
          identity:
            "identity_documents d WHERE EXISTS(SELECT FROM identity_audit a WHERE a.document_id=d.id AND a.action IN ('reject','revoke')) AND d.submitted_at",
          evidence: "tickets t WHERE t.status='final' AND t.updated_at",
        })) {
          const days = Number(process.env['RETENTION_' + kind.toUpperCase() + '_DAYS']);
          if (!Number.isSafeInteger(days) || days < 1) {
            console.log(kind, 'disabled');
            continue;
          }
          const r = await client.query('SELECT count(*) FROM ' + from + "<now()-$1*interval '1 day'", [days]);
          console.log('dry-run only', kind, r.rows[0].count);
        }
      } finally {
        await client.end();
      }
      break;
    }
    case 'watch':
      if (!Number.isSafeInteger(interval) || interval < 60000) throw Error();
      await tick();
      setInterval(tick, 60000);
      break;
    case 'once':
      await tick();
      break;
    case 'check': {
      const status = JSON.parse(await readFile(join(store.backups, 'schedule.json'), 'utf8'));
      if (!status.ok || !(Date.now() - status.success < interval + 120000)) throw Error();
      console.log('backup current');
      break;
    }
    default:
      throw Error();
  }
} catch {
  console.error('maintenance failed or overdue');
  process.exitCode = 1;
}
