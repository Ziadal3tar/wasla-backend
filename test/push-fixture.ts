import { randomBytes, createECDH } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initializePush } from '../src/push-keys.js';
export function keys() {
  const dir = mkdtempSync(join(tmpdir(), 'wasla-push-'));
  process.env.WASLA_PUSH_DIR = dir;
  initializePush(dir);
  return () => rmSync(dir, { recursive: true, force: true });
}
export function synthetic() {
  return {
    endpoint: 'https://fcm.googleapis.com/fcm/send/' + crypto.randomUUID(),
    keys: {
      auth: randomBytes(16).toString('base64url'),
      p256dh: createECDH('prime256v1').generateKeys().toString('base64url'),
    },
  };
}
