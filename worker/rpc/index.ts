// Every database function the site can call through POST /api/rpc/:name.
// Names and arguments match the Supabase originals where there was one.

import * as bank from './bank';
import * as chat from './chat';
import * as collections from './collections';
import type { RpcFunction } from './common';
import * as forums from './forums';
import * as social from './social';

export const rpcFunctions: Record<string, RpcFunction> = Object.fromEntries(
  Object.entries({ ...social, ...chat, ...forums, ...collections, ...bank }).filter(
    (entry): entry is [string, RpcFunction] => typeof entry[1] === 'function' && /^[a-z][a-z0-9_]*$/.test(entry[0]),
  ),
);

/** Calls that are allowed a bigger request body (backups). */
export const LARGE_BODY = new Set(['restore_collection']);
