// The Worker checks Pokémon, game and species ids against the same static
// files the site serves, so D1 never stores something that doesn't exist.
// The files are read through the ASSETS binding (no network hop) and kept for
// the life of the Worker instance.

export type FormRow = {
  id: number;
  slug: string;
  species_id: number;
  is_default: boolean;
  is_trackable: boolean;
  form_category: string;
};
export type SpeciesRow = { id: number; slug: string };
export type GameRow = { id: number; slug: string };

type Tables = {
  pokemon_forms: FormRow[];
  pokemon_species: SpeciesRow[];
  games: GameRow[];
};

const cache = new Map<keyof Tables, Promise<unknown>>();

export function catalogTable<K extends keyof Tables>(env: Env, name: K): Promise<Tables[K]> {
  let pending = cache.get(name) as Promise<Tables[K]> | undefined;
  if (!pending) {
    pending = env.ASSETS.fetch(`https://assets.local/data/catalog/${name}.json`)
      .then(async (response) => {
        if (!response.ok) throw new Error(`${name}.json: HTTP ${response.status}`);
        return (await response.json()) as Tables[K];
      })
      .catch((error) => {
        cache.delete(name);
        throw error;
      });
    cache.set(name, pending);
  }
  return pending;
}

const derived = new Map<string, Promise<unknown>>();
function memo<T>(key: string, build: () => Promise<T>): Promise<T> {
  let pending = derived.get(key) as Promise<T> | undefined;
  if (!pending) {
    pending = build().catch((error) => {
      derived.delete(key);
      throw error;
    });
    derived.set(key, pending);
  }
  return pending;
}

export function knownFormIds(env: Env): Promise<Set<number>> {
  return memo('formIds', async () => new Set((await catalogTable(env, 'pokemon_forms')).map((row) => row.id)));
}

export function formsById(env: Env): Promise<Map<number, FormRow>> {
  return memo('formsById', async () => new Map((await catalogTable(env, 'pokemon_forms')).map((row) => [row.id, row])));
}

/** Slug lookups are case-insensitive, like the Postgres restore functions. */
export function formsBySlug(env: Env): Promise<Map<string, FormRow>> {
  return memo('formsBySlug', async () => new Map((await catalogTable(env, 'pokemon_forms')).map((row) => [row.slug.toLowerCase(), row])));
}

export function speciesById(env: Env): Promise<Map<number, SpeciesRow>> {
  return memo('speciesById', async () => new Map((await catalogTable(env, 'pokemon_species')).map((row) => [row.id, row])));
}

export function speciesBySlug(env: Env): Promise<Map<string, SpeciesRow>> {
  return memo('speciesBySlug', async () => new Map((await catalogTable(env, 'pokemon_species')).map((row) => [row.slug.toLowerCase(), row])));
}

export function gamesById(env: Env): Promise<Map<number, GameRow>> {
  return memo('gamesById', async () => new Map((await catalogTable(env, 'games')).map((row) => [row.id, row])));
}

export function gamesBySlug(env: Env): Promise<Map<string, GameRow>> {
  return memo('gamesBySlug', async () => new Map((await catalogTable(env, 'games')).map((row) => [row.slug.toLowerCase(), row])));
}

/** Clears the cache. Tests use this between runs. */
export function resetCatalogCache() {
  cache.clear();
  derived.clear();
}
