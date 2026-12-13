import { apiCall } from './api';

// Shared plumbing for the lib/ files that call DeviDex's database functions
// (social, chat, forums, trades, bank). Since the Cloudflare move these run on
// the Worker (/api/rpc) rather than Supabase, with the same names and shapes.

export type Result<T = null> = { data: T; error: string | null };

/** A row as PostgREST hands it back, before we map it into a typed shape. */
export type Row = Record<string, unknown>;

export const NOT_CONFIGURED = 'Supabase is not configured.';

/** Old Postgres errors carried an "ERROR:" prefix; keep the message only. */
export function cleanError(message: string | undefined | null): string | null {
  if (!message) return null;
  return message.replace(/^.*?ERROR:\s*/, '');
}

/** An RPC result as a list of rows (anything else becomes an empty list). */
export const rows = (data: unknown) => (Array.isArray(data) ? (data as Row[]) : []);

/** Mapper for RPCs whose return value we don't need. */
export const nothing = () => null;

/** Call a database function and turn the reply into a Result. */
export async function callRpc<T>(
  name: string,
  args: Record<string, unknown> | undefined,
  map: (data: unknown) => T,
  fallback: T,
): Promise<Result<T>> {
  const { data, error } = await apiCall<unknown>(name, args, null);
  if (error) return { data: fallback, error: cleanError(error) };
  return { data: map(data), error: null };
}
