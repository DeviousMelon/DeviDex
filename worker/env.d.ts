// The Worker's bindings. Cloudflare's own types (@cloudflare/workers-types)
// cover D1, Durable Objects and the rest.

interface Env {
  /** The site's static files (dist), including /data. */
  ASSETS: Fetcher;
  /** User data. */
  DB: D1Database;
  /** One live-update hub per signed-in person (worker/live.ts). */
  LIVE: DurableObjectNamespace;
  /** e.g. https://vzbsgmhheuskpxjixfco.supabase.co — logins stay on Supabase Auth for now. */
  SUPABASE_URL: string;
}
