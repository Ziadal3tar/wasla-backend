import { checkFactor, audit } from './access.js';
import { createHash, randomBytes } from 'node:crypto';

import { parseCookie } from 'cookie';
import { type Request, type Response } from 'express';
import { type PoolClient } from 'pg';
import argon2 from 'argon2';
import { z } from 'zod';
import { pool, production, portfolio, tour } from './db.js';

export const phone = z
  .string()
  .max(20)
  .transform((s) =>
    s
      .replace(/[٠-٩۰-۹]/g, (d) => String(d.charCodeAt(0) % 16))
      .replace(/[\s-]/g, '')
      .replace(/^(?:\+20|0020|20)(?=1\d{9}$)/, '0'),
  )
  .pipe(z.string().regex(/^01[0125]\d{8}$/));
export const password = z.string().min(8).max(120);
export const name = z.string().trim().min(1).max(70);
export const hash = (value: string) =>
  argon2.hash(value, { type: argon2.argon2id, memoryCost: 19456, timeCost: 3, parallelism: 1 });
const dummy = hash(randomBytes(32).toString('hex'));
export async function login(mobile: string, secret: string) {
  const user = (await pool.query('SELECT id,password_hash FROM accounts WHERE phone=$1', [mobile])).rows[0];
  if (!(await argon2.verify(user?.password_hash ?? (await dummy), secret)) || !user)
    throw new Failure(401, 'credentials');
  return user;
}
export class Failure extends Error {
  constructor(
    public status: number,
    public code: string,
  ) {
    super(code);
  }
}
export const cookie = portfolio
  ? production
    ? '__Host-wasla-tour'
    : 'wasla_tour_sid'
  : production
    ? '__Host-wasla'
    : process.env.WASLA_PREVIEW === 'final'
      ? 'wasla_final_sid'
      : process.env.WASLA_PREVIEW === 'pwa'
        ? 'wasla_pwa_sid'
        : process.env.WASLA_PREVIEW === 'discipline'
          ? 'wasla_discipline_sid'
          : process.env.WASLA_PREVIEW === 'cases'
            ? 'wasla_cases_sid'
            : process.env.WASLA_PREVIEW === 'connect'
              ? 'wasla_connect_sid'
              : 'wasla_sid';
const digest = (s: string) => createHash('sha256').update(s).digest('hex');
export const sessionId = (req: Pick<Request, 'headers'>) =>
  digest(parseCookie(req.headers.cookie ?? '')[cookie] ?? '');
export function setSession(res: Response, token?: string) {
  res.cookie(cookie, token ?? '', {
    httpOnly: true,
    sameSite: 'lax',
    secure: production,
    path: '/',
    maxAge: token ? 604800000 : 0,
  });
}
export async function start(
  c: PoolClient,
  id: string,
  old: string,
  expectedHash?: string,
  factor?: string,
  agent = '',
) {
  const user = (
    await c.query('SELECT *,identity_status(id) AS effective FROM accounts WHERE id=$1 FOR UPDATE', [id])
  ).rows[0];
  if (user.suspended || (expectedHash && expectedHash !== user.password_hash))
    throw new Failure(401, 'credentials');
  const verified =
    portfolio && tour.getStore() && user.role === 'admin' && user.phone === '01000000003' && !user.mfa_key
      ? false
      : await checkFactor(c, user, factor);
  const device =
    (agent.match(/Android|iPhone|iPad|Windows|Macintosh|Linux/)?.[0] ?? 'متصفح') +
    ' ' +
    (agent.match(/Edg|Chrome|Firefox|Safari/)?.[0] ?? '');
  const token = randomBytes(32).toString('hex');
  await c.query('DELETE FROM sessions WHERE digest=$1', [old]);
  await c.query('INSERT INTO sessions(digest,account_id,device,second_factor) VALUES($1,$2,$3,$4)', [
    digest(token),
    id,
    device,
    verified,
  ]);
  await audit(c, id, verified ? 'login-mfa' : 'login');
  return { token, user: view(user) };
}
type AccountRow = {
  can_identity: boolean;
  effective?: string;
  can_review: boolean;
  can_manage_accounts: boolean;
  can_finance: boolean;
  available: boolean;
  phone_verified: boolean;
  id: string;
  phone: string;
  name: string;
  role: 'admin' | 'customer';
  verification: string;
  verification_note: string | null;
  version: number;
  suspended: boolean;
  profile: Record<string, unknown> | null;
  driver_status: string | null;
  review_note: string | null;
  change_request: Record<string, unknown> | null;
};
export function view(row: AccountRow) {
  const { id, phone, name, role, version, suspended } = row;
  return {
    id,
    phone,
    name,
    role,
    verification: row.effective ?? 'unverified',
    version,
    suspended,
    ...(role === 'admin'
      ? {
          permissions: {
            identity: row.can_identity,
            review: row.can_review,
            operations: row.can_manage_accounts,
            finance: row.can_finance,
          },
        }
      : {}),
    phoneVerified: row.phone_verified,
    verificationNote: null,
    driver: row.profile
      ? {
          ...row.profile,
          id,
          phone,
          status: row.driver_status,
          reviewNote: row.review_note,
          changeRequest: row.change_request,
          available: row.available,
        }
      : null,
  };
}
export async function authorized(
  req: Pick<Request, 'headers'>,
  role?: string,
  permission?: 'can_finance' | 'can_manage_accounts' | 'can_review' | 'can_identity',
) {
  return authorizedDigest(sessionId(req), role, permission);
}
export async function authorizedDigest(
  digest: string,
  role?: string,
  permission?: 'can_finance' | 'can_manage_accounts' | 'can_review' | 'can_identity',
) {
  const row = (
    await pool.query(
      `SELECT a.*,identity_status(a.id) AS effective FROM sessions s JOIN accounts a ON a.id=s.account_id
 WHERE s.digest=$1 AND s.expires>now() AND NOT a.suspended AND (a.role<>'admin' OR s.second_factor OR ((NOT $2 OR ($3 AND a.phone='01000000003')) AND a.mfa_key IS NULL))`,
      [digest, production, portfolio && !!tour.getStore()],
    )
  ).rows[0];
  if (!row) throw new Failure(401, 'expired');
  if ((role && role !== row.role) || (permission && !row[permission])) throw new Failure(403, 'forbidden');
  return view(row);
}
