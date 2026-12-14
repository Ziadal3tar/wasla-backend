import { generateVAPIDKeys } from 'web-push';
import { randomBytes, createECDH } from 'node:crypto';
import { mkdirSync, writeFileSync, lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { external } from './document-keys.js';

function file(dir: string) {
  return join(external(dir), 'push.vapid');
}

export function initializePush(dir: string) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  try {
    writeFileSync(
      file(dir),
      JSON.stringify({ ...generateVAPIDKeys(), encryption: randomBytes(32).toString('base64url') }),
      { flag: 'wx', mode: 0o600 },
    );
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') throw e;
  }
  readPushKeys(dir);
}

export function readPushKeys(dir: string) {
  const name = file(dir),
    info = lstatSync(name);
  if (!info.isFile() || info.size > 1024 || (process.platform !== 'win32' && info.mode & 0o077))
    throw Error('Unsafe push keys');
  const { publicKey, privateKey, encryption } = JSON.parse(readFileSync(name, 'utf8'));
  const key = Buffer.from(encryption, 'base64url'),
    pair = createECDH('prime256v1');
  pair.setPrivateKey(Buffer.from(privateKey, 'base64url'));
  if (key.length !== 32 || pair.getPublicKey().toString('base64url') !== publicKey)
    throw Error('Invalid push keys');
  return { publicKey: String(publicKey), privateKey: String(privateKey), key };
}
