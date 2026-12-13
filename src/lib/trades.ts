import { callRpc, nothing, rows, type Result, type Row } from './rpc';
import { toSocialUser, type SocialUser } from './social';

// v1.8: comparing collections with friends and managing your trade list.

export interface CompareRow {
  formId: number;
  myNormal: boolean;
  myShiny: boolean;
  theirNormal: boolean;
  theirShiny: boolean;
  iOfferNormal: boolean;
  iOfferShiny: boolean;
  theyOfferNormal: boolean;
  theyOfferShiny: boolean;
}

export type CompareStatus = 'ok' | 'not_friends' | 'private';

export interface TradeListEntry {
  formId: number;
  shiny: boolean;
  note: string | null;
  createdAt: string;
}

export async function getFriendCompareInfo(username: string): Promise<Result<{ status: CompareStatus; friend: SocialUser | null }>> {
  return callRpc(
    'get_friend_compare_info',
    { friend_username: username },
    (data) => {
      const row = rows(data)[0];
      return {
        status: (row?.status as CompareStatus) ?? 'not_friends',
        friend: row?.user_id ? toSocialUser(row) : null,
      };
    },
    { status: 'not_friends' as CompareStatus, friend: null },
  );
}

/** The Worker returns the whole comparison at once (no row cap to page around). */
export function compareCollectionWithFriend(username: string): Promise<Result<CompareRow[]>> {
  return callRpc<CompareRow[]>(
    'compare_collection_with_friend',
    { friend_username: username },
    (data) => rows(data).map((row) => ({
      formId: Number(row.form_id),
      myNormal: Boolean(row.my_normal),
      myShiny: Boolean(row.my_shiny),
      theirNormal: Boolean(row.their_normal),
      theirShiny: Boolean(row.their_shiny),
      iOfferNormal: Boolean(row.i_offer_normal),
      iOfferShiny: Boolean(row.i_offer_shiny),
      theyOfferNormal: Boolean(row.they_offer_normal),
      theyOfferShiny: Boolean(row.they_offer_shiny),
    })),
    [],
  );
}

export function getMyTradeList(): Promise<Result<TradeListEntry[]>> {
  return callRpc<TradeListEntry[]>(
    'get_my_trade_list',
    undefined,
    (data) => rows(data).map((row: Row) => ({
      formId: Number(row.form_id),
      shiny: Boolean(row.shiny),
      note: (row.note as string | null) ?? null,
      createdAt: String(row.created_at),
    })),
    [],
  );
}

// The user id arguments stay for the callers' sake; the Worker only ever
// changes the signed-in person's own list.
export function addToTradeList(_userId: string, formId: number, shiny: boolean): Promise<Result> {
  return callRpc('add_to_trade_list', { form_id: formId, shiny }, nothing, null);
}

export function updateTradeNote(_userId: string, formId: number, shiny: boolean, note: string): Promise<Result> {
  return callRpc('update_trade_note', { form_id: formId, shiny, note }, nothing, null);
}

export function removeFromTradeList(_userId: string, formId: number, shiny: boolean): Promise<Result> {
  return callRpc('remove_from_trade_list', { form_id: formId, shiny }, nothing, null);
}
