// Friends, blocks, public profiles and comparing collections.
// Ported from supabase/migrations 004, 005, 012, 014 and 016.

import { catalogTable } from '../catalog';
import {
  type RpcFunction,
  areFriends,
  blockedBetween,
  bool,
  btrim,
  exec,
  fail,
  id,
  nowIso,
  one,
  profileIdByUsername,
  rows,
  signedIn,
  socialUser,
  text,
} from './common';

const USERNAME = /^[A-Za-z0-9_-]{3,20}$/;
const RESERVED = new Set(['admin', 'administrator', 'devidex', 'support', 'moderator', 'official', 'system', 'staff', 'help', 'security']);

const pairWhere = 'min(requester_id, addressee_id) = min(?1, ?2) AND max(requester_id, addressee_id) = max(?1, ?2)';

// ---------------------------------------------------------------------------
// Friends

export const send_friend_request: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const target = await profileIdByUsername(db, btrim(text(args.target_username)));
  if (!target) fail('No collector has that username.');
  if (target === me) fail('You cannot send a friend request to yourself.');
  // Same wording whichever side did the blocking, so a blocked person cannot
  // work out that they were blocked.
  if (await blockedBetween(db, me, target)) fail('You cannot send a friend request to this collector.');

  const existing = await one<{ id: string; status: string; requester_id: string }>(
    db,
    `SELECT id, status, requester_id FROM friendships WHERE ${pairWhere}`,
    me,
    target,
  );
  if (existing) {
    if (existing.status === 'accepted') return 'already_friends';
    if (existing.requester_id === me) return 'already_requested';
    await exec(db, "UPDATE friendships SET status = 'accepted', responded_at = ? WHERE id = ?", nowIso(), existing.id);
    ctx.notify([me, target], { type: 'friends' });
    return 'accepted';
  }

  const pending = await one<{ n: number }>(db, "SELECT count(*) AS n FROM friendships WHERE requester_id = ? AND status = 'pending'", me);
  if ((pending?.n ?? 0) >= 100) fail('You have 100 requests waiting for replies. Give people a chance to answer first.');

  try {
    await exec(db, 'INSERT INTO friendships (id, requester_id, addressee_id) VALUES (?, ?, ?)', crypto.randomUUID(), me, target);
  } catch {
    // Two simultaneous requests between the same pair: the other one won.
    return 'already_requested';
  }
  ctx.notify([me, target], { type: 'friends' });
  return 'requested';
};

export const respond_friend_request: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const requestId = id(args.request_id, 'friend request');
  const db = ctx.env.DB;
  const row = await one<{ requester_id: string }>(
    db,
    "SELECT requester_id FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'pending'",
    requestId,
    me,
  );
  const changed = args.accept === true
    ? await exec(db, "UPDATE friendships SET status = 'accepted', responded_at = ? WHERE id = ? AND addressee_id = ? AND status = 'pending'", nowIso(), requestId, me)
    : await exec(db, "DELETE FROM friendships WHERE id = ? AND addressee_id = ? AND status = 'pending'", requestId, me);
  if (!changed) fail('That friend request no longer exists.');
  ctx.notify([me, row?.requester_id], { type: 'friends' });
  return null;
};

export const remove_friend: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const other = id(args.other_user, 'collector');
  await exec(ctx.env.DB, `DELETE FROM friendships WHERE ${pairWhere}`, me, other);
  ctx.notify([me, other], { type: 'friends' });
  return null;
};

export const block_user: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const other = id(args.other_user, 'collector');
  if (other === me) fail('You cannot block yourself.');
  const db = ctx.env.DB;
  if (!(await one(db, 'SELECT 1 AS ok FROM profiles WHERE id = ?', other))) fail('That collector no longer exists.');
  await db.batch([
    db.prepare('INSERT INTO user_blocks (blocker_id, blocked_id) VALUES (?, ?) ON CONFLICT DO NOTHING').bind(me, other),
    db.prepare(`DELETE FROM friendships WHERE ${pairWhere}`).bind(me, other),
  ]);
  ctx.notify([me, other], { type: 'friends' });
  return null;
};

export const unblock_user: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  await exec(ctx.env.DB, 'DELETE FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', me, id(args.other_user, 'collector'));
  return null;
};

export const get_my_friends: RpcFunction = async (ctx) => {
  if (!ctx.user) return [];
  const me = ctx.user.id;
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    `SELECT f.id AS friendship_id, p.id AS user_id, p.username, p.display_name, p.avatar_path,
            p.updated_at AS profile_updated_at,
            CASE WHEN f.status = 'accepted' THEN 'friend'
                 WHEN f.addressee_id = ?1 THEN 'incoming'
                 ELSE 'outgoing' END AS relationship,
            coalesce(f.responded_at, f.created_at) AS since
     FROM friendships f
     JOIN profiles p ON p.id = CASE WHEN f.requester_id = ?1 THEN f.addressee_id ELSE f.requester_id END
     WHERE ?1 IN (f.requester_id, f.addressee_id)
     ORDER BY lower(p.username)`,
    me,
  );
  return list;
};

/** Pending requests waiting for me: the header badge. */
export const count_incoming_friend_requests: RpcFunction = async (ctx) => {
  if (!ctx.user) return 0;
  const row = await one<{ n: number }>(ctx.env.DB, "SELECT count(*) AS n FROM friendships WHERE addressee_id = ? AND status = 'pending'", ctx.user.id);
  return row?.n ?? 0;
};

export const get_my_blocked_users: RpcFunction = async (ctx) => {
  if (!ctx.user) return [];
  return rows(
    ctx.env.DB,
    `SELECT p.id AS user_id, p.username, p.display_name, p.avatar_path, p.updated_at AS profile_updated_at, ub.created_at AS blocked_at
     FROM user_blocks ub JOIN profiles p ON p.id = ub.blocked_id
     WHERE ub.blocker_id = ? ORDER BY ub.created_at DESC`,
    ctx.user.id,
  );
};

/** Just the ids, so group chats can hide blocked people's messages. */
export const get_my_blocked_ids: RpcFunction = async (ctx) => {
  if (!ctx.user) return [];
  const list = await rows<{ blocked_id: string }>(ctx.env.DB, 'SELECT blocked_id FROM user_blocks WHERE blocker_id = ?', ctx.user.id);
  return list.map((row) => row.blocked_id);
};

export const get_relationship: RpcFunction = async (ctx, args) => {
  const db = ctx.env.DB;
  const target = await profileIdByUsername(db, btrim(text(args.other_username)));
  if (!target) return [];
  const me = ctx.user?.id ?? null;
  if (!me) return [{ user_id: target, relationship: 'none' }];
  if (target === me) return [{ user_id: target, relationship: 'self' }];
  if (await one(db, 'SELECT 1 AS ok FROM user_blocks WHERE blocker_id = ? AND blocked_id = ?', me, target)) {
    return [{ user_id: target, relationship: 'blocked' }];
  }
  const f = await one<{ status: string; requester_id: string; addressee_id: string }>(
    db,
    `SELECT status, requester_id, addressee_id FROM friendships WHERE ${pairWhere}`,
    me,
    target,
  );
  const relationship = !f ? 'none' : f.status === 'accepted' ? 'friend' : f.addressee_id === me ? 'incoming' : 'outgoing';
  return [{ user_id: target, relationship }];
};

// ---------------------------------------------------------------------------
// Profiles

export const is_username_available: RpcFunction = async (ctx, args) => {
  const candidate = btrim(text(args.candidate));
  if (!USERNAME.test(candidate) || RESERVED.has(candidate.toLowerCase())) return false;
  const taken = await one(
    ctx.env.DB,
    'SELECT 1 AS ok FROM profiles WHERE username IS NOT NULL AND lower(username) = lower(?) AND id IS NOT ?',
    candidate,
    ctx.user?.id ?? null,
  );
  return !taken;
};

/** Your own full profile row (replaces reading the profiles table directly). */
export const get_my_profile: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  const row = await one<Record<string, unknown>>(ctx.env.DB, 'SELECT * FROM profiles WHERE id = ?', me);
  return row && profileRow(row);
};

function profileRow(row: Record<string, unknown>) {
  return {
    ...row,
    home_friend_code_public: bool(row.home_friend_code_public),
    profile_public: bool(row.profile_public),
    collection_public: bool(row.collection_public),
    collection_friends_visible: bool(row.collection_friends_visible),
  };
}

/**
 * Saves the Account page form. Replaces a direct UPDATE on profiles, which
 * Supabase's RLS limited to your own row and safe columns (never role).
 */
export const update_my_profile: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const username = btrim(text(args.username));
  if (!USERNAME.test(username)) fail('Use 3–20 letters, numbers, underscores or hyphens.');
  if (RESERVED.has(username.toLowerCase())) fail('That username is reserved.');

  const displayName = text(args.display_name).trim();
  if ([...displayName].length > 60) fail('Display names can be up to 60 characters.');
  const avatarPath = args.avatar_path == null ? null : text(args.avatar_path);
  // Avatars stay in Supabase Storage, which only lets you write inside your
  // own folder; the path saved here must point there too.
  const current = await one<{ avatar_path: string | null }>(ctx.env.DB, 'SELECT avatar_path FROM profiles WHERE id = ?', me);
  if (avatarPath && avatarPath !== current?.avatar_path && !avatarPath.startsWith(`${me}/`)) fail('That profile picture isn’t yours.');
  const friendCode = args.home_friend_code == null ? null : text(args.home_friend_code).trim() || null;
  if (friendCode && friendCode.length > 40) fail('That HOME friend code is too long.');

  const profilePublic = args.profile_public === true;
  const values = {
    username,
    display_name: displayName || null,
    avatar_path: avatarPath,
    home_friend_code: friendCode,
    home_friend_code_public: profilePublic && friendCode ? args.home_friend_code_public === true : false,
    profile_public: profilePublic,
    collection_public: profilePublic ? args.collection_public === true : false,
    collection_friends_visible: args.collection_friends_visible === undefined ? null : args.collection_friends_visible === true,
  };

  try {
    await exec(
      ctx.env.DB,
      `UPDATE profiles SET username = ?, display_name = ?, avatar_path = ?, home_friend_code = ?,
         home_friend_code_public = ?, profile_public = ?, collection_public = ?,
         collection_friends_visible = coalesce(?, collection_friends_visible)
       WHERE id = ?`,
      values.username,
      values.display_name,
      values.avatar_path,
      values.home_friend_code,
      values.home_friend_code_public ? 1 : 0,
      values.profile_public ? 1 : 0,
      values.collection_public ? 1 : 0,
      values.collection_friends_visible == null ? null : values.collection_friends_visible ? 1 : 0,
      me,
    );
  } catch (error) {
    if (String(error).includes('UNIQUE')) fail('That username is already taken.');
    throw error;
  }
  return get_my_profile(ctx, {});
};

export const get_public_profile: RpcFunction = async (ctx, args) => {
  const row = await one<Record<string, unknown>>(
    ctx.env.DB,
    'SELECT * FROM profiles WHERE username IS NOT NULL AND profile_public = 1 AND lower(username) = lower(?)',
    btrim(text(args.candidate)),
  );
  if (!row) return [];
  return [
    {
      id: row.id,
      username: row.username,
      display_name: row.display_name,
      avatar_path: row.avatar_path,
      home_friend_code: bool(row.home_friend_code_public) ? row.home_friend_code : null,
      home_friend_code_public: bool(row.home_friend_code_public),
      profile_public: true,
      collection_public: bool(row.collection_public),
      role: row.role,
      created_at: row.created_at,
      updated_at: row.updated_at,
    },
  ];
};

const CATEGORY_PREF: Record<string, string> = {
  regional: 'include_regional',
  alternate: 'include_alternate',
  pattern: 'include_pattern',
  gender: 'include_gender',
  battle: 'include_battle',
  special: 'include_special',
};

/** Which forms count for someone, by their form preferences (v1.1 rules). */
async function eligibleFormIds(env: Env, userId: string): Promise<Set<number>> {
  const prefs = (await one<Record<string, number>>(env.DB, 'SELECT * FROM user_form_preferences WHERE user_id = ?', userId)) ?? {};
  const forms = await catalogTable(env, 'pokemon_forms');
  return new Set(
    forms
      .filter((f) => f.is_trackable && (f.form_category === 'default' || bool(prefs[CATEGORY_PREF[f.form_category] ?? ''])))
      .map((f) => f.id),
  );
}

export const get_public_collection_summary: RpcFunction = async (ctx, args) => {
  const db = ctx.env.DB;
  const target = await one<{ id: string }>(
    db,
    'SELECT id FROM profiles WHERE username IS NOT NULL AND profile_public = 1 AND collection_public = 1 AND lower(username) = lower(?)',
    btrim(text(args.candidate)),
  );
  if (!target) return [];
  const eligible = await eligibleFormIds(ctx.env, target.id);
  const progress = await rows<{ form_id: number; normal_owned: number; shiny_owned: number }>(
    db,
    'SELECT form_id, normal_owned, shiny_owned FROM collection_progress WHERE user_id = ?',
    target.id,
  );
  let living = 0;
  let shiny = 0;
  for (const row of progress) {
    if (!eligible.has(row.form_id)) continue;
    if (bool(row.normal_owned)) living += 1;
    if (bool(row.shiny_owned)) shiny += 1;
  }
  const games = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM game_dex_activity WHERE user_id = ?', target.id);
  return [{ living_owned: living, shiny_owned: shiny, trackable_total: eligible.size, started_game_dexes: games?.n ?? 0 }];
};

// ---------------------------------------------------------------------------
// Comparing collections with a friend (v1.8)

type CompareInfo = { status: 'ok' | 'private' | 'not_friends'; user_id: string | null; username: string | null };

async function friendCompareInfo(ctx: Parameters<RpcFunction>[0], me: string, username: unknown) {
  const db = ctx.env.DB;
  const friend = await one<Record<string, unknown>>(
    db,
    'SELECT * FROM profiles WHERE username IS NOT NULL AND lower(username) = lower(?)',
    btrim(text(username)),
  );
  const friendId = friend ? String(friend.id) : null;
  if (!friend || !friendId || !(await areFriends(db, me, friendId)) || (await blockedBetween(db, me, friendId))) {
    return { status: 'not_friends', user_id: null, username: null, display_name: null, avatar_path: null, profile_updated_at: null } as const;
  }
  return {
    status: bool(friend.collection_friends_visible) || bool(friend.collection_public) ? 'ok' : 'private',
    user_id: friendId,
    username: friend.username as string,
    display_name: friend.display_name as string | null,
    avatar_path: friend.avatar_path as string | null,
    profile_updated_at: friend.updated_at as string,
  } as const;
}

export const get_friend_compare_info: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  return [await friendCompareInfo(ctx, me, args.friend_username)];
};

export const compare_collection_with_friend: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const info: CompareInfo = await friendCompareInfo(ctx, me, args.friend_username);
  if (info.status === 'not_friends') fail('You can only compare collections with friends.');
  if (info.status === 'private') fail(`@${info.username} keeps their collection private.`);
  const them = info.user_id!;
  const db = ctx.env.DB;

  const progress = await rows<{ user_id: string; form_id: number; normal_owned: number; shiny_owned: number }>(
    db,
    'SELECT user_id, form_id, normal_owned, shiny_owned FROM collection_progress WHERE user_id IN (?, ?) AND (normal_owned = 1 OR shiny_owned = 1)',
    me,
    them,
  );
  const trades = await rows<{ user_id: string; form_id: number; shiny: number }>(
    db,
    'SELECT user_id, form_id, shiny FROM trade_list WHERE user_id IN (?, ?)',
    me,
    them,
  );

  type Out = {
    form_id: number; my_normal: boolean; my_shiny: boolean; their_normal: boolean; their_shiny: boolean;
    i_offer_normal: boolean; i_offer_shiny: boolean; they_offer_normal: boolean; they_offer_shiny: boolean;
  };
  const byForm = new Map<number, Out>();
  const get = (formId: number) => {
    let row = byForm.get(formId);
    if (!row) {
      row = { form_id: formId, my_normal: false, my_shiny: false, their_normal: false, their_shiny: false,
        i_offer_normal: false, i_offer_shiny: false, they_offer_normal: false, they_offer_shiny: false };
      byForm.set(formId, row);
    }
    return row;
  };
  for (const p of progress) {
    const row = get(p.form_id);
    if (p.user_id === me) { row.my_normal = bool(p.normal_owned); row.my_shiny = bool(p.shiny_owned); }
    else { row.their_normal = bool(p.normal_owned); row.their_shiny = bool(p.shiny_owned); }
  }
  for (const t of trades) {
    const row = get(t.form_id);
    if (t.user_id === me) { if (bool(t.shiny)) row.i_offer_shiny = true; else row.i_offer_normal = true; }
    else { if (bool(t.shiny)) row.they_offer_shiny = true; else row.they_offer_normal = true; }
  }
  return [...byForm.values()].sort((a, b) => a.form_id - b.form_id);
};
