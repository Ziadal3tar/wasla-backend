import { execFileSync } from 'node:child_process';
import { lab } from './dr-fixture.js';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
const l = await lab();
try {
  const mfa = join(l.store.keys, '..', 'mfa');
  mkdirSync(mfa);
  const env = {
    ...process.env,
    BACKUP_MIRROR_DIR: '',
    ADMIN_GRANTS: JSON.stringify({ operations: true, finance: false, identity: false, review: false }),
    NODE_ENV: 'production',
    WASLA_MFA_DIR: mfa,
    ORIGIN: 'https://wasla.invalid',
    ADMIN_PHONE: l.db.admin.phone,
    ADMIN_PASSWORD: l.db.admin.password,
    BACKUP_INTERVAL_MINUTES: '60',
    RETENTION_CHAT_DAYS: '1',
    RETENTION_EVIDENCE_DAYS: '1',
    RETENTION_PROOF_DAYS: '1',
    RETENTION_IDENTITY_DAYS: '1',
  };
  function run(...args: string[]) {
    execFileSync(process.execPath, args, { env, stdio: 'ignore', timeout: 30000 });
  }
  run(
    '--input-type=module',
    '-e',
    `
 import {createApp} from './dist/app.js';
 import {pool} from './dist/db.js';
 import request from 'supertest';
 const login=()=>request(createApp()).post('/api/auth/login').set('Origin',process.env.ORIGIN).send({phone:process.env.ADMIN_PHONE,password:process.env.ADMIN_PASSWORD});
 const r=await login();
 if(r.status!==403||r.body.error!=='enroll')throw Error();
 await pool.end();`,
  );
  run('dist/operator.js', 'enroll');
  run('dist/operator.js', 'recover');
  run('dist/operator.js', 'permissions');
  const { rows } = await l.db.pool.query(
    "SELECT can_manage_accounts,can_finance,can_identity,can_review FROM accounts WHERE role='admin'",
  );
  if (!rows[0].can_manage_accounts || rows[0].can_finance || rows[0].can_review || rows[0].can_identity)
    throw Error('unexpected grants');
  run('dist/maintenance.js', 'retention');
  run('dist/maintenance.js', 'once');
  run('dist/maintenance.js', 'check');
  console.log(
    'PASS production enrollment guard, operator recovery, retention dry-run, scheduled backup verification',
  );
} finally {
  await l.close();
}
