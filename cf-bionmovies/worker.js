// ─────────────────────────────────────────────────────────────────────────
// bionmovies — Cloudflare Worker entry for the AniWind site migration
// (ruristream.vercel.app → bionmovies.<subdomain>.workers.dev)
//
// DESIGN: the site is a STATIC site (8 HTML pages + shared.js + js/ + data/)
// with 13 Vercel Node serverless functions under api/. This worker:
//   1. serves static assets via the [assets] binding (run_worker_first only
//      for /api/* and /jikan/* — asset requests never invoke the worker, so
//      they stay free/unlimited and never burn CPU like Vercel's Fluid pool)
//   2. wraps EVERY Vercel handler unchanged behind a tiny req/res shim so the
//      5,300 lines of API business logic stay byte-for-byte identical
//   3. reproduces vercel.json's rewrites/redirects semantics:
//        /api/<route>[/path]  → tmdb-proxy with doc= / <x>_path= injected
//        /jikan/<path>        → transparent proxy to api.jikan.moe/v4
//        /terms /privacy      → 301s; page rewrites live in site/_redirects
//
// NODE SHIM: handlers use exactly { req.method,url,query,headers,body } ×
// { res.status,setHeader,json,send,end } (audited 2026-12-28). Vercel merges
// rewrite query params into the FINAL request URL — handlers re-parse
// req.url themselves, so the shim rebuilds the URL with injected params.
//
// SECRETS: every credential reaches this worker as a Workers secret
// (process.env under nodejs_compat). NOTHING is inlined in client code or
// this file — same rule as the Vercel deployment.
// ─────────────────────────────────────────────────────────────────────────

import tmdbProxy      from '../api/tmdb-proxy.js';
import browse         from '../api/browse.js';
import column         from '../api/[column].js';
import tmdbLive       from '../api/tmdb-live.js';
import anilist        from '../api/anilist.js';
import infoCache      from '../api/info-cache/[key].js';
import trendingCache  from '../api/trending-cache/[period].js';
import recentCache    from '../api/recently-completed-cache/[page].js';
import sidebarCache   from '../api/sidebar-cache/index.js';
import aniSchedule    from '../api/ani-schedule/[day].js';
import tvmazeSchedule from '../api/tvmaze-schedule/[day].js';
import profileLookup  from '../api/profile-lookup/index.js';
import { setCfEnv }   from '../api/_lib/cf-worker-auth.js';

// ── Vercel-node → Web shim ────────────────────────────────────────────────

function collectQuery(urlObj) {
  // Vercel semantics: single value → string; repeated key → array of strings.
  const q = Object.create(null);
  for (const [k, v] of urlObj.searchParams) {
    if (k in q) q[k] = Array.isArray(q[k]) ? q[k].concat(v) : [q[k], v];
    else q[k] = v;
  }
  return q;
}

function makeReq(request, urlObj, extraParams) {
  // vercel.json rewrite destinations append params to the query — handlers
  // re-parse req.url, so the shim must expose the MERGED query string.
  let url = urlObj.pathname;
  if (extraParams && Object.keys(extraParams).length) {
    const sp = new URLSearchParams(urlObj.search);
    for (const [k, v] of Object.entries(extraParams)) sp.set(k, v);
    url += '?' + sp.toString();
  } else {
    url += urlObj.search;
  }
  return {
    method: request.method,
    url,
    query: collectQuery(new URL(url, 'https://shim.local')),
    headers: Object.fromEntries(request.headers),
    body: null,
  };
}

async function hydrateBody(request, req) {
  if (request.method === 'GET' || request.method === 'HEAD') return;
  try {
    const text = await request.text();
    const ct = (request.headers.get('content-type') || '').toLowerCase();
    if (ct.includes('application/json')) {
      try { req.body = JSON.parse(text); return; } catch { /* fallthrough */ }
    }
    req.body = text;
  } catch { req.body = null; }
}

class NodeRes {
  constructor() {
    this._headers = {};
    this._status = 200;
    this._body = null;
    this._done = false;
    this.statusCode = 200;
  }
  setHeader(k, v) { this._headers[String(k).toLowerCase()] = v; return this; }
  getHeader(k) { return this._headers[String(k).toLowerCase()]; }
  status(c) { this._status = c; this.statusCode = c; return this; }
  json(o) {
    if (!this._headers['content-type']) this._headers['content-type'] = 'application/json';
    this._body = JSON.stringify(o);
    this._done = true;
    return this;
  }
  send(s) {
    if (!this._headers['content-type']) this._headers['content-type'] = 'text/html; charset=utf-8';
    this._body = typeof s === 'string' ? s : String(s);
    this._done = true;
    return this;
  }
  end(s) {
    if (s !== undefined && s !== null) this._body = this._body ? this._body + s : String(s);
    if (!this._headers['content-type'] && typeof this._body === 'string') {
      this._headers['content-type'] = 'text/plain; charset=utf-8';
    }
    this._done = true;
    return this;
  }
  toResponse() {
    const h = new Headers();
    for (const [k, v] of Object.entries(this._headers)) {
      if (v !== undefined && v !== null) h.set(k, Array.isArray(v) ? v.join(', ') : String(v));
    }
    const body = this._body === null || this._body === undefined ? null : this._body;
    return new Response(body, { status: this._status, headers: h });
  }
}

async function run(handler, request, urlObj, extraParams) {
  const req = makeReq(request, urlObj, extraParams);
  await hydrateBody(request, req);
  const res = new NodeRes();
  const out = await handler(req, res);
  return out instanceof Response ? out : res.toResponse();
}

// ── vercel.json rewrite map for the tmdb-proxy hub ───────────────────────
// source → { handler target param }
const HUB = {
  '/api/animethemes':      (rest) => rest === null ? { at_path: 'anime' } : { at_path: rest },
  '/api/tmdb-proxy':       (rest) => rest === null ? {} : { path: rest },
  '/api/tumi':             (rest) => rest === null ? { doc: 'tumi' } : { tumi_path: rest },
  '/api/ruri':             (rest) => rest === null ? { doc: 'ruri' } : { ruri_path: rest },
  '/api/anikoto':          (rest) => rest === null ? { doc: 'anikoto' } : { anikoto_path: rest },
  '/api/ipapi':            (rest) => rest === null ? { doc: 'ipapi' } : { ipapi_path: rest },
  '/api/supabase-search':  (rest) => rest === null ? { doc: 'supabase-search' } : { supabase_search_path: rest },
  '/api/watch':            (rest) => rest === null ? { doc: 'watch' } : { watch_path: rest },
  '/api/anilist-proxy':    (rest) => rest === null ? { doc: 'anilist-proxy' } : { alproxy_path: rest },
  '/api/anilist-scraper':  (rest) => rest === null ? { doc: 'anilist-scraper' } : { alscraper_path: rest },
  '/api/jikan':            (rest) => rest === null ? { doc: 'jikan' } : { jk: rest },
};

// vercel.json redirect (permanent: true) — rewrites live in _redirects
const PAGE_REDIRECTS = { '/terms': '/terms-&-Condition', '/privacy': '/privacy-policy' };

const JIKAN_UPSTREAM = 'https://api.jikan.moe/v4/';

export default {
  async fetch(request, env, ctx) {
    setCfEnv(env); // t294: let auth libs use service bindings on CF (null-op on Vercel)
    globalThis.__BION_ENV = env; // t294f: shared across any esbuild module copies
    const urlObj = new URL(request.url);
    const p = urlObj.pathname;

    try {
      // vercel.json redirects (permanent: true → 308)
      if (PAGE_REDIRECTS[p]) {
        return Response.redirect(new URL(PAGE_REDIRECTS[p], urlObj.origin).toString(), 308);
      }

      // /jikan/:path* — vercel.json REWRITE (transparent proxy, URL must not change)
      // t294f: api.jikan.moe is itself behind Cloudflare and workerd->CF
      // fetches time out (522); fall back to the owner's self-hosted Render
      // jikan mirror (same v4 API, already proven by /api/jikan).
      if (p === '/jikan' || p.startsWith('/jikan/')) {
        const rest = p.replace(/^\/jikan\/?/, '');
        const upstreams = [
          { url: JIKAN_UPSTREAM + rest + urlObj.search, auth: false },
          { url: 'https://jikan-api-bohb.onrender.com/v4/' + rest + urlObj.search, auth: true },
        ];
        let up = null, lastErr = null;
        for (const u of upstreams) {
          try {
            const headers = { Accept: 'application/json', 'User-Agent': 'bionmovies-site/1.0' };
            // Render mirror is the authed self-hosted jikan (same scheme as
            // cf-worker-auth's jikan entry: X-Proxy-Key + JIKAN_HEADER_SECRET)
            if (u.auth && env.JIKAN_HEADER_SECRET) headers['X-Proxy-Key'] = env.JIKAN_HEADER_SECRET;
            up = await fetch(u.url, {
              method: request.method, headers,
              signal: AbortSignal.timeout(20000),
            });
            if (up.ok) break;
            if (u.auth) break; // last resort — return its response (even 4xx)
          } catch (e) { lastErr = e; up = null; }
        }
        if (!up) {
          return new Response(JSON.stringify({ error: 'Jikan upstreams failed', detail: String(lastErr && lastErr.message || lastErr) }), {
            status: 502, headers: { 'Content-Type': 'application/json' } });
        }
        const h = new Headers(up.headers);
        h.set('Access-Control-Allow-Origin', '*');
        return new Response(up.body, { status: up.status, headers: h });
      }

      // /api router — worker runs first only for /api/* (run_worker_first)
      if (p === '/api' || p.startsWith('/api/')) {
        const segs = p.slice(4).split('/').filter(Boolean); // after 'api/'
        const head = segs.length ? segs[0] : '';

        // 1) tmdb-proxy hub routes (doc/<x>_path params)
        if (head && HUB['/api/' + head]) {
          const rest = segs.length > 1 ? segs.slice(1).join('/') : null;
          return run(tmdbProxy, request, urlObj, HUB['/api/' + head](rest));
        }

        // 2) direct function routes
        if (p === '/api/browse')          return run(browse, request, urlObj);
        if (p === '/api/tmdb-live')       return run(tmdbLive, request, urlObj);
        if (p === '/api/anilist')         return run(anilist, request, urlObj);
        if (p === '/api/profile-lookup')  return run(profileLookup, request, urlObj);
        if (p === '/api/sidebar-cache')   return run(sidebarCache, request, urlObj);
        // Vercel injects dynamic segments into req.query.<name> — replicate:
        if (head === 'info-cache' && segs.length === 2)   return run(infoCache, request, urlObj, { key: segs[1] });
        if (head === 'trending-cache' && segs.length === 2) return run(trendingCache, request, urlObj, { period: segs[1] });
        if (head === 'recently-completed-cache' && segs.length === 2) return run(recentCache, request, urlObj, { page: segs[1] });
        if (head === 'ani-schedule' && segs.length === 2) return run(aniSchedule, request, urlObj, { day: segs[1] });
        if (head === 'tvmaze-schedule' && segs.length === 2) return run(tvmazeSchedule, request, urlObj, { day: segs[1] });

        // 3) single-segment catch-all → api/[column].js (Vercel dynamic segment)
        if (segs.length === 1) return run(column, request, urlObj, { column: head });

        return new Response(JSON.stringify({ error: 'Not found' }), {
          status: 404, headers: { 'Content-Type': 'application/json' },
        });
      }

      // everything else → static assets (also 404 page handling)
      return env.ASSETS.fetch(request);
    } catch (err) {
      return new Response(JSON.stringify({ error: 'Worker error', detail: String(err && err.message || err) }), {
        status: 500, headers: { 'Content-Type': 'application/json' },
      });
    }
  },
};
