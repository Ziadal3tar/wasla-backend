import { pool } from './db.js';
import { phone, password, name, hash } from './security.js';
try {
  const mobile = phone.parse(process.env.ADMIN_PHONE);
  const secret = password.min(15).parse(process.env.ADMIN_PASSWORD);
  await pool.query(
    "INSERT INTO accounts(phone,name,password_hash,role,can_review,can_finance,can_manage_accounts,can_identity) VALUES($1,$2,$3,'admin',$4,$5,$5,$6)",
    [
      mobile,
      name.parse(process.env.ADMIN_NAME ?? 'إدارة وصلة'),
      await hash(secret),
      process.argv.includes('--reviewer') || process.argv.includes('--with-review'),
      !process.argv.includes('--reviewer') && !process.argv.includes('--identity-only'),
      process.argv.includes('--identity-only') || process.argv.includes('--with-identity'),
    ],
  );
  console.log('Admin created');
} catch {
  console.error('Check admin inputs, unique phone and database');
  process.exitCode = 1;
} finally {
  await pool.end();
}
