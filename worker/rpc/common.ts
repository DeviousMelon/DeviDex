// Shared plumbing for the database functions ported from Supabase.
//
// Each function in worker/rpc/* takes the same arguments as its Postgres
// original and returns the same shape, so the site only has to change where it
// sends the call. Postgres raised exceptions; these throw RpcError with the
// same wording, and the API returns it as { error }.

import type { AuthUser } from '../auth';
import { HttpError } from '../http';
import { ensureProfile } from '../routes';

export type LiveEvent =
  | { type: 'message'; conversationId: string; message: Record<string, unknown> }
  | { type: 'members'; conversationId: string }
  | { type: 'friends' };

export type RpcContext = {
  env: Env;
  user: AuthUser | null;
  request: Request;
  /** Queue a live update for these users; sent after the call succeeds. */
  notify: (userIds: Iterable<string | null | undefined>, event: LiveEvent) => void;
};

export type RpcArgs = Record<string, unknown>;
export type RpcFunction = (ctx: RpcContext, args: RpcArgs) => Promise<unknown>;

/** Same message the Postgres function raised. */
export function fail(message: string, status = 400): never {
  throw new HttpError(status, message);
}

export const uuid = () => crypto.randomUUID();
export const nowIso = () => new Date().toISOString();
export const agoIso = (ms: number) => new Date(Date.now() - ms).toISOString();
export const MINUTE = 60_000;
export const HOUR = 60 * MINUTE;
export const DAY = 24 * HOUR;

export const bool = (value: unknown) => value === 1 || value === true;

/** auth.uid(), but also makes sure the D1 profile exists. */
export async function signedIn(ctx: RpcContext, message = 'You must be signed in to do that.'): Promise<string> {
  if (!ctx.user) fail(message, 401);
  await ensureProfile(ctx.env, ctx.user);
  return ctx.user.id;
}

/** public.social_current_user(): signed in and has picked a username. */
export async function socialUser(ctx: RpcContext): Promise<string> {
  if (!ctx.user) fail('You must be signed in to do that.', 401);
  const profile = await ensureProfile(ctx.env, ctx.user);
  if (!profile.username) fail('Choose a username on your Account page first.');
  return ctx.user.id;
}

export async function isAdmin(ctx: RpcContext): Promise<boolean> {
  if (!ctx.user) return false;
  const row = await ctx.env.DB.prepare("SELECT 1 AS ok FROM profiles WHERE id = ? AND role = 'admin'").bind(ctx.user.id).first();
  return Boolean(row);
}

export async function areFriends(db: D1Database, a: string, b: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS ok FROM friendships WHERE status = 'accepted' AND min(requester_id, addressee_id) = min(?1, ?2) AND max(requester_id, addressee_id) = max(?1, ?2)")
    .bind(a, b)
    .first();
  return Boolean(row);
}

export async function blockedBetween(db: D1Database, a: string, b: string | null): Promise<boolean> {
  if (!b) return false;
  const row = await db
    .prepare('SELECT 1 AS ok FROM user_blocks WHERE (blocker_id = ?1 AND blocked_id = ?2) OR (blocker_id = ?2 AND blocked_id = ?1)')
    .bind(a, b)
    .first();
  return Boolean(row);
}

export async function profileIdByUsername(db: D1Database, username: unknown): Promise<string | null> {
  const clean = text(username).trim();
  if (!clean) return null;
  const row = await db
    .prepare('SELECT id FROM profiles WHERE username IS NOT NULL AND lower(username) = lower(?)')
    .bind(clean)
    .first<{ id: string }>();
  return row?.id ?? null;
}

export async function rows<T = Record<string, unknown>>(db: D1Database, sql: string, ...values: unknown[]): Promise<T[]> {
  return (await db.prepare(sql).bind(...values).all<T>()).results;
}

export async function one<T = Record<string, unknown>>(db: D1Database, sql: string, ...values: unknown[]): Promise<T | null> {
  return db.prepare(sql).bind(...values).first<T>();
}

export async function exec(db: D1Database, sql: string, ...values: unknown[]): Promise<number> {
  return (await db.prepare(sql).bind(...values).run()).meta.changes;
}

// ---------------------------------------------------------------------------
// Argument checks. Postgres checked types for us; here they're explicit.

export function text(value: unknown): string {
  if (value == null) return '';
  if (typeof value !== 'string') fail('Expected text.');
  return value;
}

export function optionalString(value: unknown): string | null {
  if (value == null) return null;
  if (typeof value !== 'string') fail('Expected text.');
  return value;
}

export function id(value: unknown, what = 'id'): string {
  if (typeof value !== 'string' || !/^[0-9a-f-]{36}$/i.test(value)) fail(`That ${what} isn’t valid.`);
  return value.toLowerCase();
}

export function optionalId(value: unknown, what = 'id'): string | null {
  return value == null ? null : id(value, what);
}

export function integer(value: unknown, what = 'number'): number {
  const number = typeof value === 'string' && value.trim() !== '' ? Number(value) : value;
  if (typeof number !== 'number' || !Number.isSafeInteger(number)) fail(`${what} must be a whole number.`);
  return number;
}

export function optionalInteger(value: unknown, what = 'number'): number | null {
  return value == null ? null : integer(value, what);
}

export function boolean(value: unknown, what = 'value'): boolean {
  if (typeof value !== 'boolean') fail(`${what} must be true or false.`);
  return value;
}

export function textArray(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) fail('Expected a list of usernames.');
  return value as string[];
}

/** Postgres btrim(): trims spaces only, not every kind of whitespace. */
export const btrim = (value: string) => value.replace(/^ +| +$/g, '');

/** Postgres char_length(): counts characters, not UTF-16 units. */
export const chars = (value: string) => [...value].length;

/** Postgres left(text, n). */
export const left = (value: string, n: number) => [...value].slice(0, n).join('');
