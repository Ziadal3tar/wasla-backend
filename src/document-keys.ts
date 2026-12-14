import { createCipheriv, createDecipheriv, createHmac, randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  existsSync,
  realpathSync,
  readdirSync,
  lstatSync,
} from 'node:fs';
import { join, dirname, relative, isAbsolute, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { homedir } from 'node:os';

type Purpose = 'identity' | 'backup';
const project = fileURLToPath(new URL('../../', import.meta.url));
function inside(parent: string, child: string) {
  const path = relative(parent, child);
  return !isAbsolute(path) && path !== '..' && !path.startsWith('..' + sep);
}
export function external(path: string, separateFrom?: string) {
  if (!isAbsolute(path)) throw Error('absolute directory required');
  const dir = realpathSync(path);
  if (inside(project, dir) || (separateFrom && (inside(separateFrom, dir) || inside(dir, separateFrom))))
    throw Error('separate storage required');
  for (let check = dir; ; check = dirname(check)) {
    if (existsSync(join(check, '.git'))) throw Error('repository storage forbidden');
    if (check === dirname(check)) break;
  }
  return dir;
}
function read(file: string) {
  const info = lstatSync(file);
  if (!info.isFile() || info.size !== 32 || (process.platform !== 'win32' && (info.mode & 0o077) !== 0))
    throw Error('unsafe key');
  return readFileSync(file);
}
export interface Ring {
  active(): number;
  get(version: number): Buffer;
}
export function keyFiles(dir: string, purpose: Purpose): Ring {
  const root = external(dir);
  const validate = (n: number) => {
    if (!Number.isInteger(n) || n < 1 || n > 999999) throw Error('invalid key version');
    return n;
  };
  const get = (n: number) => {
    const base = join(root, purpose + '-v' + validate(n));
    const bytes = read(base + '.key');
    const marker = read(base + '.active');
    if (
      !createHmac('sha256', bytes)
        .update(purpose + ':' + n)
        .digest()
        .equals(marker)
    )
      throw Error('key mismatch');
    return bytes;
  };
  return {
    get,
    active() {
      const entries = readdirSync(root);
      const versions = entries
        .map((name) => new RegExp('^' + purpose + '-v([1-9][0-9]*)[.]active$').exec(name))
        .filter(Boolean)
        .map((m) => Number(m![1]));
      const v = validate(Math.max(...versions));
      if (
        versions.length !== v ||
        entries.filter((n) => n.startsWith(purpose + '-v') && n.endsWith('.key')).length !== v
      )
        throw Error('incomplete key history');
      get(v);
      return v;
    },
  };
}
// The marker is created last. Concurrent attempts cannot overwrite key material.
export function provision(dir: string, purpose: Purpose, version: number, legacy?: string) {
  if (!isAbsolute(dir)) throw Error('absolute directory required');
  mkdirSync(dir, { mode: 0o700, recursive: true });
  const root = external(dir);
  if (!Number.isInteger(version) || version < 1 || version > 999999) throw Error('invalid version');
  const ring = keyFiles(root, purpose);
  if (
    version === 1
      ? readdirSync(root).some((x) => x.startsWith(purpose + '-v'))
      : ring.active() !== version - 1
  )
    throw Error('unexpected version');
  const base = join(root, purpose + '-v' + version);
  if (legacy && (purpose !== 'identity' || version !== 1 || !isAbsolute(legacy)))
    throw Error('invalid legacy key');
  const bytes = legacy ? read(legacy) : randomBytes(32);
  writeFileSync(base + '.key', bytes, { flag: 'wx', mode: 0o600, flush: true });
  writeFileSync(
    base + '.active',
    createHmac('sha256', bytes)
      .update(purpose + ':' + version)
      .digest(),
    { flag: 'wx', mode: 0o600, flush: true },
  );
  ring.get(version);
}
export function documents(mode: string): Ring {
  if (process.env.WASLA_KEY_DIR && (mode !== 'test' || process.env.WASLA_DR_TEST === '1')) {
    const ring = keyFiles(process.env.WASLA_KEY_DIR, 'identity');
    ring.active();
    return ring;
  }
  const single = (value: Buffer): Ring => ({
    active: () => 1,
    get(v) {
      if (v !== 1) throw Error('missing document key');
      return value;
    },
  });
  if (mode === 'test') return single(randomBytes(32));
  const secret = process.env.IDENTITY_KEY;
  if (secret && /^[a-fA-F0-9]{64}$/.test(secret)) return single(Buffer.from(secret, 'hex'));
  if (secret || mode === 'production') throw Error('Configure document key');
  const dir = join(process.env.LOCALAPPDATA || homedir(), '.wasla-private');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, 'identity-v1.key');
  if (!existsSync(file)) writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx', flush: true });
  return single(read(file));
}
type Ref = { owner_id: string; id: string; kind: string; revision: number; key_version: number };
function aad(d: Ref) {
  const fields = [d.owner_id, d.id, d.kind, d.revision];
  return Buffer.from(fields.join(':') + (d.key_version === 1 ? '' : ':v' + d.key_version));
}
export function encryptDocument(keys: Ring, doc: Ref, jpeg: Buffer) {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', keys.get(doc.key_version), iv);
  cipher.setAAD(aad(doc));
  return Buffer.concat([iv, cipher.update(jpeg), cipher.final(), cipher.getAuthTag()]);
}
export function decryptDocument(keys: Ring, doc: Ref & { encrypted: Buffer }) {
  const bytes = doc.encrypted;
  const decipher = createDecipheriv('aes-256-gcm', keys.get(doc.key_version), bytes.subarray(0, 12));
  decipher.setAAD(aad(doc));
  decipher.setAuthTag(bytes.subarray(-16));
  return Buffer.concat([decipher.update(bytes.subarray(12, -16)), decipher.final()]);
}
export function fingerprintKey(keys: Ring, v: number) {
  return createHmac('sha256', keys.get(v)).update('wasla:identity:fingerprint:v1').digest();
}
