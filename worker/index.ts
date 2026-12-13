// DeviDex's Cloudflare Worker.
//
// Every request that isn't /api/* goes straight to the static site (wrangler's
// run_worker_first only sends /api/* here, so pages and /data files don't even
// start this code). /api/* is the backend: it checks the Supabase login token,
// then reads and writes user data in D1.
//
//   POST /api/rpc/:name   the site's database functions (worker/rpc)
//   GET  /api/live        a WebSocket for live updates (worker/live.ts)
//   GET  /api/health      what's wrong with a deploy, if anything

import { AuthError, type AuthUser, userFromRequest, verifySupabaseToken } from './auth';
import { HttpError, errorResponse, json } from './http';
import { LIVE_PROTOCOL, LiveHub, connect, deliver } from './live';
import { type LiveEvent, type RpcContext } from './rpc/common';
import { LARGE_BODY, rpcFunctions } from './rpc/index';
import { type Context, getHealth, getMe } from './routes';

export { LiveHub };

type Handler = (ctx: Context) => Promise<Response>;
type Route = { method: string; pattern: RegExp; keys: string[]; handler: Handler };

const routes: Route[] = [];
function route(method: string, path: string, handler: Handler) {
  const keys: string[] = [];
  const pattern = new RegExp(
    `^${path.replace(/:([a-zA-Z]+)/g, (_, key: string) => {
      keys.push(key);
      return '([^/]+)';
    })}$`,
  );
  routes.push({ method, pattern, keys, handler });
}

route('GET', '/api/health', getHealth);
route('GET', '/api/me', getMe);
route('POST', '/api/rpc/:name', callRpc);

const MAX_BODY = 64 * 1024;
const MAX_LARGE_BODY = 5 * 1024 * 1024;

/**
 * Runs one database function. Replies { data } or { error }, the same split
 * the site's callRpc() already expects from Supabase.
 */
async function callRpc(ctx: Context): Promise<Response> {
  const name = ctx.params.name ?? '';
  const fn = Object.hasOwn(rpcFunctions, name) ? rpcFunctions[name] : undefined;
  if (!fn) return json({ error: `No such function: ${name}.` }, 404);

  const limit = LARGE_BODY.has(name) ? MAX_LARGE_BODY : MAX_BODY;
  const declared = Number(ctx.request.headers.get('content-length') ?? 0);
  if (declared > limit) throw new HttpError(413, 'That request is too large.');
  const text = await ctx.request.text();
  if (text.length > limit) throw new HttpError(413, 'That request is too large.');
  let args: Record<string, unknown> = {};
  if (text) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
      args = parsed as Record<string, unknown>;
    } catch {
      throw new HttpError(400, 'The request body isn’t valid JSON.');
    }
  }

  const queue: Array<{ userIds: Set<string>; event: LiveEvent }> = [];
  const rpc: RpcContext = {
    env: ctx.env,
    user: ctx.user,
    request: ctx.request,
    notify: (userIds, event) => {
      const ids = new Set([...userIds].filter((id): id is string => typeof id === 'string' && id.length > 0));
      if (ids.size) queue.push({ userIds: ids, event });
    },
  };
  const data = await fn(rpc, args);
  if (queue.length) ctx.waitUntil(deliver(ctx.env, queue));
  return json({ data: data ?? null });
}

/** The browser can't set headers on a WebSocket, so the token rides in the subprotocol list. */
async function openLive(request: Request, env: Env): Promise<Response> {
  if (request.headers.get('upgrade')?.toLowerCase() !== 'websocket') return json({ error: 'Expected a WebSocket.' }, 426);
  const origin = request.headers.get('origin');
  if (origin && origin !== new URL(request.url).origin) return json({ error: 'Cross-site requests aren’t allowed.' }, 403);
  const offered = (request.headers.get('sec-websocket-protocol') ?? '').split(',').map((p) => p.trim());
  const token = offered.find((p) => p.startsWith('bearer.'))?.slice('bearer.'.length);
  if (!offered.includes(LIVE_PROTOCOL) || !token) return json({ error: 'You need to be signed in.' }, 401);
  let user: AuthUser;
  try {
    user = await verifySupabaseToken(token, env.SUPABASE_URL);
  } catch (error) {
    if (error instanceof AuthError) return json({ error: error.message }, 401);
    throw error;
  }
  return connect(env, user.id, request);
}

export async function handleApi(request: Request, env: Env, exec?: ExecutionContext): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/api/live') {
    try {
      return await openLive(request, env);
    } catch (error) {
      return errorResponse(error);
    }
  }

  const matches = routes.filter((item) => item.pattern.test(url.pathname));
  if (!matches.length) return json({ error: 'No such API route.' }, 404);
  const match = matches.find((item) => item.method === request.method);
  if (!match) return json({ error: 'Method not allowed.' }, 405);

  // Writes must come from the site itself, not another website posting with
  // someone's token. Browsers always send Origin on these requests.
  if (request.method !== 'GET') {
    const origin = request.headers.get('origin');
    if (origin && origin !== url.origin) return json({ error: 'Cross-site requests aren’t allowed.' }, 403);
  }

  try {
    const values = url.pathname.match(match.pattern)!.slice(1);
    const params = Object.fromEntries(match.keys.map((key, i) => [key, decodeURIComponent(values[i])]));
    let user = null;
    try {
      user = await userFromRequest(request, env.SUPABASE_URL);
    } catch (error) {
      if (error instanceof AuthError) throw new HttpError(401, error.message);
      throw error;
    }
    const waitUntil = (promise: Promise<unknown>) => {
      if (exec) exec.waitUntil(promise);
      else void promise;
    };
    return await match.handler({ request, env, user, params, waitUntil });
  } catch (error) {
    return errorResponse(error);
  }
}

export default {
  async fetch(request: Request, env: Env, exec: ExecutionContext): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname.startsWith('/api/')) return handleApi(request, env, exec);
    return env.ASSETS.fetch(request);
  },
};
