import sharp from 'sharp';
import type { Pool } from 'pg';
import type { Agent } from './offer-fixture.js';

export async function sample() {
  return (
    await sharp(
      Buffer.from(
        '<svg xmlns="http://www.w3.org/2000/svg" width="480" height="200"><rect width="480" height="200" fill="#dfefef"/><text x="30" y="112" font-size="26" fill="#064947">WASLA • SYNTHETIC TEST ONLY</text></svg>',
      ),
    )
      .withMetadata()
      .png()
      .toBuffer()
  ).toString('base64');
}
export async function verify(pool: Pool, client: Agent, admin: Agent) {
  await pool.query("UPDATE accounts SET can_identity=true WHERE role='admin'");
  const send = (a: Agent, path: string, body: object) =>
    a
      .post('/api/' + path)
      .set('Origin', process.env.ORIGIN!)
      .send(body)
      .expect(200);
  const {
    body: { id },
  } = await send(client, 'identity', {
    kind: 'identity',
    previous: null,
    attempt: crypto.randomUUID(),
    data: await sample(),
  });
  await send(admin, 'admin/identity/inspect', { id });
  await send(admin, 'admin/identity/decision', {
    id,
    action: 'approve',
    reason: 'matched',
    validUntil: '2099-01-01',
  });
  return id as string;
}
