// Collection progress, saved collection setups, trade list, backups and
// account data. Ported from supabase/migrations 009, 011, 013 and 016, plus
// the table reads and writes the site used to make directly (which Supabase's
// row-level security limited to your own rows; here every query filters on the
// signed-in user's id).

import { formsById, formsBySlug, gamesById, gamesBySlug, knownFormIds, speciesById, speciesBySlug } from '../catalog';
import {
  type RpcFunction,
  bool,
  boolean,
  btrim,
  chars,
  exec,
  fail,
  id,
  integer,
  nowIso,
  one,
  optionalInteger,
  rows,
  signedIn,
  text,
  uuid,
} from './common';

const flag = (value: boolean) => (value ? 1 : 0);

// ---------------------------------------------------------------------------
// Progress: National Dex, Game Dex species, Game Dex forms

type ProgressKind = 'national' | 'game' | 'game_form';

const PROGRESS = {
  national: { table: 'collection_progress', keys: ['form_id'] },
  game: { table: 'game_collection_progress', keys: ['game_id', 'species_id'] },
  game_form: { table: 'game_form_collection_progress', keys: ['game_id', 'form_id'] },
} as const;

function progressKind(value: unknown): ProgressKind {
  if (value === 'national' || value === 'game' || value === 'game_form') return value;
  fail('Unknown progress kind.');
}

/** All of your rows of one kind (optionally one game's). Booleans as true/false. */
export const get_my_progress: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const kind = progressKind(args.kind);
  const { table, keys } = PROGRESS[kind];
  const gameId = optionalInteger(args.game_id, 'game_id');
  const gameIds = Array.isArray(args.game_ids) ? args.game_ids.map((g) => integer(g, 'game_id')) : null;
  const ownedOnly = args.owned_only === true;

  let sql = `SELECT ${keys.join(', ')}, normal_owned, shiny_owned, notes FROM ${table} WHERE user_id = ?`;
  const values: unknown[] = [me];
  if (kind !== 'national' && gameId != null) {
    sql += ' AND game_id = ?';
    values.push(gameId);
  }
  if (kind !== 'national' && gameIds) {
    if (!gameIds.length) return [];
    if (gameIds.length > 90) fail('Too many games at once.');
    sql += ` AND game_id IN (${gameIds.map(() => '?').join(', ')})`;
    values.push(...gameIds);
  }
  if (ownedOnly) sql += ' AND (normal_owned = 1 OR shiny_owned = 1)';
  sql += ` ORDER BY ${keys.join(', ')}`;

  const list = await rows<Record<string, unknown>>(ctx.env.DB, sql, ...values);
  return list.map((row) => ({ ...row, normal_owned: bool(row.normal_owned), shiny_owned: bool(row.shiny_owned) }));
};

/**
 * Ticks or unticks one entry. "Owns nothing" deletes the row unless it has a
 * note, in which case the row stays but unticked (the October fix: never lose
 * a note, never let an unticked Pokémon come back ticked). Notes are left as
 * they are unless the call sends them.
 */
export const set_progress: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const kind = progressKind(args.kind);
  const { table, keys } = PROGRESS[kind];
  const normal = boolean(args.normal_owned, 'normal_owned');
  const shiny = boolean(args.shiny_owned, 'shiny_owned');

  const keyValues: number[] = [];
  if (kind === 'national') {
    const formId = integer(args.form_id, 'form_id');
    if (!(await knownFormIds(ctx.env)).has(formId)) fail('That Pokémon form isn’t in the DeviDex catalogue.', 404);
    keyValues.push(formId);
  } else {
    const gameId = integer(args.game_id, 'game_id');
    if (!(await gamesById(ctx.env)).has(gameId)) fail('That game isn’t in the DeviDex catalogue.', 404);
    keyValues.push(gameId);
    if (kind === 'game') {
      const speciesId = integer(args.species_id, 'species_id');
      if (!(await speciesById(ctx.env)).has(speciesId)) fail('That Pokémon isn’t in the DeviDex catalogue.', 404);
      keyValues.push(speciesId);
    } else {
      const formId = integer(args.form_id, 'form_id');
      if (!(await knownFormIds(ctx.env)).has(formId)) fail('That Pokémon form isn’t in the DeviDex catalogue.', 404);
      keyValues.push(formId);
    }
  }

  const where = keys.map((key) => `${key} = ?`).join(' AND ');
  const db = ctx.env.DB;
  if (!normal && !shiny) {
    await db.batch([
      db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND ${where} AND notes IS NULL`).bind(me, ...keyValues),
      db.prepare(`UPDATE ${table} SET normal_owned = 0, shiny_owned = 0 WHERE user_id = ? AND ${where}`).bind(me, ...keyValues),
    ]);
    return null;
  }
  await exec(
    db,
    `INSERT INTO ${table} (user_id, ${keys.join(', ')}, normal_owned, shiny_owned) VALUES (?, ${keys.map(() => '?').join(', ')}, ?, ?)
     ON CONFLICT (user_id, ${keys.join(', ')}) DO UPDATE SET normal_owned = excluded.normal_owned, shiny_owned = excluded.shiny_owned`,
    me,
    ...keyValues,
    flag(normal),
    flag(shiny),
  );
  return null;
};

/** "Last played" for a Game Dex. */
export const touch_game_dex: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const setId = integer(args.set_id, 'set_id');
  const gameId = integer(args.game_id, 'game_id');
  if (!(await gamesById(ctx.env)).has(gameId)) fail('That game isn’t in the DeviDex catalogue.', 404);
  const now = nowIso();
  await exec(
    ctx.env.DB,
    `INSERT INTO game_dex_activity (user_id, set_id, game_id, started_at, last_activity_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (user_id, set_id) DO UPDATE SET game_id = excluded.game_id, last_activity_at = excluded.last_activity_at`,
    me,
    setId,
    gameId,
    now,
    now,
  );
  return null;
};

export const get_my_game_dex_activity: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  return rows(ctx.env.DB, 'SELECT set_id, game_id, started_at, last_activity_at FROM game_dex_activity WHERE user_id = ? ORDER BY last_activity_at DESC', me);
};

/** Deletes your own progress. Saved setups, trade list and profile stay. */
export const clear_my_progress: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const scope = text(args.scope);
  const gameId = scope === 'game' ? integer(args.game_id, 'game_id') : null;
  if (!['national', 'game', 'all'].includes(scope)) fail('Unknown scope.');
  const db = ctx.env.DB;
  const statements: D1PreparedStatement[] = [];
  if (scope === 'national' || scope === 'all') statements.push(db.prepare('DELETE FROM collection_progress WHERE user_id = ?').bind(me));
  if (scope === 'game' || scope === 'all') {
    for (const table of ['game_collection_progress', 'game_form_collection_progress', 'game_dex_activity']) {
      statements.push(
        gameId == null
          ? db.prepare(`DELETE FROM ${table} WHERE user_id = ?`).bind(me)
          : db.prepare(`DELETE FROM ${table} WHERE user_id = ? AND game_id = ?`).bind(me, gameId),
      );
    }
  }
  await db.batch(statements);
  return null;
};

// ---------------------------------------------------------------------------
// Saved collection setups (v1.1) and the form-preferences mirror

const PRESETS = new Set(['standard', 'forms', 'gender-forms', 'shiny', 'shiny-forms', 'battle-forms', 'everything', 'custom']);
const GOALS = new Set(['living', 'shiny', 'both']);
const INCLUDES = ['include_regional', 'include_alternate', 'include_pattern', 'include_gender', 'include_battle', 'include_special'] as const;
const VIEW_COLUMNS = `id, name, preset_id, goal, is_active, ${INCLUDES.join(', ')}, created_at, updated_at`;

function viewJson(row: Record<string, unknown>) {
  const out: Record<string, unknown> = { ...row, is_active: bool(row.is_active) };
  for (const key of INCLUDES) out[key] = bool(row[key]);
  return out;
}

function prefsStatement(db: D1Database, me: string, values: number[]) {
  return db
    .prepare(
      `INSERT INTO user_form_preferences (user_id, ${INCLUDES.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (user_id) DO UPDATE SET ${INCLUDES.map((k) => `${k} = excluded.${k}`).join(', ')}`,
    )
    .bind(me, ...values);
}

export const get_my_collection_setup: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  const db = ctx.env.DB;
  const views = await rows<Record<string, unknown>>(db, `SELECT ${VIEW_COLUMNS} FROM user_collection_views WHERE user_id = ? ORDER BY created_at`, me);
  const prefs = await one<Record<string, unknown>>(db, `SELECT ${INCLUDES.join(', ')} FROM user_form_preferences WHERE user_id = ?`, me);
  return {
    views: views.map(viewJson),
    preferences: prefs && Object.fromEntries(INCLUDES.map((k) => [k, bool(prefs[k])])),
  };
};

export const activate_own_collection_view: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx, 'You must be signed in.');
  const db = ctx.env.DB;
  const candidate = id(args.candidate, 'collection');
  const target = await one<Record<string, number>>(db, 'SELECT * FROM user_collection_views WHERE id = ? AND user_id = ?', candidate, me);
  if (!target) fail('That collection does not belong to this account.');
  await db.batch([
    db.prepare('UPDATE user_collection_views SET is_active = 0 WHERE user_id = ? AND is_active = 1 AND id <> ?').bind(me, candidate),
    db.prepare('UPDATE user_collection_views SET is_active = 1 WHERE id = ? AND user_id = ?').bind(candidate, me),
    prefsStatement(db, me, INCLUDES.map((k) => target[k])),
  ]);
  return null;
};

export const update_own_active_collection_definition: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx, 'You must be signed in.');
  const preset = text(args.p_preset_id);
  const goal = text(args.p_goal);
  if (!PRESETS.has(preset)) fail('Invalid collection preset.');
  if (!GOALS.has(goal)) fail('Invalid collection goal.');
  const values = INCLUDES.map((k) => flag(boolean(args[`p_${k}`], k)));
  const db = ctx.env.DB;
  const active = await one<{ n: number }>(db, 'SELECT count(*) AS n FROM user_collection_views WHERE user_id = ? AND is_active = 1', me);
  if (active?.n !== 1) fail('Your account does not have exactly one active collection setup.');
  await db.batch([
    db.prepare(`UPDATE user_collection_views SET preset_id = ?, goal = ?, ${INCLUDES.map((k) => `${k} = ?`).join(', ')} WHERE user_id = ? AND is_active = 1`)
      .bind(preset, goal, ...values, me),
    prefsStatement(db, me, values),
  ]);
  return null;
};

function viewName(value: unknown) {
  const name = text(value).trim();
  if (chars(name) < 1 || chars(name) > 40) fail('Collection names need 1–40 characters.');
  return name;
}

/** Saves a new setup and makes it the active one. */
export const create_collection_view: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const preset = text(args.preset_id);
  const goal = text(args.goal);
  if (!PRESETS.has(preset)) fail('Invalid collection preset.');
  if (!GOALS.has(goal)) fail('Invalid collection goal.');
  const values = INCLUDES.map((k) => flag(boolean(args[k], k)));
  const newId = uuid();
  try {
    await exec(
      ctx.env.DB,
      `INSERT INTO user_collection_views (id, user_id, name, preset_id, goal, ${INCLUDES.join(', ')}, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)`,
      newId,
      me,
      viewName(args.name),
      preset,
      goal,
      ...values,
    );
  } catch (error) {
    const message = String(error);
    if (message.includes('UNIQUE')) fail('You already have a collection with that name.');
    if (message.includes('up to 20')) fail('DeviDex currently supports up to 20 saved collection setups per account.');
    throw error;
  }
  await activate_own_collection_view(ctx, { candidate: newId });
  const row = await one<Record<string, unknown>>(ctx.env.DB, `SELECT ${VIEW_COLUMNS} FROM user_collection_views WHERE id = ?`, newId);
  return row && viewJson(row);
};

export const rename_collection_view: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  try {
    await exec(ctx.env.DB, 'UPDATE user_collection_views SET name = ? WHERE id = ? AND user_id = ?', viewName(args.name), id(args.id, 'collection'), me);
  } catch (error) {
    if (String(error).includes('UNIQUE')) fail('You already have a collection with that name.');
    throw error;
  }
  return null;
};

export const delete_collection_view: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  await exec(ctx.env.DB, 'DELETE FROM user_collection_views WHERE id = ? AND user_id = ?', id(args.id, 'collection'), me);
  return null;
};

// ---------------------------------------------------------------------------
// Trade list

export const get_my_trade_list: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  const list = await rows<Record<string, unknown>>(ctx.env.DB, 'SELECT form_id, shiny, note, created_at FROM trade_list WHERE user_id = ? ORDER BY created_at DESC', me);
  return list.map((row) => ({ ...row, shiny: bool(row.shiny) }));
};

export const add_to_trade_list: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const formId = integer(args.form_id, 'form_id');
  if (!(await knownFormIds(ctx.env)).has(formId)) fail('That Pokémon form isn’t in the DeviDex catalogue.', 404);
  await exec(ctx.env.DB, 'INSERT INTO trade_list (user_id, form_id, shiny) VALUES (?, ?, ?) ON CONFLICT DO NOTHING', me, formId, flag(boolean(args.shiny, 'shiny')));
  return null;
};

export const update_trade_note: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const note = text(args.note).trim() || null;
  if (note && chars(note) > 140) fail('Trade notes can be up to 140 characters.');
  await exec(ctx.env.DB, 'UPDATE trade_list SET note = ? WHERE user_id = ? AND form_id = ? AND shiny = ?', note, me, integer(args.form_id, 'form_id'), flag(boolean(args.shiny, 'shiny')));
  return null;
};

export const remove_from_trade_list: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  await exec(ctx.env.DB, 'DELETE FROM trade_list WHERE user_id = ? AND form_id = ? AND shiny = ?', me, integer(args.form_id, 'form_id'), flag(boolean(args.shiny, 'shiny')));
  return null;
};

// ---------------------------------------------------------------------------
// Backups

export const export_own_collection_v4: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx, 'You must be signed in to export a collection.');
  const db = ctx.env.DB;
  const [forms, species, games] = await Promise.all([formsById(ctx.env), speciesById(ctx.env), gamesById(ctx.env)]);
  const bySlug = <T extends Record<string, unknown>>(list: T[], key: (row: T) => string) => list.sort((a, b) => (key(a) < key(b) ? -1 : key(a) > key(b) ? 1 : 0));

  const national = (await rows<Record<string, unknown>>(db, 'SELECT form_id, normal_owned, shiny_owned, notes FROM collection_progress WHERE user_id = ?', me))
    .filter((row) => forms.has(Number(row.form_id)))
    .map((row) => ({ form_slug: forms.get(Number(row.form_id))!.slug, normal_owned: bool(row.normal_owned), shiny_owned: bool(row.shiny_owned), notes: row.notes ?? null }));
  const game = (await rows<Record<string, unknown>>(db, 'SELECT game_id, species_id, normal_owned, shiny_owned, notes FROM game_collection_progress WHERE user_id = ?', me))
    .filter((row) => games.has(Number(row.game_id)) && species.has(Number(row.species_id)))
    .map((row) => ({
      game_slug: games.get(Number(row.game_id))!.slug,
      species_slug: species.get(Number(row.species_id))!.slug,
      normal_owned: bool(row.normal_owned),
      shiny_owned: bool(row.shiny_owned),
      notes: row.notes ?? null,
    }));
  const gameForm = (await rows<Record<string, unknown>>(db, 'SELECT game_id, form_id, normal_owned, shiny_owned, notes FROM game_form_collection_progress WHERE user_id = ?', me))
    .filter((row) => games.has(Number(row.game_id)) && forms.has(Number(row.form_id)))
    .map((row) => ({
      game_slug: games.get(Number(row.game_id))!.slug,
      form_slug: forms.get(Number(row.form_id))!.slug,
      normal_owned: bool(row.normal_owned),
      shiny_owned: bool(row.shiny_owned),
      notes: row.notes ?? null,
    }));
  const views = (await rows<Record<string, unknown>>(db, `SELECT name, preset_id, goal, ${INCLUDES.join(', ')}, is_active FROM user_collection_views WHERE user_id = ? ORDER BY created_at, name`, me))
    .map((row) => viewJson(row));

  return {
    national_progress: bySlug(national, (r) => r.form_slug),
    game_progress: bySlug(game, (r) => `${r.game_slug}\u0000${r.species_slug}`),
    game_form_progress: bySlug(gameForm, (r) => `${r.game_slug}\u0000${r.form_slug}`),
    collection_views: views,
  };
};

type ProgressIn = { key: number[]; normal: boolean; shiny: boolean; notes: string | null };

function array(value: unknown, message: string): Record<string, unknown>[] {
  if (!Array.isArray(value) || value.some((row) => !row || typeof row !== 'object')) fail(message);
  return value as Record<string, unknown>[];
}

const cleanKey = (value: unknown) => (typeof value === 'string' ? btrim(value).toLowerCase() : '');

/**
 * Restores any backup version (1–4) in one call, replacing the four
 * restore_own_collection* functions. Older versions are read the way their
 * own function read them; everything is checked before anything is written,
 * and the writes go in one D1 batch, so it all succeeds or fails together.
 */
export const restore_collection: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx, 'You must be signed in to restore a collection.');
  const version = integer(args.version, 'version');
  if (![1, 2, 3, 4].includes(version)) fail('That backup version is not supported by this DeviDex build.');
  const replace = args.replace_existing === true;
  const nationalRows = array(args.national_rows ?? [], 'Collection backup arrays are invalid.');
  const gameRows = array(args.game_rows ?? [], 'Collection backup arrays are invalid.');
  if (nationalRows.length > 10000 || gameRows.length > 50000) fail('Collection backup contains too many rows.');

  const [formSlugs, speciesSlugs, gameSlugs, formIds, speciesIds, gameIds] = await Promise.all([
    formsBySlug(ctx.env), speciesBySlug(ctx.env), gamesBySlug(ctx.env), formsById(ctx.env), speciesById(ctx.env), gamesById(ctx.env),
  ]);

  const national: ProgressIn[] = [];
  const game: ProgressIn[] = [];
  const gameForm: ProgressIn[] = [];
  const notesOf = (row: Record<string, unknown>) => (typeof row.notes === 'string' ? row.notes : null);

  if (version === 1) {
    // v1 stored raw database ids. Its function trusted them; unknown ids are
    // skipped here, since D1 has no foreign keys to the catalogue.
    for (const row of nationalRows) {
      const formId = Number(row.form_id);
      if (formIds.has(formId)) national.push({ key: [formId], normal: row.normal_owned === true, shiny: row.shiny_owned === true, notes: notesOf(row) });
    }
    for (const row of gameRows) {
      const gameId = Number(row.game_id);
      const speciesId = Number(row.species_id);
      if (gameIds.has(gameId) && speciesIds.has(speciesId)) game.push({ key: [gameId, speciesId], normal: row.normal_owned === true, shiny: row.shiny_owned === true, notes: notesOf(row) });
    }
  } else {
    // v2+: stable slugs, strictly checked (restore_own_collection_v2).
    for (const row of nationalRows) {
      if (!cleanKey(row.form_slug) || typeof row.normal_owned !== 'boolean' || typeof row.shiny_owned !== 'boolean') fail('National backup contains an invalid row.');
    }
    for (const row of gameRows) {
      if (!cleanKey(row.game_slug) || !cleanKey(row.species_slug) || typeof row.normal_owned !== 'boolean' || typeof row.shiny_owned !== 'boolean') {
        fail('Game Dex backup contains an invalid row.');
      }
    }
    if (new Set(nationalRows.map((r) => cleanKey(r.form_slug))).size !== nationalRows.length) fail('National backup contains duplicate form keys.');
    if (new Set(gameRows.map((r) => `${cleanKey(r.game_slug)}::${cleanKey(r.species_slug)}`)).size !== gameRows.length) {
      fail('Game Dex backup contains duplicate game/species keys.');
    }
    for (const row of nationalRows) {
      const form = formSlugs.get(cleanKey(row.form_slug));
      if (!form) fail(`Backup references an unknown form: ${String(row.form_slug)}`);
      national.push({ key: [form.id], normal: row.normal_owned as boolean, shiny: row.shiny_owned as boolean, notes: notesOf(row) });
    }
    for (const row of gameRows) {
      const g = gameSlugs.get(cleanKey(row.game_slug));
      if (!g) fail(`Backup references an unknown game: ${String(row.game_slug)}`);
      const s = speciesSlugs.get(cleanKey(row.species_slug));
      if (!s) fail(`Backup references an unknown species: ${String(row.species_slug)}`);
      game.push({ key: [g.id, s.id], normal: row.normal_owned as boolean, shiny: row.shiny_owned as boolean, notes: notesOf(row) });
    }
  }

  // v3+: saved collection setups (restore_own_collection_v3).
  let views: Record<string, unknown>[] = [];
  if (version >= 3) {
    views = array(args.collection_rows, 'Saved collection definitions are invalid.');
    if (views.length < 1 || views.length > 20) fail('A v3 backup must contain between 1 and 20 saved collection definitions.');
    for (const v of views) {
      const name = typeof v.name === 'string' ? btrim(v.name) : '';
      if (chars(name) < 1 || chars(name) > 40 || !PRESETS.has(String(v.preset_id)) || !GOALS.has(String(v.goal))
        || INCLUDES.some((k) => typeof v[k] !== 'boolean') || typeof v.is_active !== 'boolean') {
        fail('Saved collection backup contains an invalid definition.');
      }
    }
    if (new Set(views.map((v) => btrim(String(v.name)).toLowerCase())).size !== views.length) fail('Saved collection backup contains duplicate names.');
    if (views.filter((v) => v.is_active === true).length !== 1) fail('A v3 backup must contain exactly one active collection.');
  }

  // v4: Game Dex form progress (restore_own_collection_v4).
  let formRowsIn: Record<string, unknown>[] = [];
  if (version === 4) {
    formRowsIn = array(args.game_form_rows, 'Game form progress is invalid.');
    if (formRowsIn.length > 50000) fail('That backup contains an unreasonable number of Game Dex form rows.');
    for (const row of formRowsIn) {
      const gs = cleanKey(row.game_slug);
      const fs = cleanKey(row.form_slug);
      if (!gs || gs.length > 200 || !fs || fs.length > 200 || typeof row.normal_owned !== 'boolean' || typeof row.shiny_owned !== 'boolean'
        || (typeof row.notes === 'string' && chars(row.notes) > 10000)) {
        fail('Game form backup contains an invalid row.');
      }
    }
    if (new Set(formRowsIn.map((r) => `${cleanKey(r.game_slug)}::${cleanKey(r.form_slug)}`)).size !== formRowsIn.length) {
      fail('Game form backup contains duplicate rows.');
    }
    for (const row of formRowsIn) {
      const g = gameSlugs.get(cleanKey(row.game_slug));
      const f = formSlugs.get(cleanKey(row.form_slug));
      if (!g || !f || f.is_default) fail('Game form backup references an unknown game/form or a base species slot.');
      gameForm.push({ key: [g.id, f.id], normal: row.normal_owned as boolean, shiny: row.shiny_owned as boolean, notes: notesOf(row) });
    }
  }

  // Everything checked. Now write, as one batch. Rows travel as one JSON
  // parameter each, which keeps D1's per-statement limits out of the way.
  const db = ctx.env.DB;
  const statements: D1PreparedStatement[] = [];
  const upsert = (table: string, keys: string[], list: ProgressIn[], keepNotesIfBlank: boolean) => {
    if (!list.length) return;
    const json = JSON.stringify(list.map((r) => [...r.key, flag(r.normal), flag(r.shiny), r.notes]));
    const n = keys.length;
    const keyCols = keys.map((k, i) => `json_extract(value, '$[${i}]') AS ${k}`).join(', ');
    const notesRule = replace
      ? 'excluded.notes'
      : keepNotesIfBlank
        ? `CASE WHEN trim(coalesce(${table}.notes, '')) <> '' THEN ${table}.notes ELSE excluded.notes END`
        : `coalesce(${table}.notes, excluded.notes)`;
    statements.push(
      db.prepare(
        `INSERT INTO ${table} (user_id, ${keys.join(', ')}, normal_owned, shiny_owned, notes)
         SELECT ?, ${keys.join(', ')}, n, s, notes FROM (
           SELECT ${keyCols}, json_extract(value, '$[${n}]') AS n, json_extract(value, '$[${n + 1}]') AS s,
                  json_extract(value, '$[${n + 2}]') AS notes
           FROM json_each(?)) WHERE true
         ON CONFLICT (user_id, ${keys.join(', ')}) DO UPDATE SET
           normal_owned = ${replace ? 'excluded.normal_owned' : `max(${table}.normal_owned, excluded.normal_owned)`},
           shiny_owned = ${replace ? 'excluded.shiny_owned' : `max(${table}.shiny_owned, excluded.shiny_owned)`},
           notes = ${notesRule}`,
      ).bind(me, json),
    );
  };

  if (replace) {
    statements.push(db.prepare('DELETE FROM collection_progress WHERE user_id = ?').bind(me));
    statements.push(db.prepare('DELETE FROM game_collection_progress WHERE user_id = ?').bind(me));
    if (version === 4) statements.push(db.prepare('DELETE FROM game_form_collection_progress WHERE user_id = ?').bind(me));
  }
  upsert('collection_progress', ['form_id'], national, true);
  upsert('game_collection_progress', ['game_id', 'species_id'], game, true);
  upsert('game_form_collection_progress', ['game_id', 'form_id'], gameForm, false);

  if (version >= 3) {
    const viewValues = (v: Record<string, unknown>, active: boolean) => [
      uuid(), me, btrim(String(v.name)), v.preset_id, v.goal, ...INCLUDES.map((k) => flag(v[k] === true)), flag(active),
    ];
    const insertView = `INSERT INTO user_collection_views (id, user_id, name, preset_id, goal, ${INCLUDES.join(', ')}, is_active) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`;
    if (replace) {
      statements.push(db.prepare('DELETE FROM user_collection_views WHERE user_id = ?').bind(me));
      for (const v of views) statements.push(db.prepare(insertView).bind(...viewValues(v, v.is_active === true)));
    } else {
      // Merge only adds setups whose names are new, and never switches the
      // active one.
      const existing = new Set((await rows<{ name: string }>(db, 'SELECT name FROM user_collection_views WHERE user_id = ?', me)).map((r) => btrim(r.name).toLowerCase()));
      for (const v of views) {
        if (!existing.has(btrim(String(v.name)).toLowerCase())) statements.push(db.prepare(insertView).bind(...viewValues(v, false)));
      }
    }
    statements.push(
      db.prepare(
        `INSERT INTO user_form_preferences (user_id, ${INCLUDES.join(', ')})
         SELECT user_id, ${INCLUDES.join(', ')} FROM user_collection_views WHERE user_id = ? AND is_active = 1 LIMIT 1
         ON CONFLICT (user_id) DO UPDATE SET ${INCLUDES.map((k) => `${k} = excluded.${k}`).join(', ')}`,
      ).bind(me),
    );
  }

  try {
    await db.batch(statements);
  } catch (error) {
    if (String(error).includes('up to 20')) fail('DeviDex currently supports up to 20 saved collection setups per account.');
    throw error;
  }

  return [{
    national_count: nationalRows.length,
    game_count: gameRows.length,
    game_form_count: formRowsIn.length,
    collection_count: views.length,
  }];
};

/**
 * Deletes everything of yours in D1. The site then asks Supabase to delete the
 * login itself (delete_own_account there), since logins still live there.
 */
export const delete_my_data: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx, 'You must be signed in to delete an account.');
  // Foreign keys cascade from profiles to every per-user table.
  await exec(ctx.env.DB, 'DELETE FROM profiles WHERE id = ?', me);
  return null;
};
