// The plain routes: who am I, and is this deploy healthy. Everything else is
// a database function in worker/rpc. There is no row-level security in SQLite,
// so the rule "you can only see and change your own rows" lives in each
// function instead, enforced by always filtering on the verified user id.

import type { AuthUser } from './auth';
import { knownFormIds } from './catalog';
import { HttpError, json, toBool } from './http';

export type Context = {
  request: Request;
  env: Env;
  user: AuthUser | null;
  params: Record<string, string>;
  /** Keeps work going after the response (live updates). */
  waitUntil: (promise: Promise<unknown>) => void;
};

function requireUser(ctx: Context): AuthUser {
  if (!ctx.user) throw new HttpError(401, 'You need to be signed in.');
  return ctx.user;
}

// ---------------------------------------------------------------------------
// Profiles

type ProfileRow = {
  id: string;
  username: string | null;
  display_name: string | null;
  role: string;
  avatar_path: string | null;
  home_friend_code: string | null;
  home_friend_code_public: number;
  profile_public: number;
  collection_public: number;
  collection_friends_visible: number;
  created_at: string;
  updated_at: string;
};

function profileJson(row: ProfileRow) {
  return {
    ...row,
    home_friend_code_public: toBool(row.home_friend_code_public),
    profile_public: toBool(row.profile_public),
    collection_public: toBool(row.collection_public),
    collection_friends_visible: toBool(row.collection_friends_visible),
  };
}

const USERNAME = /^[A-Za-z0-9_-]{3,20}$/;
const RESERVED = new Set(['admin', 'administrator', 'devidex', 'support', 'moderator', 'official', 'system', 'staff', 'help', 'security']);

/**
 * Supabase created a profile whenever someone signed up (a trigger on its
 * auth.users table). D1 can't see that table, so the profile is created the
 * first time a signed-in user calls the API, from the same sign-up metadata.
 */
export async function ensureProfile(env: Env, user: AuthUser): Promise<ProfileRow> {
  const existing = await env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(user.id).first<ProfileRow>();
  if (existing) return existing;

  const wanted = typeof user.metadata.username === 'string' ? user.metadata.username.trim() : '';
  const username = USERNAME.test(wanted) && !RESERVED.has(wanted.toLowerCase()) ? wanted : null;
  const displayName = typeof user.metadata.display_name === 'string' ? user.metadata.display_name.trim().slice(0, 60) || null : null;

  // ON CONFLICT (id) only covers two requests racing to create the same
  // profile. A taken username still raises, so it can be retried without one.
  const insert = 'INSERT INTO profiles (id, username, display_name) VALUES (?, ?, ?) ON CONFLICT (id) DO NOTHING';
  try {
    await env.DB.prepare(insert).bind(user.id, username, displayName).run();
  } catch {
    // Username already taken: keep the account, drop the name. They can pick
    // another on the Account page.
    await env.DB.prepare(insert).bind(user.id, null, displayName).run();
  }
  const created = await env.DB.prepare('SELECT * FROM profiles WHERE id = ?').bind(user.id).first<ProfileRow>();
  if (!created) throw new HttpError(500, 'Couldn’t create your profile.');
  return created;
}

export async function getMe(ctx: Context) {
  const user = requireUser(ctx);
  return json({ profile: profileJson(await ensureProfile(ctx.env, user)) });
}

// ---------------------------------------------------------------------------
// Health

/** Says what's wrong instead of a bare 500, so a broken deploy is easy to spot. */
export async function getHealth(ctx: Context) {
  const checks: Record<string, unknown> = { signedIn: Boolean(ctx.user), supabaseUrl: Boolean(ctx.env.SUPABASE_URL) };
  if (!ctx.env.DB) return json({ ok: false, problem: 'This deploy has no D1 binding (DB).', ...checks }, 503);
  try {
    const row = await ctx.env.DB.prepare("SELECT count(*) AS tables FROM sqlite_master WHERE type = 'table'").first<{ tables: number }>();
    checks.d1Tables = row?.tables ?? 0;
  } catch (error) {
    return json({ ok: false, problem: `D1 query failed: ${error instanceof Error ? error.message : String(error)}`, ...checks }, 503);
  }
  try {
    checks.catalogForms = (await knownFormIds(ctx.env)).size;
  } catch (error) {
    return json({ ok: false, problem: `Static catalogue unreadable: ${error instanceof Error ? error.message : String(error)}`, ...checks }, 503);
  }
  return json({ ok: true, ...checks });
}
