// api/_lib/cf-worker-auth.js
// Generic auth helper for ALL authed CF workers.
// Reads per-worker secrets from Vercel env vars and makes authed requests
// with X-Proxy-Key header + /p/<URL_PATH_SECRET>/ URL prefix.
//
// Env var naming convention:
//   <WORKER_PREFIX>_HEADER_SECRET   — 9-char X-Proxy-Key value
//   <WORKER_PREFIX>_URL_PATH_SECRET — 43-char URL path secret
//
// WORKERS map: worker_key → { base, envPrefix }
// worker_key is the URL path segment used in /api/<worker_key>/...

const WORKERS = {
  ruri:                  { base: 'https://ruri.bionmovies47.workers.dev',                  envPrefix: 'RURI' },
  // t289: TMDB watch page backend (comments/ratings/reports over a SQLite
  // Durable Object). forwardAuth passes the caller's own Supabase JWT through
  // so the worker can verify the user server-side (token never stored).
  'ruri-watch':          { base: 'https://ruri-watch.bionmovies47.workers.dev',            envPrefix: 'RURI_WATCH', forwardAuth: true },
  anikoto:               { base: 'https://anikoto.bionmovies47.workers.dev',               envPrefix: 'ANIKOTO' },
  'anikoto-proxy':       { base: 'https://anikoto-proxy.zeraf.workers.dev',                envPrefix: 'ANIKOTO_PROXY' },
  'ipapi-proxy':         { base: 'https://ipapi-proxy.bionmovies47.workers.dev',           envPrefix: 'IPAPI_PROXY' },
  'supabase-search-proxy': { base: 'https://supabase-search-proxy.bionmovies47.workers.dev', envPrefix: 'SUPABASE_SEARCH_PROXY' },
  'ani-pm-proxy':        { base: 'https://ani-pm-proxy.bionmovies47.workers.dev',          envPrefix: 'ANI_PM_PROXY' },
  'aniumi-data-proxy':   { base: 'https://aniumi-data-proxy.bionmovies47.workers.dev',     envPrefix: 'ANIUMI_DATA_PROXY' },
  jikan:                 { base: 'https://jikan-api-bohb.onrender.com',                    envPrefix: 'JIKAN', pathPrefix: 'v4', headerOnly: true },
  // t227: authed OWNER VERCEL PROJECTS (same X-Proxy-Key + /p/<secret>/ scheme
  // as the CF workers — verified against the vault, 2026-11-25). These were
  // previously called DIRECTLY from the browser, which started 401-ing once
  // their auth middleware went live (broken /schedule anime tab + t130 legs).
  'anilist-my-proxy':    { base: 'https://anilist-my-proxy.vercel.app',                    envPrefix: 'ANILIST_MY_PROXY' },
  'anilist-scraper':     { base: 'https://anilist-scraper-steel.vercel.app',               envPrefix: 'ANILIST_SCRAPER' },
  // t295 — NEW ANIME SOURCES (owner Vercel 3rd-account redeployments of the
  // SAME repos, deployed on the "vercel 2nd account" projects
  // anilist-my-proxy-vercel / anilist-koto-graphql-vercel / anilist-scraper-vercel
  // under the -ver.vercel.app domains). Verified live 2026-12-30: each -ver
  // deployment accepts the SAME X-Proxy-Key + /p/<URL_PATH_SECRET> pair as its
  // original project, so the SAME envPrefix (and env vars) is reused — no new
  // secrets needed. These are the PRIMARY legs; the paused 1st-account
  // projects stay in the chain as automatic fallbacks (cfWorkerFetch walks
  // `chain` left-to-right, first success wins) so nothing else breaks when
  // an account un-pauses.
  'anilist-my-proxy-ver':     { base: 'https://anilist-my-proxy-ver.vercel.app',           envPrefix: 'ANILIST_MY_PROXY' },
  'anilist-scraper-ver':      { base: 'https://anilist-scraper-ver.vercel.app',            envPrefix: 'ANILIST_SCRAPER' },
  'anilist-koto-graphql':     { base: 'https://anilist-koto-graphql.vercel.app',           envPrefix: 'ANILIST_KOTO_GRAPHQL' },
  'anilist-koto-graphql-ver': { base: 'https://anilist-koto-graphql-ver.vercel.app',       envPrefix: 'ANILIST_KOTO_GRAPHQL' },
};

// t295 — per-key failover chains. The FIRST key is the live primary; the
// remaining keys are only tried when the primary fails (timeout/5xx/401/404).
// Order rationale: the -ver deployments (2nd account) are the only upstreams
// currently serving; the 1st-account originals return once that account's
// usage pause lifts, so they stay as lower legs.
const WORKER_CHAINS = {
  'anilist-my-proxy':       ['anilist-my-proxy-ver', 'anilist-my-proxy'],
  'anilist-scraper':        ['anilist-scraper-ver', 'anilist-scraper'],
  'anilist-koto-graphql':   ['anilist-koto-graphql-ver', 'anilist-koto-graphql'],
};

/**
 * Fetch from an authed CF worker.
 * @param {string} workerKey - key in WORKERS map (e.g. "ruri")
 * @param {string} path - path on the worker (e.g. "/s-mal/anime/search?q=naruto")
 * @param {object} opts - { signal, method, headers, body }
 * @returns {Promise<Response>}
 */
export async function cfWorkerFetch(workerKey, path, opts = {}) {
  // t295 — transparent failover: keys with a WORKER_CHAINS entry walk the
  // chain left-to-right (each leg gets its own deadline when the caller
  // passes a numeric-ish timeout via AbortSignal.timeout). First OK response
  // wins; the original single-upstream behavior is preserved when a chain
  // key is absent. Chain legs never recurse (all chain members are leaves).
  const chain = WORKER_CHAINS[workerKey];
  if (chain) {
    const errs = [];
    for (const key of chain) {
      if (!WORKERS[key]) continue; // unknown leg — skip, never recurse
      try {
        return await cfWorkerFetch(key, path, opts);
      } catch (e) {
        errs.push(`${key}: ${e && e.message ? e.message : e}`);
      }
    }
    throw new Error(`all upstream legs failed for ${workerKey} [${chain.join(' → ')}] :: ${errs.join(' | ')}`);
  }
  const w = WORKERS[workerKey];
  if (!w) throw new Error(`Unknown CF worker: ${workerKey}`);
  const headerSecret = process.env[`${w.envPrefix}_HEADER_SECRET`];
  const urlSecret    = process.env[`${w.envPrefix}_URL_PATH_SECRET`];
  if (!headerSecret || !urlSecret) {
    throw new Error(`Missing env vars for ${workerKey}: ${w.envPrefix}_HEADER_SECRET / ${w.envPrefix}_URL_PATH_SECRET`);
  }
  const cleanPath = path.replace(/^\/+/, '');
  const fullPath = w.pathPrefix ? `${w.pathPrefix}/${cleanPath}` : cleanPath;
  // For header-only auth (e.g. Jikan on Render), don't add /p/<secret>/ prefix
  const url = w.headerOnly ? `${w.base}/${fullPath}` : `${w.base}/p/${urlSecret}/${fullPath}`;
  return fetch(url, {
    method: opts.method || 'GET',
    headers: {
      'X-Proxy-Key': headerSecret,
      'Accept': 'application/json',
      ...(opts.headers || {}),
    },
    body: opts.body,
    signal: opts.signal,
  });
}

/**
 * Fetch JSON from an authed CF worker.
 */
export async function cfWorkerFetchJson(workerKey, path, opts = {}) {
  const res = await cfWorkerFetch(workerKey, path, opts);
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${workerKey}`);
  return res.json();
}

export { WORKERS };
