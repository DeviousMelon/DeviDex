import { supabase } from './supabase';

// DeviDex's own backend: a Cloudflare Worker at /api, with user data in D1.
// Logins are still Supabase Auth, so each call carries the current Supabase
// access token, which the Worker checks before touching anything.

export type ApiResult<T> = { data: T; error: string | null };

/** The current access token, or null when signed out. */
export async function accessToken(): Promise<string | null> {
  if (!supabase) return null;
  const { data } = await supabase.auth.getSession();
  return data.session?.access_token ?? null;
}

/** Calls one database function on the Worker. Never throws. */
export async function apiCall<T>(name: string, args: Record<string, unknown> | undefined, fallback: T): Promise<ApiResult<T>> {
  const headers: Record<string, string> = { 'content-type': 'application/json' };
  const token = await accessToken();
  if (token) headers.authorization = `Bearer ${token}`;
  try {
    const response = await fetch(`/api/rpc/${name}`, { method: 'POST', headers, body: JSON.stringify(args ?? {}) });
    const body = (await response.json().catch(() => null)) as { data?: T; error?: string } | null;
    if (!response.ok || !body) return { data: fallback, error: body?.error ?? `DeviDex couldn’t do that (HTTP ${response.status}).` };
    return { data: (body.data ?? fallback) as T, error: null };
  } catch {
    return { data: fallback, error: 'Couldn’t reach DeviDex. Check your connection and try again.' };
  }
}

/** Same as apiCall, but throws the error message instead of returning it. */
export async function apiOrThrow<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  const result = await apiCall<T | null>(name, args, null);
  if (result.error) throw new Error(result.error);
  return result.data as T;
}
