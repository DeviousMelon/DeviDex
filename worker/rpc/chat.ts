// Direct and group chats. Ported from supabase/migrations 015 and 016.
// Every change tells the people involved through their live connection
// (worker/live.ts), replacing Supabase Realtime.

import { knownFormIds } from '../catalog';
import {
  type RpcContext,
  type RpcFunction,
  MINUTE,
  DAY,
  agoIso,
  areFriends,
  blockedBetween,
  bool,
  btrim,
  chars,
  exec,
  fail,
  id,
  left,
  nowIso,
  one,
  optionalInteger,
  rows,
  socialUser,
  text,
  textArray,
  uuid,
} from './common';

const MESSAGE_COLUMNS = 'id, conversation_id, sender_id, kind, body, created_at, deleted_at, pokemon_form_id, pokemon_shiny';

type MessageRow = {
  id: string; conversation_id: string; sender_id: string | null; kind: string; body: string;
  created_at: string; deleted_at: string | null; pokemon_form_id: number | null; pokemon_shiny: number;
};

const messageJson = (row: MessageRow) => ({ ...row, pokemon_shiny: bool(row.pokemon_shiny) });

async function memberIds(db: D1Database, conversation: string): Promise<string[]> {
  return (await rows<{ user_id: string }>(db, 'SELECT user_id FROM conversation_members WHERE conversation_id = ?', conversation)).map((r) => r.user_id);
}

async function isMember(db: D1Database, conversation: string, user: string) {
  return Boolean(await one(db, 'SELECT 1 AS ok FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversation, user));
}

async function chatUsername(db: D1Database, person: string): Promise<string> {
  const row = await one<{ username: string | null }>(db, 'SELECT username FROM profiles WHERE id = ?', person);
  return row?.username ? `@${row.username}` : 'Someone';
}

/** chat_resolve_friends: usernames → ids, all of them friends, none blocked. */
async function resolveFriends(db: D1Database, me: string, usernames: string[]): Promise<string[]> {
  const result: string[] = [];
  for (const raw of usernames) {
    const wanted = btrim(raw.replaceAll('@', '')).toLowerCase();
    if (!wanted) continue;
    const found = await one<{ id: string }>(db, 'SELECT id FROM profiles WHERE username IS NOT NULL AND lower(username) = ?', wanted);
    if (!found || found.id === me || !(await areFriends(db, me, found.id)) || (await blockedBetween(db, me, found.id))) {
      fail(`You can only add friends to a chat (@${wanted} is not on your friends list).`);
    }
    if (!result.includes(found.id)) result.push(found.id);
  }
  return result;
}

/** A grey "@x added @y" line, which everyone in the chat sees arrive. */
async function systemMessage(ctx: RpcContext, conversation: string, message: string, alsoTell: string[] = []) {
  const db = ctx.env.DB;
  const now = nowIso();
  const saved = await db
    .prepare(`INSERT INTO messages (id, conversation_id, sender_id, kind, body, created_at) VALUES (?, ?, NULL, 'system', ?, ?) RETURNING ${MESSAGE_COLUMNS}`)
    .bind(uuid(), conversation, left(message, 2000), now)
    .first<MessageRow>();
  await exec(db, 'UPDATE conversations SET last_message_at = ? WHERE id = ?', now, conversation);
  const members = await memberIds(db, conversation);
  ctx.notify([...members, ...alsoTell], { type: 'members', conversationId: conversation });
  if (saved) ctx.notify(members, { type: 'message', conversationId: conversation, message: messageJson(saved) });
}

export const start_direct_conversation: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const [other] = await resolveFriends(db, me, [text(args.other_username)]);
  if (!other) fail('Choose a friend to message.');

  const key = me < other ? `${me}:${other}` : `${other}:${me}`;
  await exec(db, "INSERT INTO conversations (id, kind, direct_key, created_by) VALUES (?, 'direct', ?, ?) ON CONFLICT (direct_key) DO NOTHING", uuid(), key, me);
  const conversation = (await one<{ id: string }>(db, 'SELECT id FROM conversations WHERE direct_key = ?', key))!.id;
  await exec(
    db,
    "INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?1, ?2, 'member'), (?1, ?3, 'member') ON CONFLICT DO NOTHING",
    conversation,
    me,
    other,
  );
  ctx.notify([me, other], { type: 'members', conversationId: conversation });
  return conversation;
};

export const create_group_conversation: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const members = await resolveFriends(db, me, textArray(args.member_usernames));
  const title = btrim(text(args.group_title));
  if (!title) fail('Give the group a name.');
  if (chars(title) > 60) fail('Group names can be up to 60 characters.');
  if (members.length < 1) fail('Add at least one friend to the group.');
  if (members.length > 49) fail('Groups can have up to 50 people.');
  const today = await one<{ n: number }>(
    db,
    "SELECT count(*) AS n FROM conversations WHERE created_by = ? AND kind = 'group' AND created_at > ?",
    me,
    agoIso(DAY),
  );
  if ((today?.n ?? 0) >= 10) fail('You have made a lot of groups today. Try again tomorrow.');

  const conversation = uuid();
  await db.batch([
    db.prepare("INSERT INTO conversations (id, kind, title, created_by) VALUES (?, 'group', ?, ?)").bind(conversation, title, me),
    db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'owner')").bind(conversation, me),
    ...members.map((member) =>
      db.prepare("INSERT INTO conversation_members (conversation_id, user_id, role) VALUES (?, ?, 'member')").bind(conversation, member),
    ),
  ]);
  await systemMessage(ctx, conversation, `${await chatUsername(db, me)} created the group`);
  return conversation;
};

export const add_group_members: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  const members = await resolveFriends(db, me, textArray(args.member_usernames));
  const inGroup = await one(
    db,
    "SELECT 1 AS ok FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = ? WHERE c.id = ? AND c.kind = 'group'",
    me,
    conversation,
  );
  if (!inGroup) fail('That group does not exist or you are not in it.');
  const count = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM conversation_members WHERE conversation_id = ?', conversation);
  if ((count?.n ?? 0) + members.length > 50) fail('Groups can have up to 50 people.');

  const myName = await chatUsername(db, me);
  for (const added of members) {
    const changed = await exec(db, 'INSERT INTO conversation_members (conversation_id, user_id) VALUES (?, ?) ON CONFLICT DO NOTHING', conversation, added);
    if (changed) await systemMessage(ctx, conversation, `${myName} added ${await chatUsername(db, added)}`);
  }
  return null;
};

export const remove_group_member: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  const member = id(args.member, 'member');
  const owner = await one(
    db,
    "SELECT 1 AS ok FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id WHERE m.conversation_id = ? AND m.user_id = ? AND m.role = 'owner' AND c.kind = 'group'",
    conversation,
    me,
  );
  if (!owner) fail('Only the group owner can remove people.');
  if (member === me) fail('Use "Leave group" to leave your own group.');
  const changed = await exec(db, 'DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversation, member);
  if (changed) {
    await systemMessage(ctx, conversation, `${await chatUsername(db, me)} removed ${await chatUsername(db, member)}`, [member]);
  }
  return null;
};

export const rename_group: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  const title = btrim(text(args.new_title));
  if (!title || chars(title) > 60) fail('Group names need 1–60 characters.');
  const changed = await exec(
    db,
    `UPDATE conversations SET title = ? WHERE id = ? AND kind = 'group'
       AND EXISTS (SELECT 1 FROM conversation_members m WHERE m.conversation_id = conversations.id AND m.user_id = ? AND m.role = 'owner')`,
    title,
    conversation,
    me,
  );
  if (!changed) fail('Only the group owner can rename it.');
  await systemMessage(ctx, conversation, `${await chatUsername(db, me)} renamed the group to "${title}"`);
  return null;
};

export const leave_group: RpcFunction = async (ctx, args) => {
  // Like the original, leaving only needs a login, not a username.
  if (!ctx.user) fail('You must be signed in to do that.', 401);
  const me = ctx.user.id;
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  const mine = await one<{ role: string }>(
    db,
    "SELECT m.role FROM conversation_members m JOIN conversations c ON c.id = m.conversation_id WHERE m.conversation_id = ? AND m.user_id = ? AND c.kind = 'group'",
    conversation,
    me,
  );
  if (!mine) fail('That group does not exist or you are not in it.');
  const name = await chatUsername(db, me);
  await exec(db, 'DELETE FROM conversation_members WHERE conversation_id = ? AND user_id = ?', conversation, me);

  const remaining = await memberIds(db, conversation);
  if (!remaining.length) {
    await exec(db, 'DELETE FROM conversations WHERE id = ?', conversation);
    ctx.notify([me], { type: 'members', conversationId: conversation });
    return null;
  }
  if (mine.role === 'owner') {
    await exec(
      db,
      `UPDATE conversation_members SET role = 'owner' WHERE conversation_id = ?1 AND user_id = (
         SELECT user_id FROM conversation_members WHERE conversation_id = ?1 ORDER BY joined_at, user_id LIMIT 1)`,
      conversation,
    );
  }
  await systemMessage(ctx, conversation, `${name} left the group`, [me]);
  return null;
};

export const send_message: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  const body = btrim(text(args.message_body));
  const formId = optionalInteger(args.shared_form_id, 'shared_form_id');

  const convo = await one<{ kind: string }>(
    db,
    'SELECT c.kind FROM conversations c JOIN conversation_members m ON m.conversation_id = c.id AND m.user_id = ? WHERE c.id = ?',
    me,
    conversation,
  );
  if (!convo) fail('That chat does not exist or you are not in it.');
  if (!body && formId == null) fail('Type a message first.');
  if (chars(body) > 2000) fail('Messages can be up to 2,000 characters.');
  if (formId != null && !(await knownFormIds(ctx.env)).has(formId)) fail('That Pokémon is not in the DeviDex catalogue.');

  const recent = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM messages WHERE sender_id = ? AND created_at > ?', me, agoIso(MINUTE));
  if ((recent?.n ?? 0) >= 20) fail('Slow down a little. You can send 20 messages a minute.');

  if (convo.kind === 'direct') {
    const other = await one<{ user_id: string }>(db, 'SELECT user_id FROM conversation_members WHERE conversation_id = ? AND user_id <> ?', conversation, me);
    if (!other || !(await areFriends(db, me, other.user_id)) || (await blockedBetween(db, me, other.user_id))) {
      fail('You can only message friends. Add them again to keep chatting.');
    }
  }

  const now = nowIso();
  const shiny = args.shared_shiny === true && formId != null ? 1 : 0;
  const [inserted] = await db.batch([
    db.prepare(`INSERT INTO messages (id, conversation_id, sender_id, body, pokemon_form_id, pokemon_shiny, created_at) VALUES (?, ?, ?, ?, ?, ?, ?) RETURNING ${MESSAGE_COLUMNS}`)
      .bind(uuid(), conversation, me, body, formId, shiny, now),
    db.prepare('UPDATE conversations SET last_message_at = ? WHERE id = ?').bind(now, conversation),
    db.prepare('UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?').bind(now, conversation, me),
  ]);
  const saved = messageJson((inserted.results as MessageRow[])[0]);
  ctx.notify(await memberIds(db, conversation), { type: 'message', conversationId: conversation, message: saved });
  return saved;
};

export const delete_message: RpcFunction = async (ctx, args) => {
  if (!ctx.user) fail('You can only delete your own messages.');
  const db = ctx.env.DB;
  const saved = await db
    .prepare(
      `UPDATE messages SET body = '', pokemon_form_id = NULL, pokemon_shiny = 0, deleted_at = ?
       WHERE id = ? AND sender_id = ? AND kind = 'text' AND deleted_at IS NULL RETURNING ${MESSAGE_COLUMNS}`,
    )
    .bind(nowIso(), id(args.message, 'message'), ctx.user.id)
    .first<MessageRow>();
  if (!saved) fail('You can only delete your own messages.');
  ctx.notify(await memberIds(db, saved.conversation_id), { type: 'message', conversationId: saved.conversation_id, message: messageJson(saved) });
  return null;
};

export const mark_conversation_read: RpcFunction = async (ctx, args) => {
  if (!ctx.user) return null;
  await exec(ctx.env.DB, 'UPDATE conversation_members SET last_read_at = ? WHERE conversation_id = ? AND user_id = ?', nowIso(), id(args.conversation, 'chat'), ctx.user.id);
  return null;
};

/** Newest-last page of messages (replaces reading the messages table, which RLS limited to members). */
export const get_messages: RpcFunction = async (ctx, args) => {
  if (!ctx.user) fail('You must be signed in to do that.', 401);
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  if (!(await isMember(db, conversation, ctx.user.id))) return [];
  const limit = Math.min(Math.max(optionalInteger(args.page_limit) ?? 50, 1), 200);
  const before = args.before == null ? null : text(args.before);
  const list = await rows<MessageRow>(
    db,
    `SELECT ${MESSAGE_COLUMNS} FROM messages WHERE conversation_id = ? AND (? IS NULL OR created_at < ?) ORDER BY created_at DESC LIMIT ?`,
    conversation,
    before,
    before,
    limit,
  );
  return list.map(messageJson).reverse();
};

export const get_my_conversations: RpcFunction = async (ctx) => {
  if (!ctx.user) return [];
  const me = ctx.user.id;
  const db = ctx.env.DB;
  const list = await rows<Record<string, unknown>>(
    db,
    `SELECT c.id AS conversation_id, c.kind, c.title, c.last_message_at, mine.role AS my_role, mine.last_read_at,
            (SELECT count(*) FROM conversation_members x WHERE x.conversation_id = c.id) AS member_count,
            other.id AS other_user_id, other.username AS other_username, other.display_name AS other_display_name,
            other.avatar_path AS other_avatar_path, other.updated_at AS other_profile_updated_at,
            last_msg.body AS last_message_body, last_msg.kind AS last_message_kind,
            last_msg.deleted_at AS last_message_deleted_at, last_msg.id AS last_message_id, sender.username AS last_message_sender_username,
            (SELECT count(*) FROM messages u
              WHERE u.conversation_id = c.id AND u.created_at > mine.last_read_at
                AND u.sender_id IS NOT ?1 AND u.deleted_at IS NULL
                AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = u.sender_id)) AS unread_count
     FROM conversation_members mine
     JOIN conversations c ON c.id = mine.conversation_id
     LEFT JOIN profiles other ON c.kind = 'direct' AND other.id = (
       SELECT om.user_id FROM conversation_members om WHERE om.conversation_id = c.id AND om.user_id <> ?1 LIMIT 1)
     LEFT JOIN messages last_msg ON last_msg.id = (
       SELECT msg.id FROM messages msg
       WHERE msg.conversation_id = c.id
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = msg.sender_id)
       ORDER BY msg.created_at DESC LIMIT 1)
     LEFT JOIN profiles sender ON sender.id = last_msg.sender_id
     WHERE mine.user_id = ?1
     ORDER BY c.last_message_at DESC`,
    me,
  );

  const out = [];
  for (const row of list) {
    let canMessage = true;
    if (row.kind === 'direct') {
      const other = row.other_user_id as string | null;
      canMessage = Boolean(other) && (await areFriends(db, me, other!)) && !(await blockedBetween(db, me, other));
    }
    out.push({
      conversation_id: row.conversation_id,
      kind: row.kind,
      title: row.title,
      member_count: row.member_count,
      my_role: row.my_role,
      other_user_id: row.other_user_id,
      other_username: row.other_username,
      other_display_name: row.other_display_name,
      other_avatar_path: row.other_avatar_path,
      other_profile_updated_at: row.other_profile_updated_at,
      can_message: canMessage,
      last_message_at: row.last_message_at,
      last_message_body: row.last_message_body == null ? null : left(String(row.last_message_body), 160),
      last_message_kind: row.last_message_kind ?? null,
      last_message_deleted: row.last_message_id != null && row.last_message_deleted_at != null,
      last_message_sender_username: row.last_message_sender_username ?? null,
      unread_count: row.unread_count,
    });
  }
  return out;
};

export const get_conversation_members: RpcFunction = async (ctx, args) => {
  if (!ctx.user) return [];
  const me = ctx.user.id;
  const db = ctx.env.DB;
  const conversation = id(args.conversation, 'chat');
  if (!(await isMember(db, conversation, me))) return [];
  const list = await rows<Record<string, unknown>>(
    db,
    `SELECT p.id AS user_id, p.username, p.display_name, p.avatar_path, p.updated_at AS profile_updated_at, m.role, m.joined_at
     FROM conversation_members m JOIN profiles p ON p.id = m.user_id
     WHERE m.conversation_id = ?
     ORDER BY m.role = 'owner' DESC, lower(p.username)`,
    conversation,
  );
  const out = [];
  for (const row of list) {
    out.push({ ...row, is_friend: row.user_id === me || (await areFriends(db, me, String(row.user_id))) });
  }
  return out;
};

export const get_unread_conversation_count: RpcFunction = async (ctx) => {
  if (!ctx.user) return 0;
  const row = await one<{ n: number }>(
    ctx.env.DB,
    `SELECT count(*) AS n FROM conversation_members mine
     WHERE mine.user_id = ?1 AND EXISTS (
       SELECT 1 FROM messages u
       WHERE u.conversation_id = mine.conversation_id AND u.created_at > mine.last_read_at
         AND u.sender_id IS NOT ?1 AND u.deleted_at IS NULL
         AND NOT EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = u.sender_id))`,
    ctx.user.id,
  );
  return row?.n ?? 0;
};
