// Pokémon Bank wind-down tools (v2.0). Ported from supabase/migrations/018,
// where these were direct table reads and writes limited by row-level
// security: your own checklist and plans, published "last chance" entries for
// everyone, and admin-only editing of that list.

import { knownFormIds, speciesById } from '../catalog';
import {
  type RpcFunction,
  bool,
  boolean,
  chars,
  exec,
  fail,
  id,
  integer,
  isAdmin,
  nowIso,
  one,
  optionalInteger,
  rows,
  signedIn,
  text,
  uuid,
} from './common';

const flag = (value: boolean) => (value ? 1 : 0);
const LOCATIONS = new Set(['bank', 'game_3ds', 'game_ds', 'game_gba']);
const ORIGINS = new Set(['rse', 'frlg', 'colosseum-xd', 'dppt', 'hgss', 'bw', 'b2w2', 'xy', 'oras', 'sm', 'usum', 'vc']);
const STAGES = new Set(['gen3', 'gen4', 'gen5', 'gen6', 'gen7', 'home']);
const CATEGORIES = new Set(['origin', 'ribbon', 'event', 'form', 'other']);

async function optionalForm(env: Env, value: unknown) {
  const formId = optionalInteger(value, 'form_id');
  if (formId != null && !(await knownFormIds(env)).has(formId)) fail('That Pokémon form isn’t in the DeviDex catalogue.', 404);
  return formId;
}

function limitError(error: unknown): never {
  const message = String(error);
  if (message.includes('3,000')) fail('The checklist holds up to 3,000 Pokémon, same as Bank.');
  if (message.includes('100 Ribbon')) fail('You can have up to 100 Ribbon Master plans.');
  throw error;
}

export const get_bank_prep_summary: RpcFunction = async (ctx) => {
  const me = ctx.user?.id ?? null;
  const row = await one<Record<string, number>>(
    ctx.env.DB,
    `SELECT
       (SELECT count(*) FROM bank_checklist c WHERE c.user_id = ?1 AND c.moved_at IS NULL) AS still_to_move,
       (SELECT count(*) FROM bank_checklist c WHERE c.user_id = ?1 AND c.moved_at IS NULL AND c.hold_for_ribbons = 1) AS held_for_ribbons,
       (SELECT count(*) FROM bank_checklist c WHERE c.user_id = ?1 AND c.moved_at IS NOT NULL) AS moved,
       (SELECT count(*) FROM ribbon_plans p WHERE p.user_id = ?1 AND p.current_stage <> 'home') AS active_plans,
       (SELECT count(*) FROM bank_last_chance e WHERE e.is_published = 1
          AND NOT EXISTS (SELECT 1 FROM bank_last_chance_done d WHERE d.entry_id = e.id AND d.user_id = ?1)) AS last_chance_open`,
    me,
  );
  return [row];
};

// ---------------------------------------------------------------------------
// Checklist

export const get_bank_checklist: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    'SELECT id, label, form_id, shiny, location, box_note, hold_for_ribbons, moved_at, created_at FROM bank_checklist WHERE user_id = ? ORDER BY created_at LIMIT 3000',
    me,
  );
  return list.map((row) => ({ ...row, shiny: bool(row.shiny), hold_for_ribbons: bool(row.hold_for_ribbons) }));
};

export const add_bank_checklist_item: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const label = text(args.label).trim().slice(0, 60);
  if (!label) fail('Give it a name.');
  const location = text(args.location);
  if (!LOCATIONS.has(location)) fail('Unknown location.');
  const boxNote = text(args.box_note).trim().slice(0, 80) || null;
  try {
    await exec(
      ctx.env.DB,
      'INSERT INTO bank_checklist (id, user_id, label, form_id, shiny, location, box_note, hold_for_ribbons) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      uuid(),
      me,
      label,
      await optionalForm(ctx.env, args.form_id),
      flag(boolean(args.shiny, 'shiny')),
      location,
      boxNote,
      flag(boolean(args.hold_for_ribbons, 'hold_for_ribbons')),
    );
  } catch (error) {
    limitError(error);
  }
  return null;
};

export const update_bank_checklist_item: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (args.hold_for_ribbons !== undefined) { sets.push('hold_for_ribbons = ?'); values.push(flag(boolean(args.hold_for_ribbons, 'hold_for_ribbons'))); }
  if (args.moved !== undefined) { sets.push('moved_at = ?'); values.push(boolean(args.moved, 'moved') ? nowIso() : null); }
  if (args.location !== undefined) {
    const location = text(args.location);
    if (!LOCATIONS.has(location)) fail('Unknown location.');
    sets.push('location = ?');
    values.push(location);
  }
  if (args.box_note !== undefined) { sets.push('box_note = ?'); values.push(text(args.box_note).trim().slice(0, 80) || null); }
  if (!sets.length) return null;
  await exec(ctx.env.DB, `UPDATE bank_checklist SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, ...values, id(args.id, 'checklist item'), me);
  return null;
};

export const remove_bank_checklist_item: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  await exec(ctx.env.DB, 'DELETE FROM bank_checklist WHERE id = ? AND user_id = ?', id(args.id, 'checklist item'), me);
  return null;
};

// ---------------------------------------------------------------------------
// Ribbon Master plans

function ribbonList(value: unknown, name: string): string {
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string' || item.length > 60) || value.length > 200) fail(`${name} must be a list of ribbons.`);
  return JSON.stringify(value);
}

export const get_ribbon_plans: RpcFunction = async (ctx) => {
  const me = await signedIn(ctx);
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    'SELECT id, label, form_id, shiny, origin, current_stage, completed_ribbons, skipped_ribbons, notes, created_at FROM ribbon_plans WHERE user_id = ? ORDER BY created_at',
    me,
  );
  return list.map((row) => ({
    ...row,
    shiny: bool(row.shiny),
    completed_ribbons: JSON.parse(String(row.completed_ribbons ?? '[]')),
    skipped_ribbons: JSON.parse(String(row.skipped_ribbons ?? '[]')),
  }));
};

export const add_ribbon_plan: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const label = text(args.label).trim().slice(0, 60);
  if (!label) fail('Give the plan a name.');
  const origin = text(args.origin);
  const stage = text(args.current_stage);
  if (!ORIGINS.has(origin)) fail('Unknown origin game.');
  if (!STAGES.has(stage)) fail('Unknown stage.');
  try {
    await exec(
      ctx.env.DB,
      'INSERT INTO ribbon_plans (id, user_id, label, form_id, shiny, origin, current_stage) VALUES (?, ?, ?, ?, ?, ?, ?)',
      uuid(),
      me,
      label,
      await optionalForm(ctx.env, args.form_id),
      flag(boolean(args.shiny, 'shiny')),
      origin,
      stage,
    );
  } catch (error) {
    limitError(error);
  }
  return null;
};

export const update_ribbon_plan: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const sets: string[] = [];
  const values: unknown[] = [];
  if (args.current_stage !== undefined) {
    const stage = text(args.current_stage);
    if (!STAGES.has(stage)) fail('Unknown stage.');
    sets.push('current_stage = ?');
    values.push(stage);
  }
  if (args.completed_ribbons !== undefined) { sets.push('completed_ribbons = ?'); values.push(ribbonList(args.completed_ribbons, 'completed_ribbons')); }
  if (args.skipped_ribbons !== undefined) { sets.push('skipped_ribbons = ?'); values.push(ribbonList(args.skipped_ribbons, 'skipped_ribbons')); }
  if (args.notes !== undefined) {
    const notes = text(args.notes).trim() || null;
    if (notes && chars(notes) > 500) fail('Notes can be up to 500 characters.');
    sets.push('notes = ?');
    values.push(notes);
  }
  if (!sets.length) return null;
  await exec(ctx.env.DB, `UPDATE ribbon_plans SET ${sets.join(', ')} WHERE id = ? AND user_id = ?`, ...values, id(args.id, 'plan'), me);
  return null;
};

export const remove_ribbon_plan: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  await exec(ctx.env.DB, 'DELETE FROM ribbon_plans WHERE id = ? AND user_id = ?', id(args.id, 'plan'), me);
  return null;
};

// ---------------------------------------------------------------------------
// "Last chance before Bank closes" list

const LAST_CHANCE_COLUMNS = 'id, slug, title, category, description, species_id, form_id, source_url, sort_order, is_published';
const lastChanceJson = (row: Record<string, unknown>) => ({ ...row, is_published: bool(row.is_published) });

/** Everyone sees published entries; admins also see drafts. */
export const get_last_chance_list: RpcFunction = async (ctx) => {
  const admin = await isAdmin(ctx);
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    `SELECT ${LAST_CHANCE_COLUMNS} FROM bank_last_chance WHERE is_published = 1 OR ? ORDER BY sort_order, id`,
    admin ? 1 : 0,
  );
  return list.map(lastChanceJson);
};

export const get_last_chance_for_pokemon: RpcFunction = async (ctx, args) => {
  const speciesId = integer(args.species_id, 'species_id');
  const formIds = Array.isArray(args.form_ids) ? args.form_ids.slice(0, 200).map((f) => integer(f, 'form_id')) : [];
  const list = await rows<Record<string, unknown>>(
    ctx.env.DB,
    `SELECT ${LAST_CHANCE_COLUMNS} FROM bank_last_chance
     WHERE is_published = 1 AND (species_id = ? OR form_id IN (SELECT value FROM json_each(?)))
     ORDER BY sort_order`,
    speciesId,
    JSON.stringify(formIds),
  );
  return list.map(lastChanceJson);
};

export const get_my_last_chance_ticks: RpcFunction = async (ctx) => {
  if (!ctx.user) return [];
  const list = await rows<{ entry_id: number }>(ctx.env.DB, 'SELECT entry_id FROM bank_last_chance_done WHERE user_id = ?', ctx.user.id);
  return list.map((row) => row.entry_id);
};

export const set_last_chance_tick: RpcFunction = async (ctx, args) => {
  const me = await signedIn(ctx);
  const entryId = integer(args.entry_id, 'entry_id');
  if (boolean(args.done, 'done')) {
    const visible = await one(ctx.env.DB, 'SELECT 1 AS ok FROM bank_last_chance WHERE id = ? AND is_published = 1', entryId);
    if (!visible) fail('That entry no longer exists.');
    await exec(ctx.env.DB, 'INSERT INTO bank_last_chance_done (user_id, entry_id) VALUES (?, ?) ON CONFLICT DO NOTHING', me, entryId);
  } else {
    await exec(ctx.env.DB, 'DELETE FROM bank_last_chance_done WHERE user_id = ? AND entry_id = ?', me, entryId);
  }
  return null;
};

export const save_last_chance_entry: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can edit the last-chance list.', 403);
  const entryId = optionalInteger(args.id, 'id');
  const category = text(args.category);
  if (!CATEGORIES.has(category)) fail('Unknown category.');
  const speciesId = optionalInteger(args.species_id, 'species_id');
  if (speciesId != null && !(await speciesById(ctx.env)).has(speciesId)) fail('That Pokémon isn’t in the DeviDex catalogue.', 404);
  const sourceUrl = text(args.source_url).trim() || null;
  if (sourceUrl && !sourceUrl.startsWith('https://')) fail('Source links must start with https://');
  const values = [
    text(args.slug),
    text(args.title).trim(),
    category,
    text(args.description),
    speciesId,
    await optionalForm(ctx.env, args.form_id),
    sourceUrl,
    integer(args.sort_order ?? 0, 'sort_order'),
    flag(args.is_published !== false),
  ];
  try {
    if (entryId == null) {
      await exec(ctx.env.DB, 'INSERT INTO bank_last_chance (slug, title, category, description, species_id, form_id, source_url, sort_order, is_published) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', ...values);
    } else {
      const changed = await exec(
        ctx.env.DB,
        'UPDATE bank_last_chance SET slug = ?, title = ?, category = ?, description = ?, species_id = ?, form_id = ?, source_url = ?, sort_order = ?, is_published = ? WHERE id = ?',
        ...values,
        entryId,
      );
      if (!changed) fail('That entry no longer exists.');
    }
  } catch (error) {
    const message = String(error);
    if (message.includes('UNIQUE')) fail('Another entry already uses that slug.');
    if (message.includes('CHECK')) fail('Check the slug (lowercase letters, numbers and single hyphens), title (1–120 characters) and description (up to 1,000).');
    throw error;
  }
  return null;
};

export const delete_last_chance_entry: RpcFunction = async (ctx, args) => {
  if (!(await isAdmin(ctx))) fail('Only admins can edit the last-chance list.', 403);
  await exec(ctx.env.DB, 'DELETE FROM bank_last_chance WHERE id = ?', integer(args.id, 'id'));
  return null;
};
