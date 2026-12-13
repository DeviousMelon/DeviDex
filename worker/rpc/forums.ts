// Forums and reports. Ported from supabase/migrations 014 and 017.
// Reading works signed out; writing needs an account with a username.

import { knownFormIds } from '../catalog';
import {
  type RpcContext,
  type RpcFunction,
  DAY,
  HOUR,
  agoIso,
  blockedBetween,
  bool,
  btrim,
  chars,
  exec,
  fail,
  id,
  integer,
  isAdmin,
  left,
  nowIso,
  one,
  optionalId,
  optionalInteger,
  rows,
  socialUser,
  text,
  uuid,
} from './common';

type PostRow = Record<string, unknown> & {
  id: string; score: number; created_at: string; is_pinned: number; admin_only_posts: number; deleted_at: string | null;
};

const POST_SELECT = `
  SELECT p.id, c.slug AS category_slug, c.name AS category_name, c.admin_only_posts,
         p.title, p.body, p.pokemon_form_id, p.is_pinned, p.is_locked, p.score, p.comment_count,
         p.created_at, p.edited_at, p.last_activity_at, p.deleted_at, p.removed_by_admin,
         a.id AS a_id, a.username AS a_username, a.display_name AS a_display_name,
         a.avatar_path AS a_avatar_path, a.updated_at AS a_updated_at, a.role AS a_role,
         EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = p.author_id) AS author_blocked,
         (SELECT v.value FROM forum_post_votes v WHERE v.post_id = p.id AND v.user_id = ?1) AS my_vote
  FROM forum_posts p
  JOIN forum_categories c ON c.id = p.category_id
  LEFT JOIN profiles a ON a.id = p.author_id`;

/** forum_post_rows(): hides a deleted post's content and author. */
function postJson(row: PostRow) {
  const live = row.deleted_at == null;
  return {
    id: row.id,
    category_slug: row.category_slug,
    category_name: row.category_name,
    title: live ? row.title : '[deleted]',
    body: live ? row.body : '',
    pokemon_form_id: live ? row.pokemon_form_id : null,
    is_pinned: bool(row.is_pinned),
    is_locked: bool(row.is_locked),
    score: row.score,
    comment_count: row.comment_count,
    created_at: row.created_at,
    edited_at: row.edited_at,
    last_activity_at: row.last_activity_at,
    is_deleted: !live,
    removed_by_admin: bool(row.removed_by_admin),
    author_id: live ? row.a_id : null,
    author_username: live ? row.a_username : null,
    author_display_name: live ? row.a_display_name : null,
    author_avatar_path: live ? row.a_avatar_path : null,
    author_profile_updated_at: live ? row.a_updated_at : null,
    author_is_admin: live && row.a_role === 'admin',
    author_blocked: bool(row.author_blocked),
    my_vote: row.my_vote ?? null,
  };
}

export const list_forum_categories: RpcFunction = async (ctx) => {
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    `SELECT c.id, c.slug, c.name, c.description, c.admin_only_posts,
            count(p.id) AS post_count, max(p.last_activity_at) AS last_activity_at
     FROM forum_categories c
     LEFT JOIN forum_posts p ON p.category_id = c.id AND p.deleted_at IS NULL
     GROUP BY c.id
     ORDER BY c.sort_order, c.name`,
  );
  return list.map((row) => ({ ...row, admin_only_posts: bool(row.admin_only_posts) }));
};

export const list_forum_posts: RpcFunction = async (ctx, args) => {
  const viewer = ctx.user?.id ?? null;
  const category = args.category_slug == null ? null : btrim(text(args.category_slug)) || null;
  const sort = args.sort_by === 'top' || args.sort_by === 'new' ? args.sort_by : 'hot';
  const limit = Math.max(1, Math.min(optionalInteger(args.page_limit) ?? 25, 100));
  const offset = Math.max(0, optionalInteger(args.page_offset) ?? 0);

  // SQLite has no power(), so the "hot" ranking runs here. It needs every
  // live post in the listing, which is fine at forum sizes like DeviDex's.
  const list = await rows<PostRow>(
    ctx.env.DB,
    `${POST_SELECT} WHERE p.deleted_at IS NULL AND (?2 IS NULL OR c.slug = ?2)`,
    viewer,
    category,
  );

  const now = Date.now();
  const pinnedFirst = (row: PostRow) => (bool(row.is_pinned) && (category != null || bool(row.admin_only_posts)) ? 0 : 1);
  const rank = (row: PostRow) => {
    const created = Date.parse(row.created_at);
    if (sort === 'top') return -row.score;
    if (sort === 'new') return -created;
    const hours = (now - created) / 3_600_000;
    return -((row.score + 1) / Math.pow(hours + 2, 1.5));
  };
  list.sort((a, b) => pinnedFirst(a) - pinnedFirst(b) || rank(a) - rank(b) || Date.parse(b.created_at) - Date.parse(a.created_at));
  return list.slice(offset, offset + limit).map(postJson);
};

export const get_forum_post: RpcFunction = async (ctx, args) => {
  const row = await one<PostRow>(ctx.env.DB, `${POST_SELECT} WHERE p.id = ?2`, ctx.user?.id ?? null, id(args.post, 'post'));
  return row ? [postJson(row)] : [];
};

export const get_forum_comments: RpcFunction = async (ctx, args) => {
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    `SELECT cm.id, cm.parent_id, cm.body, cm.depth, cm.score, cm.created_at, cm.edited_at, cm.deleted_at, cm.removed_by_admin,
            a.id AS a_id, a.username AS a_username, a.display_name AS a_display_name,
            a.avatar_path AS a_avatar_path, a.updated_at AS a_updated_at, a.role AS a_role,
            EXISTS (SELECT 1 FROM user_blocks b WHERE b.blocker_id = ?1 AND b.blocked_id = cm.author_id) AS author_blocked,
            (SELECT v.value FROM forum_comment_votes v WHERE v.comment_id = cm.id AND v.user_id = ?1) AS my_vote
     FROM forum_comments cm LEFT JOIN profiles a ON a.id = cm.author_id
     WHERE cm.post_id = ?2 ORDER BY cm.created_at LIMIT 2000`,
    ctx.user?.id ?? null,
    id(args.post, 'post'),
  );
  return list.map((row) => {
    const live = row.deleted_at == null;
    return {
      id: row.id,
      parent_id: row.parent_id,
      body: live ? row.body : '',
      depth: row.depth,
      score: row.score,
      created_at: row.created_at,
      edited_at: row.edited_at,
      is_deleted: !live,
      removed_by_admin: bool(row.removed_by_admin),
      author_id: live ? row.a_id : null,
      author_username: live ? row.a_username : null,
      author_display_name: live ? row.a_display_name : null,
      author_avatar_path: live ? row.a_avatar_path : null,
      author_profile_updated_at: live ? row.a_updated_at : null,
      author_is_admin: live && row.a_role === 'admin',
      author_blocked: bool(row.author_blocked),
      my_vote: row.my_vote ?? null,
    };
  });
};

export const create_forum_post: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const category = await one<{ id: number; name: string; admin_only_posts: number }>(
    db,
    'SELECT id, name, admin_only_posts FROM forum_categories WHERE slug = ?',
    text(args.category),
  );
  if (!category) fail('That forum does not exist.');
  if (bool(category.admin_only_posts) && !(await isAdmin(ctx))) fail(`Only admins can post in ${category.name}.`);
  const title = btrim(text(args.post_title));
  const body = btrim(text(args.post_body));
  const formId = optionalInteger(args.shared_form_id, 'shared_form_id');
  if (chars(title) < 3 || chars(title) > 120) fail('Titles need 3–120 characters.');
  if (chars(body) > 10000) fail('Posts can be up to 10,000 characters.');
  if (formId != null && !(await knownFormIds(ctx.env)).has(formId)) fail('That Pokémon is not in the DeviDex catalogue.');
  const recent = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM forum_posts WHERE author_id = ? AND created_at > ?', me, agoIso(HOUR));
  if ((recent?.n ?? 0) >= 5) fail('You can post 5 times an hour. Try again a bit later.');

  const postId = uuid();
  await exec(
    db,
    'INSERT INTO forum_posts (id, category_id, author_id, title, body, pokemon_form_id) VALUES (?, ?, ?, ?, ?, ?)',
    postId,
    category.id,
    me,
    title,
    body,
    formId,
  );
  return postId;
};

export const create_forum_comment: RpcFunction = async (ctx, args) => {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const postId = id(args.post, 'post');
  const parentId = optionalId(args.parent, 'comment');
  const body = btrim(text(args.comment_body));

  const post = await one<{ author_id: string | null; is_locked: number; deleted_at: string | null }>(
    db,
    'SELECT author_id, is_locked, deleted_at FROM forum_posts WHERE id = ?',
    postId,
  );
  if (!post || post.deleted_at) fail('That post no longer exists.');
  if (bool(post.is_locked) && !(await isAdmin(ctx))) fail('This post is locked, so it is not taking new comments.');
  if (!body) fail('Write something first.');
  if (chars(body) > 5000) fail('Comments can be up to 5,000 characters.');

  let parent: { id: string; parent_id: string | null; author_id: string | null; depth: number; deleted_at: string | null } | null = null;
  if (parentId) {
    parent = await one(db, 'SELECT id, parent_id, author_id, depth, deleted_at FROM forum_comments WHERE id = ? AND post_id = ?', parentId, postId);
    if (!parent) fail('The comment you replied to no longer exists.');
    if (parent.deleted_at) fail('You cannot reply to a deleted comment.');
  }
  // Blocking works both ways in replies.
  if (await blockedBetween(db, me, parent ? parent.author_id : post.author_id)) fail('You cannot reply to this person.');
  const recent = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM forum_comments WHERE author_id = ? AND created_at > ?', me, agoIso(HOUR));
  if ((recent?.n ?? 0) >= 60) fail('You have commented a lot this hour. Take a breather.');

  const commentId = uuid();
  // Very deep threads attach to the deepest allowed level instead of failing.
  const attachTo = parent && parent.depth >= 8 ? parent.parent_id : parentId;
  const depth = parent ? Math.min(parent.depth + 1, 8) : 0;
  await db.batch([
    db.prepare('INSERT INTO forum_comments (id, post_id, parent_id, author_id, body, depth) VALUES (?, ?, ?, ?, ?, ?)')
      .bind(commentId, postId, attachTo, me, body, depth),
    db.prepare('UPDATE forum_posts SET comment_count = comment_count + 1, last_activity_at = ? WHERE id = ?').bind(nowIso(), postId),
  ]);
  return commentId;
};

export const edit_forum_post: RpcFunction = async (ctx, args) => {
  const title = btrim(text(args.post_title));
  const body = btrim(text(args.post_body));
  if (chars(title) < 3 || chars(title) > 120) fail('Titles need 3–120 characters.');
  if (chars(body) > 10000) fail('Posts can be up to 10,000 characters.');
  const changed = ctx.user
    ? await exec(ctx.env.DB, 'UPDATE forum_posts SET title = ?, body = ?, edited_at = ? WHERE id = ? AND author_id = ? AND deleted_at IS NULL',
        title, body, nowIso(), id(args.post, 'post'), ctx.user.id)
    : 0;
  if (!changed) fail('You can only edit your own posts.');
  return null;
};

export const edit_forum_comment: RpcFunction = async (ctx, args) => {
  const body = btrim(text(args.comment_body));
  if (!body || chars(body) > 5000) fail('Comments need 1–5,000 characters.');
  const changed = ctx.user
    ? await exec(ctx.env.DB, 'UPDATE forum_comments SET body = ?, edited_at = ? WHERE id = ? AND author_id = ? AND deleted_at IS NULL',
        body, nowIso(), id(args.comment, 'comment'), ctx.user.id)
    : 0;
  if (!changed) fail('You can only edit your own comments.');
  return null;
};

export const delete_forum_post: RpcFunction = async (ctx, args) => {
  const changed = ctx.user
    ? await exec(ctx.env.DB, 'UPDATE forum_posts SET deleted_at = ?, is_pinned = 0 WHERE id = ? AND author_id = ? AND deleted_at IS NULL',
        nowIso(), id(args.post, 'post'), ctx.user.id)
    : 0;
  if (!changed) fail('You can only delete your own posts.');
  return null;
};

/** Soft-deletes a comment and keeps the post's comment count right. */
async function softDeleteComment(ctx: RpcContext, commentId: string, by: { authorId: string } | 'admin') {
  const db = ctx.env.DB;
  const row = by === 'admin'
    ? await db.prepare('UPDATE forum_comments SET deleted_at = ?, removed_by_admin = 1 WHERE id = ? AND deleted_at IS NULL RETURNING post_id')
        .bind(nowIso(), commentId).first<{ post_id: string }>()
    : await db.prepare('UPDATE forum_comments SET deleted_at = ? WHERE id = ? AND author_id = ? AND deleted_at IS NULL RETURNING post_id')
        .bind(nowIso(), commentId, by.authorId).first<{ post_id: string }>();
  if (row) await exec(db, 'UPDATE forum_posts SET comment_count = max(comment_count - 1, 0) WHERE id = ?', row.post_id);
  return row;
}

export const delete_forum_comment: RpcFunction = async (ctx, args) => {
  const row = ctx.user ? await softDeleteComment(ctx, id(args.comment, 'comment'), { authorId: ctx.user.id }) : null;
  if (!row) fail('You can only delete your own comments.');
  return null;
};

async function vote(ctx: RpcContext, args: Record<string, unknown>, kind: 'post' | 'comment') {
  const me = await socialUser(ctx);
  const db = ctx.env.DB;
  const value = integer(args.vote, 'vote');
  if (![-1, 0, 1].includes(value)) fail('Votes are +1, -1 or 0.');
  const target = id(kind === 'post' ? args.post : args.comment, kind);
  const table = kind === 'post' ? 'forum_posts' : 'forum_comments';
  const votes = kind === 'post' ? 'forum_post_votes' : 'forum_comment_votes';
  const key = kind === 'post' ? 'post_id' : 'comment_id';

  if (!(await one(db, `SELECT 1 AS ok FROM ${table} WHERE id = ? AND deleted_at IS NULL`, target))) {
    fail(kind === 'post' ? 'That post no longer exists.' : 'That comment no longer exists.');
  }
  const previous = (await one<{ value: number }>(db, `SELECT value FROM ${votes} WHERE ${key} = ? AND user_id = ?`, target, me))?.value ?? 0;
  const [, updated] = await db.batch([
    value === 0
      ? db.prepare(`DELETE FROM ${votes} WHERE ${key} = ? AND user_id = ?`).bind(target, me)
      : db.prepare(`INSERT INTO ${votes} (${key}, user_id, value) VALUES (?, ?, ?) ON CONFLICT (${key}, user_id) DO UPDATE SET value = excluded.value`).bind(target, me, value),
    db.prepare(`UPDATE ${table} SET score = score + ? WHERE id = ? RETURNING score`).bind(value - previous, target),
  ]);
  return (updated.results as Array<{ score: number }>)[0]?.score ?? null;
}

export const vote_forum_post: RpcFunction = (ctx, args) => vote(ctx, args, 'post');
export const vote_forum_comment: RpcFunction = (ctx, args) => vote(ctx, args, 'comment');

export const admin_set_forum_post_flags: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can pin or lock posts.');
  const pinned = args.pinned == null ? null : args.pinned === true ? 1 : 0;
  const locked = args.locked == null ? null : args.locked === true ? 1 : 0;
  const changed = await exec(
    ctx.env.DB,
    'UPDATE forum_posts SET is_pinned = coalesce(?, is_pinned), is_locked = coalesce(?, is_locked) WHERE id = ? AND deleted_at IS NULL',
    pinned,
    locked,
    id(args.post, 'post'),
  );
  if (!changed) fail('That post no longer exists.');
  return null;
};

export const admin_remove_forum_content: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can remove forum content.');
  const target = id(args.content, 'content');
  if (args.content_kind === 'post') {
    await exec(ctx.env.DB, 'UPDATE forum_posts SET deleted_at = coalesce(deleted_at, ?), removed_by_admin = 1, is_pinned = 0 WHERE id = ?', nowIso(), target);
  } else if (args.content_kind === 'comment') {
    await softDeleteComment(ctx, target, 'admin');
  } else {
    fail('Unknown content type.');
  }
  return null;
};

// ---------------------------------------------------------------------------
// Reports

const REASONS = new Set(['spam', 'harassment', 'inappropriate', 'scam', 'impersonation', 'other']);

export const submit_report: RpcFunction = async (ctx, args) => {
  if (!ctx.user) fail('You must be signed in to report something.', 401);
  const me = ctx.user.id;
  const db = ctx.env.DB;
  const today = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM reports WHERE reporter_id = ? AND created_at > ?', me, agoIso(DAY));
  if ((today?.n ?? 0) >= 20) fail('You have sent a lot of reports today. Try again tomorrow.');

  const type = text(args.report_target_type);
  const targetId = id(args.report_target_id, 'report target');
  const reason = text(args.report_reason);
  let found: { offender: string | null; name: string | null; snapshot: string | null } | null = null;

  if (type === 'user') {
    found = await one(db, 'SELECT id AS offender, username AS name, NULL AS snapshot FROM profiles WHERE id = ?', targetId);
  } else if (type === 'message') {
    found = await one(
      db,
      `SELECT msg.sender_id AS offender, p.username AS name, msg.body AS snapshot
       FROM messages msg
       LEFT JOIN profiles p ON p.id = msg.sender_id
       JOIN conversation_members m ON m.conversation_id = msg.conversation_id AND m.user_id = ?
       WHERE msg.id = ? AND msg.kind = 'text' AND msg.deleted_at IS NULL`,
      me,
      targetId,
    );
  } else if (type === 'forum_post') {
    found = await one(
      db,
      `SELECT fp.author_id AS offender, p.username AS name, fp.title || char(10) || char(10) || fp.body AS snapshot
       FROM forum_posts fp LEFT JOIN profiles p ON p.id = fp.author_id WHERE fp.id = ? AND fp.deleted_at IS NULL`,
      targetId,
    );
  } else if (type === 'forum_comment') {
    found = await one(
      db,
      `SELECT fc.author_id AS offender, p.username AS name, fc.body AS snapshot
       FROM forum_comments fc LEFT JOIN profiles p ON p.id = fc.author_id WHERE fc.id = ? AND fc.deleted_at IS NULL`,
      targetId,
    );
  } else {
    fail('That kind of report is not supported.');
  }

  if (!found?.offender) fail('That no longer exists, or you cannot see it.');
  if (found.offender === me) fail('You cannot report yourself.');
  if (!REASONS.has(reason)) fail('Pick a reason for the report.');
  const details = btrim(text(args.report_details)) || null;
  if (details && chars(details) > 1000) fail('Keep the details under 1,000 characters.');

  const reportId = uuid();
  try {
    await exec(
      db,
      `INSERT INTO reports (id, reporter_id, target_type, target_id, target_user_id, target_username, content_snapshot, reason, details)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      reportId,
      me,
      type,
      targetId,
      found.offender,
      found.name,
      found.snapshot == null ? null : left(found.snapshot, 4000),
      reason,
      details,
    );
    return reportId;
  } catch (error) {
    if (!String(error).includes('UNIQUE')) throw error;
    // Already reported and still open: hand back the existing report.
    const open = await one<{ id: string }>(
      db,
      "SELECT id FROM reports WHERE reporter_id = ? AND target_type = ? AND target_id = ? AND status = 'open'",
      me,
      type,
      targetId,
    );
    return open?.id ?? null;
  }
};

export const get_reports: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can view reports.');
  const status = args.status_filter == null ? 'open' : text(args.status_filter);
  return rows(
    ctx.env.DB,
    `SELECT r.id, r.target_type, r.target_id, r.target_user_id, coalesce(tp.username, r.target_username) AS target_username,
            r.content_snapshot, r.reason, r.details, r.status, r.admin_note, r.created_at, r.resolved_at,
            rp.username AS reporter_username, ap.username AS resolved_by_username
     FROM reports r
     LEFT JOIN profiles tp ON tp.id = r.target_user_id
     LEFT JOIN profiles rp ON rp.id = r.reporter_id
     LEFT JOIN profiles ap ON ap.id = r.resolved_by
     WHERE ? = 'all' OR r.status = ?
     ORDER BY r.created_at DESC LIMIT 200`,
    status,
    status,
  );
};

export const resolve_report: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can resolve reports.');
  const status = text(args.new_status);
  if (!['open', 'actioned', 'dismissed'].includes(status)) fail('Unknown report status.');
  const note = btrim(text(args.note)) || null;
  if (note && chars(note) > 1000) fail('Keep the note under 1,000 characters.');
  const open = status === 'open';
  const changed = await exec(
    ctx.env.DB,
    'UPDATE reports SET status = ?, admin_note = ?, resolved_at = ?, resolved_by = ? WHERE id = ?',
    status,
    note,
    open ? null : nowIso(),
    open ? null : ctx.user!.id,
    id(args.report_id, 'report'),
  );
  if (!changed) fail('That report no longer exists.');
  return null;
};
