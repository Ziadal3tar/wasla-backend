import { pool, transaction } from './db.js';
import { provisionAdmin, audit } from './access.js';
import { phone } from './security.js';
import { z } from 'zod';
try {
  const action = process.argv[2],
    mobile = phone.parse(process.env.ADMIN_PHONE);
  if (action === 'permissions') {
    const flags = z
      .strictObject({
        review: z.boolean(),
        finance: z.boolean(),
        operations: z.boolean(),
        identity: z.boolean(),
      })
      .parse(JSON.parse(process.env.ADMIN_GRANTS!));
    await transaction(async (c) => {
      const row = (
        await c.query(
          "UPDATE accounts SET can_review=$2,can_finance=$3,can_manage_accounts=$4,can_identity=$5,version=version+1 WHERE role='admin' AND phone=$1 RETURNING id",
          [mobile, flags.review, flags.finance, flags.operations, flags.identity],
        )
      ).rows[0];
      await c.query('DELETE FROM sessions WHERE account_id=$1', [row.id]);
      await audit(c, row.id, 'permissions:' + JSON.stringify(flags));
    });
  } else if (action === 'enroll' || action === 'recover') {
    const id = await provisionAdmin(
      mobile,
      action === 'recover' ? (process.env.ADMIN_PASSWORD ?? '') : undefined,
    );
    console.log('Authenticator key file ID', id);
  } else throw Error();
} catch {
  console.error('Operator action failed');
  process.exitCode = 1;
} finally {
  await pool.end();
}
