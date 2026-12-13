import { callRpc, nothing, rows, type Result, type Row } from './rpc';
import type { RibbonOrigin, RibbonStage } from './bankRibbons';

// v2.0: Pokémon Bank shutdown prep.

/**
 * The one place the deadline lives. The Pokémon Company: Thu 25 Feb 2027,
 * 7:00pm PT = Fri 26 Feb 2027, 12:00 JST = 03:00 UTC (and Irish time).
 */
export const BANK_DEADLINE = new Date('2027-02-26T03:00:00Z');

export function bankIsOpen(now: number = Date.now()) {
  return now < BANK_DEADLINE.getTime();
}

export function timeLeft(now: number = Date.now()) {
  const totalMs = Math.max(BANK_DEADLINE.getTime() - now, 0);
  const totalMinutes = Math.floor(totalMs / 60_000);
  return {
    totalMs,
    days: Math.floor(totalMinutes / 1440),
    hours: Math.floor((totalMinutes % 1440) / 60),
    minutes: totalMinutes % 60,
    seconds: Math.floor((totalMs % 60_000) / 1000),
  };
}

/** e.g. "Friday 26 February 2027 at 03:00 GMT", in the visitor's own time zone. */
export function deadlineInLocalTime() {
  return BANK_DEADLINE.toLocaleString(undefined, {
    weekday: 'long',
    day: 'numeric',
    month: 'long',
    year: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
    timeZoneName: 'short',
  });
}

// ---------------------------------------------------------------------------
// Front-page summary
// ---------------------------------------------------------------------------

export interface BankPrepSummary {
  stillToMove: number;
  heldForRibbons: number;
  moved: number;
  activePlans: number;
  lastChanceOpen: number;
}

export function getBankPrepSummary(): Promise<Result<BankPrepSummary | null>> {
  return callRpc<BankPrepSummary | null>('get_bank_prep_summary', undefined, (data) => {
    const row = rows(data)[0];
    if (!row) return null;
    return {
      stillToMove: Number(row.still_to_move ?? 0),
      heldForRibbons: Number(row.held_for_ribbons ?? 0),
      moved: Number(row.moved ?? 0),
      activePlans: Number(row.active_plans ?? 0),
      lastChanceOpen: Number(row.last_chance_open ?? 0),
    };
  }, null);
}

// ---------------------------------------------------------------------------
// Still-in-Bank checklist
// ---------------------------------------------------------------------------

export type BankLocation = 'bank' | 'game_3ds' | 'game_ds' | 'game_gba';

export const LOCATION_LABELS: Record<BankLocation, string> = {
  bank: 'In Bank',
  game_3ds: 'In a 3DS game',
  game_ds: 'In a DS game',
  game_gba: 'In a GBA/GameCube game',
};

export interface ChecklistItem {
  id: string;
  label: string;
  formId: number | null;
  shiny: boolean;
  location: BankLocation;
  boxNote: string | null;
  holdForRibbons: boolean;
  movedAt: string | null;
  createdAt: string;
}

function toChecklistItem(row: Row): ChecklistItem {
  return {
    id: String(row.id),
    label: String(row.label),
    formId: row.form_id == null ? null : Number(row.form_id),
    shiny: Boolean(row.shiny),
    location: row.location as BankLocation,
    boxNote: (row.box_note as string | null) ?? null,
    holdForRibbons: Boolean(row.hold_for_ribbons),
    movedAt: (row.moved_at as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

export function getChecklist(): Promise<Result<ChecklistItem[]>> {
  return callRpc<ChecklistItem[]>('get_bank_checklist', undefined, (data) => rows(data).map(toChecklistItem), []);
}

export interface NewChecklistItem {
  label: string;
  formId: number | null;
  shiny: boolean;
  location: BankLocation;
  boxNote: string;
  holdForRibbons: boolean;
}

export function addChecklistItem(_userId: string, item: NewChecklistItem): Promise<Result> {
  return callRpc('add_bank_checklist_item', {
    label: item.label.trim().slice(0, 60),
    form_id: item.formId,
    shiny: item.shiny,
    location: item.location,
    box_note: item.boxNote.trim().slice(0, 80),
    hold_for_ribbons: item.holdForRibbons,
  }, nothing, null);
}

export function updateChecklistItem(
  id: string,
  changes: Partial<{ holdForRibbons: boolean; moved: boolean; location: BankLocation; boxNote: string }>,
): Promise<Result> {
  return callRpc('update_bank_checklist_item', {
    id,
    hold_for_ribbons: changes.holdForRibbons,
    moved: changes.moved,
    location: changes.location,
    box_note: changes.boxNote,
  }, nothing, null);
}

export function removeChecklistItem(id: string): Promise<Result> {
  return callRpc('remove_bank_checklist_item', { id }, nothing, null);
}

// ---------------------------------------------------------------------------
// Ribbon Master plans
// ---------------------------------------------------------------------------

export interface RibbonPlan {
  id: string;
  label: string;
  formId: number | null;
  shiny: boolean;
  origin: RibbonOrigin;
  currentStage: RibbonStage;
  completedRibbons: string[];
  skippedRibbons: string[];
  notes: string | null;
  createdAt: string;
}

function toPlan(row: Row): RibbonPlan {
  return {
    id: String(row.id),
    label: String(row.label),
    formId: row.form_id == null ? null : Number(row.form_id),
    shiny: Boolean(row.shiny),
    origin: row.origin as RibbonOrigin,
    currentStage: row.current_stage as RibbonStage,
    completedRibbons: (row.completed_ribbons as string[] | null) ?? [],
    skippedRibbons: (row.skipped_ribbons as string[] | null) ?? [],
    notes: (row.notes as string | null) ?? null,
    createdAt: String(row.created_at),
  };
}

export function getRibbonPlans(): Promise<Result<RibbonPlan[]>> {
  return callRpc<RibbonPlan[]>('get_ribbon_plans', undefined, (data) => rows(data).map(toPlan), []);
}

export function addRibbonPlan(
  _userId: string,
  plan: { label: string; formId: number | null; shiny: boolean; origin: RibbonOrigin; stage: RibbonStage },
): Promise<Result> {
  return callRpc('add_ribbon_plan', {
    label: plan.label.trim().slice(0, 60),
    form_id: plan.formId,
    shiny: plan.shiny,
    origin: plan.origin,
    current_stage: plan.stage,
  }, nothing, null);
}

export function updateRibbonPlan(
  id: string,
  changes: Partial<{ currentStage: RibbonStage; completedRibbons: string[]; skippedRibbons: string[]; notes: string }>,
): Promise<Result> {
  return callRpc('update_ribbon_plan', {
    id,
    current_stage: changes.currentStage,
    completed_ribbons: changes.completedRibbons,
    skipped_ribbons: changes.skippedRibbons,
    notes: changes.notes === undefined ? undefined : changes.notes.trim().slice(0, 500),
  }, nothing, null);
}

export function removeRibbonPlan(id: string): Promise<Result> {
  return callRpc('remove_ribbon_plan', { id }, nothing, null);
}

// ---------------------------------------------------------------------------
// Last-chance list
// ---------------------------------------------------------------------------

export type LastChanceCategory = 'origin' | 'ribbon' | 'event' | 'form' | 'other';

export const LAST_CHANCE_CATEGORIES: Array<{ id: LastChanceCategory; label: string }> = [
  { id: 'origin', label: 'Origin and marks' },
  { id: 'ribbon', label: 'Ribbons' },
  { id: 'event', label: 'Events' },
  { id: 'form', label: 'Forms and specific Pokémon' },
  { id: 'other', label: 'Everything else' },
];

export interface LastChanceEntry {
  id: number;
  slug: string;
  title: string;
  category: LastChanceCategory;
  description: string;
  speciesId: number | null;
  formId: number | null;
  sourceUrl: string | null;
  sortOrder: number;
  isPublished: boolean;
}

function toLastChance(row: Row): LastChanceEntry {
  return {
    id: Number(row.id),
    slug: String(row.slug),
    title: String(row.title),
    category: row.category as LastChanceCategory,
    description: String(row.description ?? ''),
    speciesId: row.species_id == null ? null : Number(row.species_id),
    formId: row.form_id == null ? null : Number(row.form_id),
    sourceUrl: (row.source_url as string | null) ?? null,
    sortOrder: Number(row.sort_order ?? 0),
    isPublished: Boolean(row.is_published),
  };
}

/** Published entries for everyone; admins also get their hidden drafts. */
export function getLastChanceList(): Promise<Result<LastChanceEntry[]>> {
  return callRpc<LastChanceEntry[]>('get_last_chance_list', undefined, (data) => rows(data).map(toLastChance), []);
}

/** Entries tied to one Pokémon, for the badge on its page. */
export function getLastChanceForPokemon(speciesId: number, formIds: number[]): Promise<Result<LastChanceEntry[]>> {
  return callRpc<LastChanceEntry[]>('get_last_chance_for_pokemon', { species_id: speciesId, form_ids: formIds }, (data) => rows(data).map(toLastChance), []);
}

export function getMyLastChanceTicks(): Promise<Result<Set<number>>> {
  return callRpc<Set<number>>('get_my_last_chance_ticks', undefined, (data) => new Set(Array.isArray(data) ? data.map(Number) : []), new Set());
}

export function setLastChanceTick(_userId: string, entryId: number, done: boolean): Promise<Result> {
  return callRpc('set_last_chance_tick', { entry_id: entryId, done }, nothing, null);
}

// Admin editing. The database refuses all of these for non-admins.

export interface LastChanceDraft {
  slug: string;
  title: string;
  category: LastChanceCategory;
  description: string;
  formId: number | null;
  speciesId: number | null;
  sourceUrl: string;
  sortOrder: number;
  isPublished: boolean;
}

function draftToRow(draft: LastChanceDraft): Row {
  return {
    slug: draft.slug.trim(),
    title: draft.title.trim(),
    category: draft.category,
    description: draft.description.trim(),
    form_id: draft.formId,
    species_id: draft.speciesId,
    source_url: draft.sourceUrl.trim() || null,
    sort_order: draft.sortOrder,
    is_published: draft.isPublished,
  };
}

export function slugify(text: string) {
  return text
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 60);
}

export function saveLastChanceEntry(id: number | null, draft: LastChanceDraft): Promise<Result> {
  return callRpc('save_last_chance_entry', { id, ...draftToRow(draft) }, nothing, null);
}

export function deleteLastChanceEntry(id: number): Promise<Result> {
  return callRpc('delete_last_chance_entry', { id }, nothing, null);
}
