// Run with: bun test worker
// Uses the real D1 schema on an in-memory SQLite database, and real ES256
// tokens signed with a throwaway key, served from a fake Supabase key list.
import { Database } from 'bun:sqlite';
import { beforeEach, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { resetKeyCache } from './auth';
import { resetCatalogCache } from './catalog';
import worker from './index';

const SUPABASE_URL = 'https://test-project.supabase.co';
const ORIGIN = 'https://devidex.test';
const CAROL = '33333333-3333-4333-8333-333333333333';
const ADMIN = '44444444-4444-4444-8444-444444444444';

const FORMS = [
  { id: 1, slug: 'bulbasaur', species_id: 1, is_default: true, is_trackable: true, form_category: 'default' },
  { id: 25, slug: 'pikachu', species_id: 25, is_default: true, is_trackable: true, form_category: 'default' },
  { id: 150, slug: 'mewtwo', species_id: 150, is_default: true, is_trackable: true, form_category: 'default' },
  { id: 10100, slug: 'raichu-alola', species_id: 26, is_default: false, is_trackable: true, form_category: 'regional' },
  { id: 10200, slug: 'pikachu-gmax', species_id: 25, is_default: false, is_trackable: false, form_category: 'battle' },
];
const SPECIES = [{ id: 1, slug: 'bulbasaur' }, { id: 25, slug: 'pikachu' }, { id: 26, slug: 'raichu' }, { id: 150, slug: 'mewtwo' }];
const GAMES = [{ id: 7, slug: 'scarlet' }, { id: 8, slug: 'violet' }];
const ALICE = '11111111-1111-4111-8111-111111111111';
const BOB = '22222222-2222-4222-8222-222222222222';

// --- A D1-shaped wrapper around bun:sqlite --------------------------------
// Statements with RETURNING hand back their rows from run() too, like D1, and
// batch() runs in one transaction, so a failing statement rolls back the rest.
function d1(db: Database): D1Database {
  const exec = (sql: string, values: unknown[]) => {
    if (/\bRETURNING\b/i.test(sql)) {
      const results = db.query(sql).all(...(values as never[]));
      return { results, success: true, meta: { changes: results.length } };
    }
    const info = db.query(sql).run(...(values as never[]));
    return { results: [], success: true, meta: { changes: info.changes } };
  };
  type Stmt = D1PreparedStatement & { sql: string; values: unknown[] };
  const statement = (sql: string, values: unknown[] = []): Stmt =>
    ({
      sql,
      values,
      bind: (...next: unknown[]) => statement(sql, next),
      async first<T>() {
        return (db.query(sql).get(...(values as never[])) as T) ?? null;
      },
      async all<T>() {
        return { results: db.query(sql).all(...(values as never[])) as T[], success: true, meta: {} };
      },
      async run() {
        return exec(sql, values);
      },
    }) as unknown as Stmt;
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: D1PreparedStatement[]) =>
      db.transaction(() => (list as Stmt[]).map((s) => exec(s.sql, s.values)))(),
  } as unknown as D1Database;
}

// --- Keys and tokens -------------------------------------------------------
const b64url = (bytes: ArrayBuffer | Uint8Array) =>
  Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes)).toString('base64url');

const realKey = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const otherKey = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify']);
const publicJwk = { ...(await crypto.subtle.exportKey('jwk', realKey.publicKey)), kid: 'kid-1', alg: 'ES256', use: 'sig' };

async function token(claims: Record<string, unknown>, key = realKey.privateKey, kid = 'kid-1') {
  const header = b64url(new TextEncoder().encode(JSON.stringify({ alg: 'ES256', kid, typ: 'JWT' })));
  const payload = b64url(
    new TextEncoder().encode(
      JSON.stringify({
        iss: `${SUPABASE_URL}/auth/v1`,
        aud: 'authenticated',
        role: 'authenticated',
        exp: Math.floor(Date.now() / 1000) + 3600,
        ...claims,
      }),
    ),
  );
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, new TextEncoder().encode(`${header}.${payload}`));
  return `${header}.${payload}.${b64url(signature)}`;
}

// --- Test harness ----------------------------------------------------------
let db: Database;
let env: Env;
let keyFetches = 0;
/** Live updates sent during a test: [userId, event type, conversationId?]. */
let live: Array<[string, string, string?]> = [];
const pending: Promise<unknown>[] = [];

const realFetch = globalThis.fetch;
globalThis.fetch = (async (input: RequestInfo | URL) => {
  const url = String(input instanceof Request ? input.url : input);
  if (url === `${SUPABASE_URL}/auth/v1/.well-known/jwks.json`) {
    keyFetches += 1;
    return new Response(JSON.stringify({ keys: [publicJwk] }), { headers: { 'content-type': 'application/json' } });
  }
  return realFetch(input as RequestInfo);
}) as typeof fetch;

beforeEach(() => {
  db = new Database(':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  db.exec(readFileSync(new URL('../d1/migrations/0001_user_data.sql', import.meta.url), 'utf8'));
  live = [];
  env = {
    DB: d1(db),
    SUPABASE_URL,
    ASSETS: {
      async fetch(input: Request | string) {
        const path = new URL(input instanceof Request ? input.url : input).pathname;
        if (path === '/data/catalog/pokemon_forms.json') return Response.json(FORMS);
        if (path === '/data/catalog/pokemon_species.json') return Response.json(SPECIES);
        if (path === '/data/catalog/games.json') return Response.json(GAMES);
        return new Response('<html>site</html>', { headers: { 'content-type': 'text/html' } });
      },
    },
    LIVE: {
      idFromName: (name: string) => name,
      get: (userId: string) => ({
        async fetch(_url: string, init: RequestInit) {
          for (const event of (JSON.parse(String(init.body)) as { events: Array<{ type: string; conversationId?: string }> }).events) {
            live.push([userId, event.type, event.conversationId]);
          }
          return new Response(null, { status: 204 });
        },
      }),
    },
  } as unknown as Env;
  resetKeyCache();
  resetCatalogCache();
  keyFetches = 0;
});

async function call(method: string, path: string, options: { token?: string; body?: unknown; origin?: string } = {}) {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  if (options.body !== undefined) headers['content-type'] = 'application/json';
  if (method !== 'GET') headers.origin = options.origin ?? ORIGIN;
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, body: options.body === undefined ? undefined : JSON.stringify(options.body) }),
    env,
    { waitUntil: (p: Promise<unknown>) => pending.push(p), passThroughOnException() {} } as unknown as ExecutionContext,
  );
  const body = (await response.json().catch(() => null)) as any;
  await Promise.all(pending.splice(0));
  return { status: response.status, body, headers: response.headers };
}

/** Calls a database function as `who` (a user id, or null for signed out). */
async function rpc(who: string | null, name: string, args: Record<string, unknown> = {}) {
  const t = who ? await token({ sub: who }) : undefined;
  return call('POST', `/api/rpc/${name}`, { token: t, body: args });
}

/** Data, or the test fails with the error the API gave. */
async function ok(who: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(who, name, args);
  if (res.status !== 200) throw new Error(`${name}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.data;
}

/** The error message, expecting the call to fail. */
async function refused(who: string | null, name: string, args: Record<string, unknown> = {}) {
  const res = await rpc(who, name, args);
  if (res.status === 200) throw new Error(`${name} should have failed, got ${JSON.stringify(res.body)}`);
  return String(res.body?.error);
}

/** A user with a username (needed for anything social). */
async function person(idValue: string, username: string) {
  await call('GET', '/api/me', { token: await token({ sub: idValue, user_metadata: { username } }) });
}

async function befriend(a: string, b: string, bName: string) {
  await ok(a, 'send_friend_request', { target_username: bName });
  const request = db.query('SELECT id FROM friendships WHERE requester_id = ? AND addressee_id = ?').get(a, b) as { id: string };
  await ok(b, 'respond_friend_request', { request_id: request.id, accept: true });
}


// --- Tests -----------------------------------------------------------------
describe('routing', () => {
  test('non-API paths go to the static site', async () => {
    const response = await worker.fetch(new Request(`${ORIGIN}/dex`), env, {} as ExecutionContext);
    expect(await response.text()).toContain('site');
  });

  test('unknown routes, methods and functions', async () => {
    expect((await call('GET', '/api/nope')).status).toBe(404);
    expect((await call('POST', '/api/me')).status).toBe(405);
    expect((await rpc(ALICE, 'drop_everything')).status).toBe(404);
    // Object prototype names aren't functions either.
    expect((await rpc(ALICE, 'constructor')).status).toBe(404);
    expect((await call('POST', '/api/rpc/get_my_friends', { body: [1, 2] })).status).toBe(400);
  });

  test('health works signed out and is never cached', async () => {
    const res = await call('GET', '/api/health');
    expect(res.status).toBe(200);
    expect(res.body.d1Tables).toBeGreaterThan(20);
    expect(res.headers.get('cache-control')).toBe('no-store');
  });

  test('writes from another website are blocked', async () => {
    const res = await call('POST', '/api/rpc/set_progress', {
      token: await token({ sub: ALICE }),
      body: { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false },
      origin: 'https://evil.example',
    });
    expect(res.status).toBe(403);
  });

  test('oversized requests are refused', async () => {
    const res = await rpc(ALICE, 'send_message', { conversation: ALICE, message_body: 'x'.repeat(70_000) });
    expect(res.status).toBe(413);
  });
});

describe('logins', () => {
  test('a valid token signs you in and creates your profile once', async () => {
    const t = await token({ sub: ALICE, user_metadata: { username: 'Devi_01' } });
    const first = await call('GET', '/api/me', { token: t });
    expect(first.status).toBe(200);
    expect(first.body.profile.username).toBe('Devi_01');
    expect(first.body.profile.profile_public).toBe(true);
    await call('GET', '/api/me', { token: t });
    expect(db.query('SELECT count(*) AS n FROM profiles').get()).toEqual({ n: 1 });
    expect(db.query('SELECT name FROM user_collection_views WHERE user_id = ?').get(ALICE)).toEqual({ name: 'Main Collection' });
    expect(keyFetches).toBe(1);
  });

  test('no token means signed out', async () => {
    expect((await call('GET', '/api/me')).status).toBe(401);
    expect((await rpc(null, 'get_my_profile')).status).toBe(401);
  });

  test('a token signed with someone else’s key is rejected', async () => {
    const forged = await token({ sub: ALICE }, otherKey.privateKey);
    const res = await call('GET', '/api/me', { token: forged });
    expect(res.status).toBe(401);
    expect(res.body.error).toContain('signature');
  });

  test('a tampered token is rejected', async () => {
    const t = await token({ sub: ALICE });
    const [h, , s] = t.split('.');
    const evil = Buffer.from(JSON.stringify({ sub: BOB, iss: `${SUPABASE_URL}/auth/v1`, aud: 'authenticated', role: 'authenticated', exp: 9999999999 })).toString('base64url');
    expect((await call('GET', '/api/me', { token: `${h}.${evil}.${s}` })).status).toBe(401);
  });

  test('expired, wrong-project and anonymous-role tokens are rejected', async () => {
    expect((await call('GET', '/api/me', { token: await token({ sub: ALICE, exp: 1000 }) })).body.error).toContain('expired');
    expect((await call('GET', '/api/me', { token: await token({ sub: ALICE, iss: 'https://evil.supabase.co/auth/v1' }) })).status).toBe(401);
    expect((await call('GET', '/api/me', { token: await token({ sub: ALICE, role: 'anon' }) })).status).toBe(401);
  });

  test('an unknown key id refetches the key list once, then fails', async () => {
    const res = await call('GET', '/api/me', { token: await token({ sub: ALICE }, realKey.privateKey, 'rotated-away') });
    expect(res.status).toBe(401);
    expect(keyFetches).toBe(2);
  });

  test('a taken username still creates the account, without the name', async () => {
    await person(ALICE, 'Devi_01');
    const res = await call('GET', '/api/me', { token: await token({ sub: BOB, user_metadata: { username: 'devi_01' } }) });
    expect(res.status).toBe(200);
    expect(res.body.profile.username).toBeNull();
  });

  test('reserved and invalid usernames are dropped', async () => {
    const res = await call('GET', '/api/me', { token: await token({ sub: ALICE, user_metadata: { username: 'Admin' } }) });
    expect(res.body.profile.username).toBeNull();
  });
});

describe('profiles', () => {
  test('saving your profile, and nobody can make themselves admin', async () => {
    await person(ALICE, 'Devi_01');
    const saved = await ok(ALICE, 'update_my_profile', {
      username: 'Devi_02', display_name: ' Devi ', avatar_path: `${ALICE}/avatar.png`, home_friend_code: 'ABCD1234EFGH',
      home_friend_code_public: true, profile_public: true, collection_public: true, collection_friends_visible: false, role: 'admin',
    });
    expect(saved).toMatchObject({ username: 'Devi_02', display_name: 'Devi', role: 'user', collection_friends_visible: false, home_friend_code_public: true });
    expect(await refused(ALICE, 'update_my_profile', { username: 'Devi_02', avatar_path: `${BOB}/avatar.png` })).toContain('isn’t yours');
    await person(BOB, 'Bob');
    expect(await refused(BOB, 'update_my_profile', { username: 'devi_02' })).toContain('taken');
    expect(await ok(BOB, 'is_username_available', { candidate: 'DEVI_02' })).toBe(false);
    expect(await ok(ALICE, 'is_username_available', { candidate: 'devi_02' })).toBe(true);
    expect(await ok(null, 'is_username_available', { candidate: 'support' })).toBe(false);
  });

  test('private profiles and hidden friend codes stay hidden', async () => {
    await person(ALICE, 'Devi_01');
    db.query("UPDATE profiles SET home_friend_code = 'ABCD1234' WHERE id = ?").run(ALICE);
    let res = await ok(null, 'get_public_profile', { candidate: 'devi_01' });
    expect(res[0].home_friend_code).toBeNull();
    db.query('UPDATE profiles SET profile_public = 0 WHERE id = ?').run(ALICE);
    res = await ok(null, 'get_public_profile', { candidate: 'Devi_01' });
    expect(res).toEqual([]);
  });

  test('public collection summary follows form preferences', async () => {
    await person(ALICE, 'Devi_01');
    expect(await ok(null, 'get_public_collection_summary', { candidate: 'Devi_01' })).toEqual([]);
    db.query('UPDATE profiles SET collection_public = 1 WHERE id = ?').run(ALICE);
    for (const form_id of [25, 150, 10100]) await ok(ALICE, 'set_progress', { kind: 'national', form_id, normal_owned: true, shiny_owned: form_id === 25 });
    let [summary] = await ok(null, 'get_public_collection_summary', { candidate: 'devi_01' });
    expect(summary).toEqual({ living_owned: 2, shiny_owned: 1, trackable_total: 3, started_game_dexes: 0 });
    db.query('INSERT INTO user_form_preferences (user_id, include_regional) VALUES (?, 1)').run(ALICE);
    [summary] = await ok(null, 'get_public_collection_summary', { candidate: 'devi_01' });
    expect(summary).toMatchObject({ living_owned: 3, trackable_total: 4 });
  });
});

describe('collection progress', () => {
  test('tick, untick, and notes survive', async () => {
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    db.query("UPDATE collection_progress SET notes = 'OT Devi' WHERE user_id = ?").run(ALICE);
    // Ticking shiny keeps the note.
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: true });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toEqual([
      { form_id: 25, normal_owned: true, shiny_owned: true, notes: 'OT Devi' },
    ]);
    // Owning nothing keeps a row with a note, unticked...
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: false, shiny_owned: false });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toEqual([
      { form_id: 25, normal_owned: false, shiny_owned: false, notes: 'OT Devi' },
    ]);
    // ...and deletes one without.
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 150, normal_owned: true, shiny_owned: false });
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 150, normal_owned: false, shiny_owned: false });
    expect(db.query('SELECT count(*) AS n FROM collection_progress WHERE form_id = 150').get()).toEqual({ n: 0 });
  });

  test('game dexes: species, forms, activity, owned-only reads, clearing', async () => {
    await ok(ALICE, 'set_progress', { kind: 'game', game_id: 7, species_id: 25, normal_owned: true, shiny_owned: false });
    await ok(ALICE, 'set_progress', { kind: 'game', game_id: 8, species_id: 1, normal_owned: false, shiny_owned: true });
    await ok(ALICE, 'set_progress', { kind: 'game_form', game_id: 7, form_id: 10100, normal_owned: true, shiny_owned: false });
    await ok(ALICE, 'touch_game_dex', { set_id: 3, game_id: 7 });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'game', game_id: 7 })).toEqual([
      { game_id: 7, species_id: 25, normal_owned: true, shiny_owned: false, notes: null },
    ]);
    expect(await ok(ALICE, 'get_my_progress', { kind: 'game', game_ids: [7, 8], owned_only: true })).toHaveLength(2);
    expect(await ok(ALICE, 'get_my_game_dex_activity')).toEqual([expect.objectContaining({ set_id: 3, game_id: 7 })]);
    await ok(ALICE, 'clear_my_progress', { scope: 'game', game_id: 7 });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'game' })).toEqual([expect.objectContaining({ game_id: 8 })]);
    expect(await ok(ALICE, 'get_my_progress', { kind: 'game_form' })).toEqual([]);
    expect(await ok(ALICE, 'get_my_game_dex_activity')).toEqual([]);
  });

  test('you only ever see and change your own progress', async () => {
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    expect(await ok(BOB, 'get_my_progress', { kind: 'national' })).toEqual([]);
    await ok(BOB, 'clear_my_progress', { scope: 'all' });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toHaveLength(1);
  });

  test('bad input is refused', async () => {
    expect((await rpc(ALICE, 'set_progress', { kind: 'national', form_id: 9999, normal_owned: true, shiny_owned: false })).status).toBe(404);
    expect((await rpc(ALICE, 'set_progress', { kind: 'game', game_id: 99, species_id: 25, normal_owned: true, shiny_owned: false })).status).toBe(404);
    expect((await rpc(ALICE, 'set_progress', { kind: 'national', form_id: 'abc', normal_owned: true, shiny_owned: false })).status).toBe(400);
    expect((await rpc(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: 'yes', shiny_owned: false })).status).toBe(400);
    expect((await rpc(ALICE, 'set_progress', { kind: 'secret', form_id: 25, normal_owned: true, shiny_owned: false })).status).toBe(400);
    expect((await rpc(null, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false })).status).toBe(401);
  });
});

describe('collection setups', () => {
  test('create, activate, edit, rename and delete', async () => {
    await call('GET', '/api/me', { token: await token({ sub: ALICE }) });
    let setup = await ok(ALICE, 'get_my_collection_setup');
    expect(setup.views).toHaveLength(1);
    const main = setup.views[0].id;

    const shiny = await ok(ALICE, 'create_collection_view', {
      name: 'Shiny Forms', preset_id: 'shiny-forms', goal: 'shiny', include_regional: true, include_alternate: true,
      include_pattern: false, include_gender: false, include_battle: false, include_special: false,
    });
    expect(shiny).toMatchObject({ name: 'Shiny Forms', is_active: true, include_regional: true });
    setup = await ok(ALICE, 'get_my_collection_setup');
    expect(setup.views.filter((v: any) => v.is_active).map((v: any) => v.id)).toEqual([shiny.id]);
    expect(setup.preferences).toMatchObject({ include_regional: true, include_alternate: true });

    await ok(ALICE, 'activate_own_collection_view', { candidate: main });
    await ok(ALICE, 'update_own_active_collection_definition', {
      p_preset_id: 'custom', p_goal: 'both', p_include_regional: false, p_include_alternate: false, p_include_pattern: true,
      p_include_gender: false, p_include_battle: false, p_include_special: false,
    });
    setup = await ok(ALICE, 'get_my_collection_setup');
    expect(setup.views.find((v: any) => v.id === main)).toMatchObject({ preset_id: 'custom', goal: 'both', include_pattern: true });
    expect(setup.preferences).toMatchObject({ include_pattern: true, include_regional: false });

    expect(await refused(ALICE, 'rename_collection_view', { id: main, name: 'shiny forms' })).toContain('already have');
    await ok(ALICE, 'rename_collection_view', { id: main, name: 'Living Dex' });
    await ok(ALICE, 'delete_collection_view', { id: shiny.id });
    setup = await ok(ALICE, 'get_my_collection_setup');
    expect(setup.views.map((v: any) => v.name)).toEqual(['Living Dex']);
  });

  test('someone else’s setup can’t be activated, renamed or deleted', async () => {
    await call('GET', '/api/me', { token: await token({ sub: ALICE }) });
    const [view] = (await ok(ALICE, 'get_my_collection_setup')).views;
    expect(await refused(BOB, 'activate_own_collection_view', { candidate: view.id })).toContain('does not belong');
    await ok(BOB, 'rename_collection_view', { id: view.id, name: 'Mine now' });
    await ok(BOB, 'delete_collection_view', { id: view.id });
    expect((await ok(ALICE, 'get_my_collection_setup')).views).toEqual([expect.objectContaining({ name: 'Main Collection' })]);
  });
});

describe('backups', () => {
  test('export and restore round trip (v4), merge and replace', async () => {
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    db.query("UPDATE collection_progress SET notes = 'keep me' WHERE user_id = ?").run(ALICE);
    await ok(ALICE, 'set_progress', { kind: 'game', game_id: 7, species_id: 26, normal_owned: true, shiny_owned: true });
    await ok(ALICE, 'set_progress', { kind: 'game_form', game_id: 8, form_id: 10100, normal_owned: false, shiny_owned: true });
    const backup = await ok(ALICE, 'export_own_collection_v4');
    expect(backup.national_progress).toEqual([{ form_slug: 'pikachu', normal_owned: true, shiny_owned: false, notes: 'keep me' }]);
    expect(backup.game_progress).toEqual([{ game_slug: 'scarlet', species_slug: 'raichu', normal_owned: true, shiny_owned: true, notes: null }]);
    expect(backup.game_form_progress).toEqual([{ game_slug: 'violet', form_slug: 'raichu-alola', normal_owned: false, shiny_owned: true, notes: null }]);
    expect(backup.collection_views).toHaveLength(1);

    const args = (replace: boolean) => ({
      version: 4, replace_existing: replace, national_rows: backup.national_progress, game_rows: backup.game_progress,
      game_form_rows: backup.game_form_progress, collection_rows: backup.collection_views,
    });
    // Bob restores Alice's backup into his own account.
    await ok(BOB, 'set_progress', { kind: 'national', form_id: 150, normal_owned: true, shiny_owned: false });
    await ok(BOB, 'set_progress', { kind: 'national', form_id: 25, normal_owned: false, shiny_owned: true });
    const [counts] = await ok(BOB, 'restore_collection', args(false));
    expect(counts).toEqual({ national_count: 1, game_count: 1, game_form_count: 1, collection_count: 1 });
    // Merge: keeps Mewtwo, ORs Pikachu's boxes, takes the note.
    expect(await ok(BOB, 'get_my_progress', { kind: 'national' })).toEqual([
      { form_id: 25, normal_owned: true, shiny_owned: true, notes: 'keep me' },
      { form_id: 150, normal_owned: true, shiny_owned: false, notes: null },
    ]);
    // Replace: exactly the backup.
    await ok(BOB, 'restore_collection', args(true));
    expect(await ok(BOB, 'get_my_progress', { kind: 'national' })).toEqual([{ form_id: 25, normal_owned: true, shiny_owned: false, notes: 'keep me' }]);
    expect(await ok(BOB, 'get_my_progress', { kind: 'game_form' })).toHaveLength(1);
    // Alice is untouched.
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toHaveLength(1);
  });

  test('older backups still restore', async () => {
    const [v1] = await ok(ALICE, 'restore_collection', {
      version: 1, national_rows: [{ form_id: 25, normal_owned: true, shiny_owned: false, notes: null }, { form_id: 424242, normal_owned: true, shiny_owned: false }],
      game_rows: [{ game_id: 7, species_id: 1, normal_owned: true, shiny_owned: false }],
    });
    expect(v1).toMatchObject({ national_count: 2, game_count: 1 });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toHaveLength(1);
    await ok(ALICE, 'restore_collection', {
      version: 2, national_rows: [{ form_slug: ' Mewtwo ', normal_owned: false, shiny_owned: true }], game_rows: [],
    });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toHaveLength(2);
  });

  test('bad backups change nothing', async () => {
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    expect(await refused(ALICE, 'restore_collection', {
      version: 2, replace_existing: true, national_rows: [{ form_slug: 'missingno', normal_owned: true, shiny_owned: false }], game_rows: [],
    })).toContain('unknown form: missingno');
    expect(await refused(ALICE, 'restore_collection', {
      version: 2, national_rows: [{ form_slug: 'pikachu', normal_owned: true, shiny_owned: false }, { form_slug: 'PIKACHU', normal_owned: true, shiny_owned: false }], game_rows: [],
    })).toContain('duplicate');
    expect(await refused(ALICE, 'restore_collection', {
      version: 3, national_rows: [], game_rows: [], collection_rows: [
        { name: 'A', preset_id: 'standard', goal: 'living', include_regional: false, include_alternate: false, include_pattern: false, include_gender: false, include_battle: false, include_special: false, is_active: false },
      ],
    })).toContain('exactly one active');
    expect(await refused(ALICE, 'restore_collection', {
      version: 4, national_rows: [], game_rows: [], collection_rows: [], game_form_rows: [{ game_slug: 'scarlet', form_slug: 'pikachu', normal_owned: true, shiny_owned: false }],
    })).toContain('between 1 and 20');
    expect(await ok(ALICE, 'get_my_progress', { kind: 'national' })).toHaveLength(1);
  });

  test('big backups fit through D1’s per-statement limits', async () => {
    const national_rows = Array.from({ length: 3000 }, (_, i) => ({ form_slug: ['bulbasaur', 'pikachu', 'mewtwo'][i % 3], normal_owned: true, shiny_owned: false }));
    // Duplicates are refused, so use the game rows for volume instead.
    expect(await refused(ALICE, 'restore_collection', { version: 2, national_rows, game_rows: [] })).toContain('duplicate');
    const game_rows = GAMES.flatMap((g) => SPECIES.map((s) => ({ game_slug: g.slug, species_slug: s.slug, normal_owned: true, shiny_owned: true, notes: 'n'.repeat(200) })));
    await ok(ALICE, 'restore_collection', { version: 2, national_rows: [], game_rows });
    expect(await ok(ALICE, 'get_my_progress', { kind: 'game' })).toHaveLength(8);
  });

  test('deleting your data takes everything of yours with it', async () => {
    await person(ALICE, 'Devi_01');
    await person(BOB, 'Bob');
    await befriend(ALICE, BOB, 'Bob');
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    await ok(ALICE, 'delete_my_data');
    for (const table of ['profiles', 'collection_progress', 'friendships', 'user_collection_views']) {
      const where = table === 'friendships' ? 'requester_id = ?1 OR addressee_id = ?1' : table === 'profiles' ? 'id = ?1' : 'user_id = ?1';
      expect(db.query(`SELECT count(*) AS n FROM ${table} WHERE ${where}`).get(ALICE)).toEqual({ n: 0 });
    }
    expect(db.query('SELECT count(*) AS n FROM profiles').get()).toEqual({ n: 1 });
  });
});

describe('friends and blocks', () => {
  beforeEach(async () => {
    await person(ALICE, 'Devi_01');
    await person(BOB, 'Bob');
    await person(CAROL, 'Carol');
  });

  test('request, accept, badges, relationship, remove', async () => {
    expect(await ok(ALICE, 'send_friend_request', { target_username: ' bob ' })).toBe('requested');
    expect(await ok(ALICE, 'send_friend_request', { target_username: 'Bob' })).toBe('already_requested');
    expect(live).toContainEqual([BOB, 'friends', undefined]);
    expect(await ok(BOB, 'count_incoming_friend_requests')).toBe(1);
    expect((await ok(BOB, 'get_relationship', { other_username: 'devi_01' }))[0].relationship).toBe('incoming');
    // Asking back accepts.
    expect(await ok(BOB, 'send_friend_request', { target_username: 'Devi_01' })).toBe('accepted');
    expect(await ok(BOB, 'count_incoming_friend_requests')).toBe(0);
    const [friend] = await ok(ALICE, 'get_my_friends');
    expect(friend).toMatchObject({ user_id: BOB, username: 'Bob', relationship: 'friend' });
    expect((await ok(null, 'get_relationship', { other_username: 'Bob' }))[0].relationship).toBe('none');
    await ok(BOB, 'remove_friend', { other_user: ALICE });
    expect(await ok(ALICE, 'get_my_friends')).toEqual([]);
  });

  test('only the addressee can answer a request', async () => {
    await ok(ALICE, 'send_friend_request', { target_username: 'Bob' });
    const { id } = db.query('SELECT id FROM friendships').get() as { id: string };
    expect(await refused(CAROL, 'respond_friend_request', { request_id: id, accept: true })).toContain('no longer exists');
    expect(await refused(ALICE, 'respond_friend_request', { request_id: id, accept: true })).toContain('no longer exists');
    await ok(BOB, 'respond_friend_request', { request_id: id, accept: false });
    expect(db.query('SELECT count(*) AS n FROM friendships').get()).toEqual({ n: 0 });
  });

  test('no username, no social', async () => {
    await call('GET', '/api/me', { token: await token({ sub: ADMIN }) });
    expect(await refused(ADMIN, 'send_friend_request', { target_username: 'Bob' })).toContain('Choose a username');
  });

  test('blocking ends the friendship and stops requests, without saying who blocked', async () => {
    await befriend(ALICE, BOB, 'Bob');
    await ok(BOB, 'block_user', { other_user: ALICE });
    expect(await ok(ALICE, 'get_my_friends')).toEqual([]);
    const a = await refused(ALICE, 'send_friend_request', { target_username: 'Bob' });
    const b = await refused(BOB, 'send_friend_request', { target_username: 'Devi_01' });
    expect(a).toBe(b);
    expect((await ok(BOB, 'get_relationship', { other_username: 'Devi_01' }))[0].relationship).toBe('blocked');
    expect((await ok(ALICE, 'get_relationship', { other_username: 'Bob' }))[0].relationship).toBe('none');
    expect(await ok(BOB, 'get_my_blocked_ids')).toEqual([ALICE]);
    await ok(BOB, 'unblock_user', { other_user: ALICE });
    expect(await ok(BOB, 'get_my_blocked_users')).toEqual([]);
  });

  test('comparing collections needs a friend who shares', async () => {
    expect(await refused(ALICE, 'compare_collection_with_friend', { friend_username: 'Bob' })).toContain('only compare');
    await befriend(ALICE, BOB, 'Bob');
    await ok(ALICE, 'set_progress', { kind: 'national', form_id: 25, normal_owned: true, shiny_owned: false });
    await ok(BOB, 'set_progress', { kind: 'national', form_id: 150, normal_owned: false, shiny_owned: true });
    await ok(BOB, 'add_to_trade_list', { form_id: 25, shiny: true });
    const rows = await ok(ALICE, 'compare_collection_with_friend', { friend_username: 'bob' });
    expect(rows).toEqual([
      { form_id: 25, my_normal: true, my_shiny: false, their_normal: false, their_shiny: false, i_offer_normal: false, i_offer_shiny: false, they_offer_normal: false, they_offer_shiny: true },
      { form_id: 150, my_normal: false, my_shiny: false, their_normal: false, their_shiny: true, i_offer_normal: false, i_offer_shiny: false, they_offer_normal: false, they_offer_shiny: false },
    ]);
    db.query('UPDATE profiles SET collection_friends_visible = 0, collection_public = 0 WHERE id = ?').run(BOB);
    expect(await refused(ALICE, 'compare_collection_with_friend', { friend_username: 'Bob' })).toContain('keeps their collection private');
    expect((await ok(ALICE, 'get_friend_compare_info', { friend_username: 'Bob' }))[0].status).toBe('private');
  });

  test('trade list: add, note, remove, and it’s yours alone', async () => {
    await ok(ALICE, 'add_to_trade_list', { form_id: 150, shiny: true });
    await ok(ALICE, 'add_to_trade_list', { form_id: 150, shiny: true });
    await ok(ALICE, 'update_trade_note', { form_id: 150, shiny: true, note: ' Event Mewtwo ' });
    expect(await ok(ALICE, 'get_my_trade_list')).toEqual([expect.objectContaining({ form_id: 150, shiny: true, note: 'Event Mewtwo' })]);
    expect(await ok(BOB, 'get_my_trade_list')).toEqual([]);
    await ok(BOB, 'remove_from_trade_list', { form_id: 150, shiny: true });
    expect(await ok(ALICE, 'get_my_trade_list')).toHaveLength(1);
    await ok(ALICE, 'remove_from_trade_list', { form_id: 150, shiny: true });
    expect(await ok(ALICE, 'get_my_trade_list')).toEqual([]);
    expect(await refused(ALICE, 'update_trade_note', { form_id: 150, shiny: true, note: 'x'.repeat(141) })).toContain('140');
  });
});

describe('chat', () => {
  beforeEach(async () => {
    await person(ALICE, 'Devi_01');
    await person(BOB, 'Bob');
    await person(CAROL, 'Carol');
    await befriend(ALICE, BOB, 'Bob');
    await befriend(ALICE, CAROL, 'Carol');
    live = [];
  });

  test('direct messages: send, live delivery, unread counts, read markers', async () => {
    const convo = await ok(ALICE, 'start_direct_conversation', { other_username: 'bob' });
    expect(await ok(BOB, 'start_direct_conversation', { other_username: 'Devi_01' })).toBe(convo);
    const sent = await ok(ALICE, 'send_message', { conversation: convo, message_body: '  hiya  ', shared_form_id: 25, shared_shiny: true });
    expect(sent).toMatchObject({ body: 'hiya', sender_id: ALICE, pokemon_form_id: 25, pokemon_shiny: true, kind: 'text' });
    expect(live).toContainEqual([BOB, 'message', convo]);
    expect(live).toContainEqual([ALICE, 'message', convo]);
    expect(live.some(([who]) => who === CAROL)).toBe(false);

    expect(await ok(BOB, 'get_unread_conversation_count')).toBe(1);
    expect(await ok(ALICE, 'get_unread_conversation_count')).toBe(0);
    const [row] = await ok(BOB, 'get_my_conversations');
    expect(row).toMatchObject({ conversation_id: convo, kind: 'direct', other_username: 'Devi_01', can_message: true, unread_count: 1, last_message_body: 'hiya', last_message_deleted: false, member_count: 2 });
    await ok(BOB, 'mark_conversation_read', { conversation: convo });
    expect(await ok(BOB, 'get_unread_conversation_count')).toBe(0);
    expect(await ok(BOB, 'get_messages', { conversation: convo })).toEqual([expect.objectContaining({ id: sent.id, body: 'hiya' })]);
  });

  test('outsiders can’t read, send, or see members', async () => {
    const convo = await ok(ALICE, 'start_direct_conversation', { other_username: 'Bob' });
    await ok(ALICE, 'send_message', { conversation: convo, message_body: 'secret' });
    expect(await ok(CAROL, 'get_messages', { conversation: convo })).toEqual([]);
    expect(await ok(CAROL, 'get_conversation_members', { conversation: convo })).toEqual([]);
    expect(await refused(CAROL, 'send_message', { conversation: convo, message_body: 'hi' })).toContain('not in it');
    expect(await refused(CAROL, 'start_direct_conversation', { other_username: 'Bob' })).toContain('friends list');
  });

  test('direct chats stop when the friendship does; deleting your own messages only', async () => {
    const convo = await ok(ALICE, 'start_direct_conversation', { other_username: 'Bob' });
    const msg = await ok(BOB, 'send_message', { conversation: convo, message_body: 'hey' });
    expect(await refused(ALICE, 'delete_message', { message: msg.id })).toContain('your own');
    await ok(BOB, 'delete_message', { message: msg.id });
    const [deleted] = await ok(ALICE, 'get_messages', { conversation: convo });
    expect(deleted).toMatchObject({ body: '', deleted_at: expect.any(String) });
    await ok(ALICE, 'block_user', { other_user: BOB });
    expect(await refused(BOB, 'send_message', { conversation: convo, message_body: 'hello?' })).toContain('only message friends');
    expect((await ok(BOB, 'get_my_conversations'))[0].can_message).toBe(false);
  });

  test('groups: create, add, rename, remove, leave, ownership passes on', async () => {
    const group = await ok(ALICE, 'create_group_conversation', { group_title: ' Shiny hunters ', member_usernames: ['@Bob'] });
    expect(live).toContainEqual([BOB, 'members', group]);
    expect(await refused(BOB, 'add_group_members', { conversation: group, member_usernames: ['Carol'] })).toContain('friends list');
    await ok(ALICE, 'add_group_members', { conversation: group, member_usernames: ['carol', 'Carol'] });
    expect(await refused(BOB, 'rename_group', { conversation: group, new_title: 'Mine' })).toContain('owner');
    await ok(ALICE, 'rename_group', { conversation: group, new_title: 'Hunters' });
    let members = await ok(BOB, 'get_conversation_members', { conversation: group });
    expect(members.map((m: any) => [m.username, m.role, m.is_friend])).toEqual([['Devi_01', 'owner', true], ['Bob', 'member', true], ['Carol', 'member', false]]);
    expect(await refused(BOB, 'remove_group_member', { conversation: group, member: CAROL })).toContain('owner');

    const system = (await ok(BOB, 'get_messages', { conversation: group })).map((m: any) => m.body);
    expect(system).toEqual(['@Devi_01 created the group', '@Devi_01 added @Carol', '@Devi_01 renamed the group to "Hunters"']);

    await ok(ALICE, 'leave_group', { conversation: group });
    members = await ok(BOB, 'get_conversation_members', { conversation: group });
    expect(members.find((m: any) => m.role === 'owner')?.username).toBe('Bob');
    await ok(BOB, 'leave_group', { conversation: group });
    await ok(CAROL, 'leave_group', { conversation: group });
    expect(db.query('SELECT count(*) AS n FROM conversations WHERE id = ?').get(group)).toEqual({ n: 0 });
  });

  test('blocked people’s messages don’t count as unread', async () => {
    const group = await ok(ALICE, 'create_group_conversation', { group_title: 'G', member_usernames: ['Bob', 'Carol'] });
    await ok(ALICE, 'mark_conversation_read', { conversation: group });
    await ok(ALICE, 'block_user', { other_user: BOB });
    await ok(BOB, 'send_message', { conversation: group, message_body: 'still here' });
    expect(await ok(ALICE, 'get_unread_conversation_count')).toBe(0);
    await ok(CAROL, 'send_message', { conversation: group, message_body: 'hi' });
    expect(await ok(ALICE, 'get_unread_conversation_count')).toBe(1);
  });

  test('message limits', async () => {
    const convo = await ok(ALICE, 'start_direct_conversation', { other_username: 'Bob' });
    expect(await refused(ALICE, 'send_message', { conversation: convo, message_body: '   ' })).toContain('Type a message');
    expect(await refused(ALICE, 'send_message', { conversation: convo, message_body: 'x'.repeat(2001) })).toContain('2,000');
    expect(await refused(ALICE, 'send_message', { conversation: convo, message_body: 'hi', shared_form_id: 9999 })).toContain('catalogue');
    for (let i = 0; i < 20; i += 1) await ok(ALICE, 'send_message', { conversation: convo, message_body: `m${i}` });
    expect(await refused(ALICE, 'send_message', { conversation: convo, message_body: 'one more' })).toContain('Slow down');
  });
});

describe('forums', () => {
  beforeEach(async () => {
    await person(ALICE, 'Devi_01');
    await person(BOB, 'Bob');
    await person(ADMIN, 'Mod');
    db.query("UPDATE profiles SET role = 'admin' WHERE id = ?").run(ADMIN);
    db.exec("INSERT INTO forum_categories (id, slug, name, sort_order, admin_only_posts) VALUES (1, 'announcements', 'Announcements', 0, 1), (2, 'trading', 'Trading', 1, 0)");
  });

  test('posting, reading signed out, comments, votes', async () => {
    expect(await refused(ALICE, 'create_forum_post', { category: 'announcements', post_title: 'Hello', post_body: '' })).toContain('Only admins');
    const post = await ok(ALICE, 'create_forum_post', { category: 'trading', post_title: '  LF shiny Mewtwo ', post_body: 'anyone?', shared_form_id: 150 });
    const [listed] = await ok(null, 'list_forum_posts', { category_slug: 'trading', sort_by: 'new' });
    expect(listed).toMatchObject({ id: post, title: 'LF shiny Mewtwo', author_username: 'Devi_01', my_vote: null, comment_count: 0, pokemon_form_id: 150 });

    const c1 = await ok(BOB, 'create_forum_comment', { post, parent: null, comment_body: 'me!' });
    await ok(ALICE, 'create_forum_comment', { post, parent: c1, comment_body: 'nice' });
    expect((await ok(null, 'get_forum_post', { post }))[0].comment_count).toBe(2);
    const comments = await ok(null, 'get_forum_comments', { post });
    expect(comments.map((c: any) => [c.body, c.depth])).toEqual([['me!', 0], ['nice', 1]]);

    expect(await ok(BOB, 'vote_forum_post', { post, vote: 1 })).toBe(1);
    expect(await ok(BOB, 'vote_forum_post', { post, vote: -1 })).toBe(-1);
    expect(await ok(ALICE, 'vote_forum_post', { post, vote: 1 })).toBe(0);
    expect(await ok(BOB, 'vote_forum_post', { post, vote: 0 })).toBe(1);
    expect((await ok(ALICE, 'get_forum_post', { post }))[0].my_vote).toBe(1);
    expect(await ok(BOB, 'vote_forum_comment', { comment: c1, vote: 1 })).toBe(1);
    expect(await refused(BOB, 'vote_forum_post', { post, vote: 5 })).toContain('+1, -1 or 0');

    const [cat] = (await ok(null, 'list_forum_categories')).filter((c: any) => c.slug === 'trading');
    expect(cat).toMatchObject({ post_count: 1, admin_only_posts: false });
  });

  test('editing and deleting is yours only; deleted posts hide their author', async () => {
    const post = await ok(ALICE, 'create_forum_post', { category: 'trading', post_title: 'Title', post_body: 'Body' });
    expect(await refused(BOB, 'edit_forum_post', { post, post_title: 'Hacked', post_body: '' })).toContain('your own');
    await ok(ALICE, 'edit_forum_post', { post, post_title: 'Title 2', post_body: 'Body 2' });
    const c = await ok(BOB, 'create_forum_comment', { post, comment_body: 'reply' });
    expect(await refused(ALICE, 'delete_forum_comment', { comment: c })).toContain('your own');
    await ok(BOB, 'delete_forum_comment', { comment: c });
    expect((await ok(null, 'get_forum_post', { post }))[0].comment_count).toBe(0);
    await ok(ALICE, 'delete_forum_post', { post });
    const [gone] = await ok(null, 'get_forum_post', { post });
    expect(gone).toMatchObject({ title: '[deleted]', body: '', author_id: null, is_deleted: true });
    expect(await ok(null, 'list_forum_posts', { category_slug: 'trading' })).toEqual([]);
  });

  test('admins pin, lock and remove; locked posts take no comments', async () => {
    const post = await ok(ALICE, 'create_forum_post', { category: 'trading', post_title: 'Pin me', post_body: '' });
    expect(await refused(ALICE, 'admin_set_forum_post_flags', { post, pinned: true, locked: null })).toContain('Only admins');
    await ok(ADMIN, 'admin_set_forum_post_flags', { post, pinned: true, locked: true });
    expect(await refused(BOB, 'create_forum_comment', { post, comment_body: 'hi' })).toContain('locked');
    await ok(ADMIN, 'create_forum_comment', { post, comment_body: 'Locked, sorry' });
    const newer = await ok(BOB, 'create_forum_post', { category: 'trading', post_title: 'Newer', post_body: '' });
    // Pinned first inside its category, whatever the sort.
    expect((await ok(null, 'list_forum_posts', { category_slug: 'trading', sort_by: 'new' })).map((p: any) => p.id)).toEqual([post, newer]);
    await ok(ADMIN, 'admin_remove_forum_content', { content_kind: 'post', content: post });
    expect((await ok(null, 'get_forum_post', { post }))[0]).toMatchObject({ removed_by_admin: true, is_pinned: false });
  });

  test('blocks fold away and stop replies; hot sort and paging', async () => {
    const post = await ok(BOB, 'create_forum_post', { category: 'trading', post_title: 'From Bob', post_body: '' });
    await ok(ALICE, 'block_user', { other_user: BOB });
    expect((await ok(ALICE, 'get_forum_post', { post }))[0].author_blocked).toBe(true);
    expect(await refused(ALICE, 'create_forum_comment', { post, comment_body: 'hi' })).toContain('cannot reply');
    expect(await refused(BOB, 'create_forum_post', { category: 'trading', post_title: 'x', post_body: '' })).toContain('3–120');
    for (let i = 0; i < 4; i += 1) await ok(BOB, 'create_forum_post', { category: 'trading', post_title: `Post ${i}`, post_body: '' });
    expect(await refused(BOB, 'create_forum_post', { category: 'trading', post_title: 'Sixth', post_body: '' })).toContain('5 times an hour');
    expect(await ok(null, 'list_forum_posts', { category_slug: null, sort_by: 'hot', page_limit: 2, page_offset: 0 })).toHaveLength(2);
    expect(await ok(null, 'list_forum_posts', { category_slug: null, sort_by: 'hot', page_limit: 2, page_offset: 4 })).toHaveLength(1);
  });
});

describe('reports', () => {
  beforeEach(async () => {
    await person(ALICE, 'Devi_01');
    await person(BOB, 'Bob');
    await person(ADMIN, 'Mod');
    db.query("UPDATE profiles SET role = 'admin' WHERE id = ?").run(ADMIN);
  });

  test('report a user and a message, once; admins review and resolve', async () => {
    const r1 = await ok(ALICE, 'submit_report', { report_target_type: 'user', report_target_id: BOB, report_reason: 'spam', report_details: ' bot ' });
    expect(await ok(ALICE, 'submit_report', { report_target_type: 'user', report_target_id: BOB, report_reason: 'scam' })).toBe(r1);
    expect(await refused(ALICE, 'submit_report', { report_target_type: 'user', report_target_id: ALICE, report_reason: 'spam' })).toContain('yourself');

    await befriend(ALICE, BOB, 'Bob');
    const convo = await ok(ALICE, 'start_direct_conversation', { other_username: 'Bob' });
    const msg = await ok(BOB, 'send_message', { conversation: convo, message_body: 'buy gold' });
    await person(CAROL, 'Carol');
    // Only people in the chat can report its messages.
    expect(await refused(CAROL, 'submit_report', { report_target_type: 'message', report_target_id: msg.id, report_reason: 'spam' })).toContain('cannot see');
    await ok(ALICE, 'submit_report', { report_target_type: 'message', report_target_id: msg.id, report_reason: 'scam' });

    expect(await refused(ALICE, 'get_reports', { status_filter: 'open' })).toContain('Only admins');
    const open = await ok(ADMIN, 'get_reports', { status_filter: 'open' });
    expect(open.map((r: any) => [r.target_type, r.target_username, r.reporter_username, r.content_snapshot])).toEqual([
      ['message', 'Bob', 'Devi_01', 'buy gold'],
      ['user', 'Bob', 'Devi_01', null],
    ]);
    await ok(ADMIN, 'resolve_report', { report_id: r1, new_status: 'actioned', note: 'warned' });
    const [done] = await ok(ADMIN, 'get_reports', { status_filter: 'actioned' });
    expect(done).toMatchObject({ admin_note: 'warned', resolved_by_username: 'Mod' });
    expect(await refused(BOB, 'resolve_report', { report_id: r1, new_status: 'dismissed' })).toContain('Only admins');
  });
});

describe('Bank tools', () => {
  beforeEach(async () => {
    await person(ALICE, 'Devi_01');
    await person(ADMIN, 'Mod');
    db.query("UPDATE profiles SET role = 'admin' WHERE id = ?").run(ADMIN);
  });

  test('checklist and ribbon plans are private and summarised', async () => {
    await ok(ALICE, 'add_bank_checklist_item', { label: 'Shiny Mewtwo', form_id: 150, shiny: true, location: 'bank', box_note: 'Box 3', hold_for_ribbons: true });
    await ok(ALICE, 'add_bank_checklist_item', { label: 'Pikachu', form_id: 25, shiny: false, location: 'game_3ds', box_note: '', hold_for_ribbons: false });
    const list = await ok(ALICE, 'get_bank_checklist');
    expect(list).toHaveLength(2);
    expect(await ok(BOB, 'get_bank_checklist')).toEqual([]);
    await ok(BOB, 'remove_bank_checklist_item', { id: list[0].id });
    await ok(ALICE, 'update_bank_checklist_item', { id: list[1].id, moved: true });

    await ok(ALICE, 'add_ribbon_plan', { label: 'Ribbon Mewtwo', form_id: 150, shiny: true, origin: 'xy', current_stage: 'gen6' });
    const [plan] = await ok(ALICE, 'get_ribbon_plans');
    await ok(ALICE, 'update_ribbon_plan', { id: plan.id, completed_ribbons: ['champion-kalos'], notes: 'next: ORAS contests' });
    expect((await ok(ALICE, 'get_ribbon_plans'))[0]).toMatchObject({ completed_ribbons: ['champion-kalos'], skipped_ribbons: [], notes: 'next: ORAS contests' });
    expect(await refused(ALICE, 'add_ribbon_plan', { label: 'x', shiny: false, origin: 'swsh', current_stage: 'gen8' })).toContain('origin');

    const [summary] = await ok(ALICE, 'get_bank_prep_summary');
    expect(summary).toEqual({ still_to_move: 1, held_for_ribbons: 1, moved: 1, active_plans: 1, last_chance_open: 0 });
  });

  test('last-chance list: admins edit, everyone sees published, ticks are yours', async () => {
    const entry = { slug: 'ranger-manaphy', title: 'Ranger Manaphy', category: 'event', description: '', species_id: 25, form_id: null, source_url: 'https://example.com', sort_order: 1, is_published: true };
    expect(await refused(ALICE, 'save_last_chance_entry', entry)).toContain('Only admins');
    await ok(ADMIN, 'save_last_chance_entry', entry);
    await ok(ADMIN, 'save_last_chance_entry', { ...entry, slug: 'draft', title: 'Draft', is_published: false });
    expect(await refused(ADMIN, 'save_last_chance_entry', { ...entry, title: 'Dupe' })).toContain('slug');
    expect(await ok(null, 'get_last_chance_list')).toHaveLength(1);
    expect(await ok(ADMIN, 'get_last_chance_list')).toHaveLength(2);
    expect(await ok(null, 'get_last_chance_for_pokemon', { species_id: 25, form_ids: [] })).toHaveLength(1);

    const [published] = await ok(null, 'get_last_chance_list');
    await ok(ALICE, 'set_last_chance_tick', { entry_id: published.id, done: true });
    expect(await ok(ALICE, 'get_my_last_chance_ticks')).toEqual([published.id]);
    expect((await ok(ALICE, 'get_bank_prep_summary'))[0].last_chance_open).toBe(0);
    const draft = (await ok(ADMIN, 'get_last_chance_list')).find((e: any) => !e.is_published);
    expect(await refused(ALICE, 'set_last_chance_tick', { entry_id: draft.id, done: true })).toContain('no longer exists');
    await ok(ADMIN, 'delete_last_chance_entry', { id: published.id });
    expect(await ok(ALICE, 'get_my_last_chance_ticks')).toEqual([]);
  });
});
