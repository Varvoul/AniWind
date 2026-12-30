// shared.js – Complete header, footer, search, and authentication system
(function () {
  'use strict';

  /* ═══════════════════════════════════════════════════════════
     CONSTANTS
  ═══════════════════════════════════════════════════════════ */
  // t268: user auth + bookmarks now live on the 2nd Supabase account
  // (project 'Shin'). Site CONTENT (anime_data / anikoto_data / Neon)
  // stays on the original accounts — only the auth client changed here.
  //
  // t269: the Supabase URL + publishable key are no longer hardcoded in
  // this file (the repo is public and the static bundle embedded them).
  // They are fetched at runtime from /api/supabase-config, a server-side
  // Vercel function that reads Vercel env vars. The key remains Supabase's
  // client-safe key by design — RLS protects all user data — it is simply
  // no longer shipped inside the repository or the JS bundle.
  let SUPABASE_URL      = '';
  let SUPABASE_ANON_KEY = '';
  let supabase          = null;

  /* ── t290: quota-safe localStorage for AUTH + site caches ─────────────
     The site caches large payloads (per-title SWR copies up to 1.8 MB,
     episode/season/MLT pools). On a full origin quota, localStorage.setItem
     throws — and when that happens inside supabase-js the session is never
     saved, so the user is silently signed out on the next page load (and
     the comment-rules flag never sticks either). This adapter guarantees
     auth persistence: on a quota error it evicts ONLY re-fetchable caches
     (never auth tokens, watch progress, user settings or bookmark sync
     keys) and retries the write. Exposed as window.safeLocalStorageSet
     for the page-level caches too. */
  const PROTECTED_KEY_RE = /^(sb-|aniumi_last_activity$|watch:rulesok|watch:settings|wp:|wp_sync_|bk_sync_|ws_sync_|aniumi_pending_geo)/;
  function evictCachesForQuota() {
    // re-fetchable site caches first (oldest timestamp wins when present)
    const evictable = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (!k || PROTECTED_KEY_RE.test(k)) continue;
        if (/^(watch:eps:|watch:seasons:|watch:mlt:|watch:rank:|watch:gif:|info:full_data:swr:|info:full_data:|tmdb_|supabase-search-cache|home:)/.test(k)) {
          let at = 0;
          try { at = (JSON.parse(localStorage.getItem(k) || '{}').at) || 0; } catch {}
          evictable.push({ k, at });
        }
      }
      evictable.sort((a, b) => a.at - b.at);
      let freed = 0;
      for (const { k } of evictable) {
        try { freed += (localStorage.getItem(k) || '').length; localStorage.removeItem(k); } catch {}
        if (freed > 400000) break; // free in 400KB chunks — retry between batches
      }
      return freed > 0;
    } catch { return false; }
  }
  window.safeLocalStorageSet = function safeLocalStorageSet(key, value) {
    try { localStorage.setItem(key, value); return true; } catch {}
    // quota exceeded → evict re-fetchable caches and retry (twice)
    for (let i = 0; i < 2; i++) {
      if (!evictCachesForQuota()) return false;
      try { localStorage.setItem(key, value); return true; } catch {}
    }
    return false;
  };

  async function loadSupabaseClient() {
    for (let attempt = 1; attempt <= 3; attempt++) {
      try {
        const res = await fetch('/api/supabase-config', { cache: 'no-store' });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const cfg = await res.json();
        if (!cfg.url || !cfg.anonKey) throw new Error('incomplete config payload');
        SUPABASE_URL      = cfg.url;
        SUPABASE_ANON_KEY = cfg.anonKey;
        if (cfg.hcaptchaSitekey) hcaptchaSitekey = cfg.hcaptchaSitekey; // t270
        // t290: auth storage adapter — the session survives even when the
        // origin's localStorage is nearly full (evict caches, then save)
        supabase = window.supabase.createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          auth: {
            storage: {
              getItem: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
              setItem: (k, v) => { window.safeLocalStorageSet(k, v); },
              removeItem: (k) => { try { localStorage.removeItem(k); } catch {} },
            },
          },
        });
        window.supabaseClient = supabase; // t269: publish the real client
        return true;
      } catch (err) {
        console.error(`[shared] supabase-config fetch failed (attempt ${attempt}/3):`, err);
        if (attempt < 3) await new Promise(r => setTimeout(r, 500 * attempt));
      }
    }
    console.error('[shared] supabase-config unavailable — auth/bookmark features are offline');
    return false;
  }

  // t269: expose the readiness promise SYNCHRONOUSLY so page-level boot
  // code (info.html auth init) can await the client instead of assuming
  // it already exists.
  window.__supabaseReady = loadSupabaseClient();

  // t270: hCaptcha api.js must only load AFTER the runtime sitekey is set
  // on every .h-captcha div — api.js auto-renders on script load, so the
  // data-sitekey attributes must be final before it executes. If the
  // config endpoint failed, the bundled fallback sitekey is used.
  function bootHcaptcha() {
    document.querySelectorAll('.h-captcha').forEach((el) => {
      if (hcaptchaSitekey) el.setAttribute('data-sitekey', hcaptchaSitekey);
    });
    if (document.querySelector('script[src*="hcaptcha"]')) return;
    const s = document.createElement('script');
    s.src = 'https://js.hcaptcha.com/1/api.js';
    s.async = true; s.defer = true;
    document.head.appendChild(s);
  }

  // t265: Chrome fires the benign "ResizeObserver loop completed with
  // undelivered notifications" console error whenever an observer callback
  // mutates layout in the same frame. It carries no data impact - suppress
  // it so the console stays clean on live loads.
  window.addEventListener('error', (e) => {
    if (e && e.message && /ResizeObserver loop/i.test(e.message)) e.preventDefault();
  });

  // ── Neon (AniUmi-Neon) homepage data ──────────────────────────────────
  // Backs hero slider / top airing / new releases / new on Ruri /
  // upcoming shows / recently completed / trending / most favourite /
  // popular anime / hidden tab / anime schedule on the homepage.
  //
  // One endpoint PER column (not one combined endpoint) — each column has
  // its own dedicated Vercel serverless function backed by a 6-hour
  // server-side cache, so re-fetching the same column repeatedly across
  // page loads costs Neon roughly one real query per 6 hours, not one per
  // request. ani_schedule is further split per day of week.
  //
  // Unlike SUPABASE_ANON_KEY above, there is intentionally NO Neon
  // credential here. The Neon connection string is a full read/write DB
  // credential (and the Neon API key is a full account-management
  // credential) — either one shipped in this file would be readable by
  // anyone who views source on the site, since this repo/file is public.
  // Instead the endpoints below just point at our own serverless
  // functions (api/<column>.js), which hold the real credential
  // server-side as a Vercel env var.
  const NEON_COLUMN_ENDPOINTS = {
    hero_slider:         '/api/hero-slider',
    top_airing:           '/api/top-airing',
    new_releases:         '/api/new-releases',
    new_on_ruri:          '/api/new-on-ruri',
    upcoming_shows:       '/api/upcoming-shows',
    recently_completed:   '/api/recently-completed',
    trending_now:         '/api/trending-now',
    most_favourite:       '/api/most-favourite',
    popular_anime:        '/api/popular-anime',
    hidden_tab:           '/api/hidden-tab',
  };
  // Per-page-load de-dupe only (so two callers asking for the same
  // section in the same page load share one fetch) — the real 6h TTL
  // cache lives server-side, not here.
  const _sectionPromises = {};

  /**
   * Fetches (and de-dupes within this page load) one column's data from
   * its own Neon-backed endpoint. Returns null on any failure so callers
   * can fall back to their existing live API calls.
   */
  async function getHomeData(section) {
    const url = NEON_COLUMN_ENDPOINTS[section];
    if (!url) return null;
    if (_sectionPromises[section]) return _sectionPromises[section];
    const p = fetch(url).then(r => (r.ok ? r.json() : null)).catch(() => null);
    _sectionPromises[section] = p;
    return p;
  }

  /** Fetches one day of the anime schedule from /api/ani-schedule/{day}. */
  async function getAniScheduleDay(day) {
    const key = `ani_schedule:${day}`;
    if (_sectionPromises[key]) return _sectionPromises[key];
    const p = fetch(`/api/ani-schedule/${day}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
    _sectionPromises[key] = p;
    return p;
  }

  /** DB-backed anime list wrapped in the same shape fetchAniList() resolves to. */
  async function dbAniListPage(section) {
    const home = await getHomeData(section);
    const arr = home?.Anime;
    return (Array.isArray(arr) && arr.length > 0) ? { Page: { media: arr } } : null;
  }

  /** DB-backed TMDB list wrapped in the same shape fetchTMDB() resolves to. */
  async function dbTmdbResults(section, type) {
    const home = await getHomeData(section);
    const arr = home?.[type];
    return (Array.isArray(arr) && arr.length > 0) ? { results: arr, page: 1, total_pages: 1 } : null;
  }

  window.getHomeData      = getHomeData;
  window.getAniScheduleDay = getAniScheduleDay;
  window.dbAniListPage   = dbAniListPage;
  window.dbTmdbResults   = dbTmdbResults;

  // V4.7.2 NEW: TVMaze schedule fetching function
  /** Fetches one day of TV show schedule from /api/tvmaze-schedule/{day}. */
  async function getTVMazeScheduleDay(day) {
    const key = `tvmaze_schedule:${day}`;
    if (_sectionPromises[key]) return _sectionPromises[key];
    const p = fetch(`/api/tvmaze-schedule/${day}`).then(r => (r.ok ? r.json() : null)).catch(() => null);
    _sectionPromises[key] = p;
    return p;
  }
  window.getTVMazeScheduleDay = getTVMazeScheduleDay;

  const CF_WORKER_URL     = '/api/tumi'; // Authed t-umi proxy (server-side, secrets in Vercel env)
  const MAPLEE_API_URL    = 'https://mapplee.com/api/tmdb'; // Primary TMDB proxy

  // ── Edge-rate-limited proxy for anime_data/anikoto_data search RPCs ──
  // Deployed Cloudflare Worker (supabase-search-proxy) - whitelists only
  // search_anime_data / get_anime_data_by_mal_ids / search_anikoto_fuzzy
  // and rate-limits per IP before anything reaches Supabase.
  const SEARCH_PROXY_URL  = '/api/supabase-search';

  // ── ruri: jikan-v4-style anime data API over the SAME Supabase tables ──
  // Cloudflare Worker (ruri.bionmovies47.workers.dev) serving anime_data
  // (/s-mal profile) and anikoto_data (/anikoto profile) from Cloudflare's
  // edge with a 5-minute cache per query. PRIMARY source for the anime tab:
  // one endpoint covers both DBs and keeps search traffic off Supabase.
  // If ruri is slow or down, the existing chain below takes over unchanged
  // (edge proxy -> direct RPC -> anikoto RPC -> AniList -> Jikan).
  const RURI_URL          = '/api/ruri';
  // Both ruri search profiles race in PARALLEL (see ruriSearch), so the outer
  // budget must fit the SLOWEST single profile (cold s-mal ~1.1s at the edge +
  // user RTT) instead of their sequential sum - the old 1200ms window is what
  // let a slow-but-alive s-mal payload get discarded. Inner aborts sit just
  // under the outer budget so Promise.allSettled always settles deterministically
  // BEFORE the outer withTimeout fires (no boundary coin-flip).
  const RURI_TIMEOUT_MS         = 1500; // outer budget for the whole ruri race - fallback chain absorbs overruns
  const RURI_SMAL_TIMEOUT_MS    = 1450; // s-mal profile inner abort (< RURI_TIMEOUT_MS)
  const RURI_ANIKOTO_TIMEOUT_MS = 1400; // anikoto profile inner abort (< RURI_SMAL_TIMEOUT_MS)
  const RURI_LIMIT        = 8;   // same page size the RPC search path uses

  // Calls one of the three whitelisted RPCs. Tries the edge proxy first
  // (for rate-limiting), falls back to direct Supabase RPC call with the
  // publishable key if the Worker is unavailable or returns 401 (e.g. when
  // the Worker's secret key hasn't been rotated yet). Mirrors supabase-js's
  // {data, error} return shape so every existing call site below needs no
  // further changes beyond the call itself.
  async function callSearchRPC(fnName, params) {
    // ── Try 1: Cloudflare Worker (edge rate limit) ──
    try {
      const res = await fetch(`${SEARCH_PROXY_URL}/${fnName}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(6000)
      });
      if (res.status === 429) {
        console.warn(`[SearchRPC] Rate limited on ${fnName}`);
        return { data: null, error: { message: 'rate_limited' } };
      }
      if (res.ok) {
        const data = await res.json();
        return { data, error: null };
      }
      // 401 / 5xx → fall through to direct call
      console.warn(`[SearchRPC] Worker returned ${res.status}, falling back to direct Supabase RPC`);
    } catch (e) {
      console.warn(`[SearchRPC] Worker unreachable (${e.message}), falling back to direct Supabase RPC`);
    }

    // ── Try 2: Direct Supabase RPC call with publishable key ──
    // RPCs are SECURITY DEFINER so the publishable key can call them even
    // though direct table SELECT is blocked by RLS. No edge rate-limit, but
    // Supabase's own rate limits still apply.
    try {
      const res = await fetch(`${SUPABASE_URL}/rest/v1/rpc/${fnName}`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'apikey': SUPABASE_ANON_KEY,
          'Authorization': `Bearer ${SUPABASE_ANON_KEY}`
        },
        body: JSON.stringify(params),
        signal: AbortSignal.timeout(6000)
      });
      if (!res.ok) {
        const text = await res.text().catch(() => '');
        return { data: null, error: { message: `HTTP ${res.status}: ${text}` } };
      }
      const data = await res.json();
      return { data, error: null };
    } catch (e) {
      return { data: null, error: { message: e.message } };
    }
  }
  const PROFILE_BUCKET_URL= `${SUPABASE_URL}/storage/v1/object/public/Aniumi/`;
  // NOTE: Frieren.jpeg lives inside the `profile_ava/` folder of the Aniumi bucket,
  // not at the bucket root.  Verified publicly accessible (HTTP 200, 80KB JPEG).
  const DEFAULT_AVATAR    = 'https://uhjucwqiadymmogmwkxc.supabase.co/storage/v1/object/public/Aniumi/profile_ava/Frieren.jpeg';
  // t270: hCaptcha sitekey. The sitekey is the widget's PUBLIC identifier
  // (same class of value as the publishable key) and is now served
  // SERVER-SIDE via /api/supabase-config (Vercel env HCAPTCHA_SITEKEY) so
  // the value is not baked into this public bundle; the constant below is
  // only a resilience fallback for the case where the config endpoint is
  // down. The hCaptcha SECRET is a real credential and lives ONLY in the
  // Supabase auth config (dashboard) — it never enters this repo, the JS
  // bundle, or any browser request. Supabase GoTrue verifies tokens with
  // it server-side; nothing client-side can read it.
  const HCAPTCHA_SITEKEY  = 'c15829b2-c476-46fc-8e64-1b30d5c0c75c';
  const SESSION_MAX_AGE   = 30 * 24 * 60 * 60 * 1000; // 1 month in ms
  // t268: avatars (device uploads + Google-copied + collection picks) now
  // live on Qencode media storage and are served through the qencode-cdn
  // Cloudflare worker (edge-cached 30 days, signed origin fetches — the
  // bucket itself stays PRIVATE and Qencode never sees rapid request
  // storms). Uploads + collection listing go through server-side Vercel
  // endpoints so NO storage credentials reach the browser.
  const AVATAR_CDN_HOST   = 'qencode-cdn.bionmovies47.workers.dev';
  const AVATAR_UPLOAD_URL = 'https://qencode-cdn.bionmovies47.workers.dev/upload';
  const AVATAR_LIST_URL   = 'https://qencode-cdn.bionmovies47.workers.dev/collection';

  // Landscape images for the MOBILE auth modal carousel (crossfade every 3s).
  // Desktop keeps its static left-column image — these are mobile-only.
  const AUTH_CAROUSEL_IMAGES = [
    'https://i.postimg.cc/KjK0mCTK/9cde8b5c-129b-4019-8bb0-65c91b52191a.jpg',
    'https://i.postimg.cc/9MNCs2mn/c6a0dae09f9141a402966858be6768ae.jpg',
    'https://i.postimg.cc/h46KrK3c/0f71ce1f0c0dfb357586848e2000be96.jpg',
    'https://i.postimg.cc/7ZyDFm4f/12fc1dce99f4f6f2a345fcea1a2b2a27.jpg',
    'https://i.postimg.cc/JhpLB8Bv/d28e7da6684d2f604733f1b8f25e83af.jpg',
    'https://i.postimg.cc/nrjpJWMM/9a0d0fda049ebcc44e5cb64b38c5a2f7.jpg'
  ];

  let searchDebounceTimer = null;
  let searchRequestSeq    = 0;   // incremented per dispatched search; used to discard stale/out-of-order responses
  let currentSearchMode   = 'non-anime';
  let currentUser         = null;
  let hcaptchaToken       = '';
  let hcaptchaSitekey     = HCAPTCHA_SITEKEY; // t270: runtime value from the server config
  let cachedGeo           = null;   // { ip, country, country_code, state, city, timezone }

  /* ═══════════════════════════════════════════════════════════
     GEO / IP CAPTURE  — used by both signup & login
     Caches the result so we don't hit the free API multiple times.
  ═══════════════════════════════════════════════════════════ */
  async function getUserGeo() {
    if (cachedGeo) return cachedGeo;
    // Browser local timezone (always available, no API needed)
    const localTz = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
    // Compute UTC offset string e.g. "UTC+6" or "UTC-5"
    const offsetMin  = -new Date().getTimezoneOffset();
    const offsetSign = offsetMin >= 0 ? '+' : '-';
    const offsetHrs  = Math.floor(Math.abs(offsetMin) / 60);
    const offsetMins = Math.abs(offsetMin) % 60;
    const utcOffset  = 'UTC' + offsetSign + offsetHrs + (offsetMins ? ':' + String(offsetMins).padStart(2,'0') : '');
    const fallback = {
      ip: null, country: null, country_code: null,
      state: null, city: null,
      local_timezone: localTz, utc_offset: utcOffset, timezone: localTz
    };
    try {
      // ipapi.co via Cloudflare Worker proxy — no CORS issues
      const res = await fetch('/api/ipapi/json', { cache: 'no-store' });
      if (res.ok) {
        const j = await res.json();
        if (j.success !== false && !j.error) {
          cachedGeo = {
            ip:             j.ip || null,
            country:        j.country_name || null,
            country_code:   j.country_code || null,
            state:          j.region || null,
            city:           j.city || null,
            local_timezone: localTz,
            utc_offset:     utcOffset,
            timezone:       localTz   // kept for backward compat
          };
          return cachedGeo;
        }
      }
    } catch (e) { /* network error — fall through */ }
    try {
      const r2 = await fetch('https://api.ipify.org?format=json', { cache: 'no-store' });
      if (r2.ok) {
        const j2 = await r2.json();
        cachedGeo = { ...fallback, ip: j2.ip || null };
        return cachedGeo;
      }
    } catch (e) { /* give up gracefully */ }
    cachedGeo = fallback;
    return cachedGeo;
  }

  window.onHcaptchaSuccess = (t) => { hcaptchaToken = t; };
  window.onHcaptchaExpired = ()  => { hcaptchaToken = ''; };
  window.onHcaptchaError   = ()  => { hcaptchaToken = ''; };

  /* ═══════════════════════════════════════════════════════════
     SVG ICONS
  ═══════════════════════════════════════════════════════════ */
  const SVG = {
    discord:  `<svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M20.317 4.492c-1.53-.69-3.17-1.2-4.885-1.49a.075.075 0 0 0-.079.036c-.21.369-.444.85-.608 1.23a18.566 18.566 0 0 0-5.487 0 12.36 12.36 0 0 0-.617-1.23A.077.077 0 0 0 8.562 3c-1.714.29-3.354.8-4.885 1.491a.07.07 0 0 0-.032.027C.533 9.093-.32 13.555.099 17.961a.08.08 0 0 0 .031.055 20.03 20.03 0 0 0 5.993 2.98.078.078 0 0 0 .084-.026c.462-.62.874-1.275 1.226-1.963a.075.075 0 0 0-.041-.104 13.2 13.2 0 0 1-1.872-.878.075.075 0 0 1-.008-.125c.126-.093.252-.19.372-.287a.075.075 0 0 1 .078-.01c3.927 1.764 8.18 1.764 12.061 0a.075.075 0 0 1 .079.009c.12.098.245.195.372.288a.075.075 0 0 1-.006.125c-.598.344-1.22.635-1.873.877a.075.075 0 0 0-.041.105c.36.687.772 1.341 1.225 1.962a.077.077 0 0 0 .084.028 19.963 19.963 0 0 0 6.002-2.981.076.076 0 0 0 .032-.054c.5-5.094-.838-9.52-3.549-13.442a.06.06 0 0 0-.031-.028zM8.02 15.278c-1.182 0-2.157-1.069-2.157-2.38 0-1.312.956-2.38 2.157-2.38 1.21 0 2.176 1.077 2.157 2.38 0 1.312-.956 2.38-2.157 2.38zm7.975 0c-1.183 0-2.157-1.069-2.157-2.38 0-1.312.955-2.38 2.157-2.38 1.21 0 2.176 1.077 2.157 2.38 0 1.312-.946 2.38-2.157 2.38z"/></svg>`,
    tumblr:   `<svg viewBox="0 0 512 512" fill="currentColor" width="18" height="18"><path d="M412.904,405.777c0.123-0.088,0.225-0.213,0.324-0.313v0.313v89.785c-17.043,9.107-31.264,15.932-105.418,15.932c-10.729,0-20.66-0.074-31.713,0c-48.542,0.324-119.016-13.697-119.016-92.305v-185.1v-22.767h-58.31v-84.222H109.5c17.278,0,33.491-6.362,47.582-17.44c8.745-6.862,16.623-15.606,23.447-25.774c14.858-22.157,24.502-51.187,26.254-83.386h69.527v126.601h121.422v62.453v21.769H276.311v84.658v107.514c0,10.779,36.314,26.859,62.775,26.859S391.496,419.414,412.904,405.777z"/></svg>`,
    bluesky:  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 576 512" fill="currentColor" width="18" height="18"><path d="M407.8 294.7c-3.3-.4-6.7-.8-10-1.3 3.4 .4 6.7 .9 10 1.3zM288 227.1C261.9 176.4 190.9 81.9 124.9 35.3 61.6-9.4 37.5-1.7 21.6 5.5 3.3 13.8 0 41.9 0 58.4S9.1 194 15 213.9c19.5 65.7 89.1 87.9 153.2 80.7 3.3-.5 6.6-.9 10-1.4-3.3 .5-6.6 1-10 1.4-93.9 14-177.3 48.2-67.9 169.9 120.3 124.6 164.8-26.7 187.7-103.4 22.9 76.7 49.2 222.5 185.6 103.4 102.4-103.4 28.1-156-65.8-169.9-3.3-.4-6.7-.8-10-1.3 3.4 .4 6.7 .9 10 1.3 64.1 7.1 133.6-15.1 153.2-80.7 5.9-19.9 15-138.9 15-155.5s-3.3-44.7-21.6-52.9c-15.8-7.1-40-14.9-103.2 29.8-66.1 46.6-137.1 141.1-163.2 191.8z"/></svg>',
    search:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="18" height="18"><circle cx="11" cy="11" r="8"/><path d="m21 21-4.35-4.35"/></svg>`,
    user:     `<svg width="20" height="20" viewBox="0 0 24 24" fill="none"><path opacity="0.4" d="M12 22.01C17.52 22.01 22 17.53 22 12.01C22 6.49 17.52 2.01 12 2.01C6.48 2.01 2 6.49 2 12.01C2 17.53 6.48 22.01 12 22.01Z" fill="currentColor"/><path d="M12 6.94C9.93 6.94 8.25 8.62 8.25 10.69C8.25 12.72 9.84 14.37 11.95 14.43C12.02 14.43 12.09 14.43 12.13 14.43C14.15 14.36 15.74 12.72 15.75 10.69C15.75 8.62 14.07 6.94 12 6.94Z" fill="currentColor"/><path d="M18.78 19.36C17 21 14.62 22.01 12 22.01C9.38 22.01 7 21 5.22 19.36C5.46 18.45 6.11 17.62 7.06 16.98C9.79 15.16 14.23 15.16 16.94 16.98C17.9 17.62 18.54 18.45 18.78 19.36Z" fill="currentColor"/></svg>`,
    close:    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" width="18" height="18"><path d="M18 6 6 18M6 6l12 12"/></svg>`,
    eye:      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M1 12s4-8 11-8 11 8 11 8-4 8-11 8-11-8-11-8z"/><circle cx="12" cy="12" r="3"/></svg>`,
    eyeOff:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M17.94 17.94A10.07 10.07 0 0 1 12 20c-7 0-11-8-11-8a18.45 18.45 0 0 1 5.06-5.94M9.9 4.24A9.12 9.12 0 0 1 12 4c7 0 11 8 11 8a18.5 18.5 0 0 1-2.16 3.19m-6.72-1.07a3 3 0 1 1-4.24-4.24"/><line x1="1" y1="1" x2="23" y2="23"/></svg>`,
    google:   `<svg width="18" height="18" viewBox="-0.5 0 48 48" xmlns="http://www.w3.org/2000/svg"><path d="M9.827,24C9.827,22.476 10.08,21.014 10.532,19.644L2.624,13.604C1.082,16.734 0.214,20.26 0.214,24C0.214,27.736 1.081,31.261 2.62,34.388L10.525,28.337C10.077,26.973 9.827,25.517 9.827,24" fill="#FBBC05"/><path d="M23.714,10.133C27.025,10.133 30.016,11.307 32.366,13.227L39.202,6.4C35.036,2.773 29.695,0.533 23.714,0.533C14.427,0.533 6.445,5.844 2.624,13.604L10.532,19.644C12.355,14.112 17.549,10.133 23.714,10.133" fill="#EB4335"/><path d="M23.714,37.867C17.549,37.867 12.355,33.888 10.532,28.356L2.624,34.395C6.445,42.156 14.427,47.467 23.714,47.467C29.417,47.467 34.918,45.431 39.025,41.618L31.518,35.814C29.4,37.149 26.732,37.867 23.714,37.867" fill="#34A853"/><path d="M46.145,24C46.145,22.613 45.932,21.12 45.611,19.733L23.714,19.733L23.714,28.8L36.318,28.8C35.688,31.891 33.972,34.268 31.518,35.814L39.025,41.618C43.339,37.614 46.145,31.649 46.145,24" fill="#4285F4"/></svg>`,
    logout:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4"/><polyline points="16 17 21 12 16 7"/><line x1="21" y1="12" x2="9" y2="12"/></svg>`,
    profile:  `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><path d="M20 21v-2a4 4 0 0 0-4-4H8a4 4 0 0 0-4 4v2"/><circle cx="12" cy="7" r="4"/></svg>`,
    film:     `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><rect x="2" y="2" width="20" height="20" rx="2.18"/><line x1="7" y1="2" x2="7" y2="22"/><line x1="17" y1="2" x2="17" y2="22"/><line x1="2" y1="12" x2="22" y2="12"/><line x1="2" y1="7" x2="7" y2="7"/><line x1="2" y1="17" x2="7" y2="17"/><line x1="17" y1="7" x2="22" y2="7"/><line x1="17" y1="17" x2="22" y2="17"/></svg>`,
    list:     `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><line x1="8" y1="6" x2="21" y2="6"/><line x1="8" y1="12" x2="21" y2="12"/><line x1="8" y1="18" x2="21" y2="18"/><line x1="3" y1="6" x2="3.01" y2="6"/><line x1="3" y1="12" x2="3.01" y2="12"/><line x1="3" y1="18" x2="3.01" y2="18"/></svg>`,
    bar:      `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><line x1="18" y1="20" x2="18" y2="10"/><line x1="12" y1="20" x2="12" y2="4"/><line x1="6" y1="20" x2="6" y2="14"/></svg>`,
    settings: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06A1.65 1.65 0 0 0 4.68 15a1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06A1.65 1.65 0 0 0 9 4.68a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06A1.65 1.65 0 0 0 19.4 9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg>`,
    upload:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="16" height="16"><polyline points="16 16 12 12 8 16"/><line x1="12" y1="12" x2="12" y2="21"/><path d="M20.39 18.39A5 5 0 0 0 18 9h-1.26A8 8 0 1 0 3 16.3"/></svg>`,
    arrow:    `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="14" height="14"><path d="m9 18 6-6-6-6"/></svg>`,
    star:     `<svg viewBox="0 0 24 24" fill="currentColor" width="10" height="10"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>`,
    filter:   `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" width="12" height="12" stroke-linecap="round" stroke-linejoin="round"><polygon points="22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3"/></svg>`
  };

  /* ═══════════════════════════════════════════════════════════
     CSS
  ═══════════════════════════════════════════════════════════ */
  const css = `
    *,*::before,*::after{box-sizing:border-box;margin:0;padding:0;}
    a{text-decoration:none;color:inherit;}
    button{cursor:pointer;font-family:inherit;}

    /* ── HEADER ── */
    .site-header{
      /* t192 owner palette: fixed header = page background #0B0E19 at 95% + blur */
      background:rgba(11,14,25,0.95);
      backdrop-filter:blur(12px);
      -webkit-backdrop-filter:blur(12px);
      padding:0 20px;display:flex;align-items:center;gap:10px;
      border-bottom:1px solid var(--border-subtle,rgba(255,255,255,0.08));
      position:sticky;top:0;z-index:200;height:64px;flex-wrap:nowrap;
    }

    /* ── LOGO ── */
    .header-logo{flex-shrink:0;display:flex;align-items:center;}
    .header-logo img{width:clamp(98px,13vw,212px);height:auto;object-fit:contain;max-height:63px;}

    /* ── DESKTOP NAV (hover-only) ──
       t138 hover rework: the old grey background wash was replaced by a
       sliding pill underline — a 2px rounded line that grows from the LEFT
       edge of the item text and stops at 58% of the text width (a little
       past halfway, deliberately NOT the full text length). t138b: line
       color moved from accent-gold to the site's deep-blue step #3182ce
       (blue.500 — sits between --accent-blue #4299e1 and --btn-primary
       #2b6cb0 in the same palette family). Text still brightens #fff on
       hover. */
    .main-nav{display:flex;align-items:center;gap:2px;flex-shrink:0;}
    /* t197 owner request: main nav items bumped 0.78 -> 0.82rem so the top-level
       menu (Home / Genre / Country / Type / Ongoing / Updates / Schedule / News /
       Forum) reads a step larger than the dropdown menu items (still 0.74rem). */
    .nav-link-item{
      padding:7px 10px;font-size:0.82rem;font-weight:500;
      color:var(--text-secondary,#ccc);border-radius:6px;
      transition:color .18s;white-space:nowrap;display:block;position:relative;
    }
    .nav-link-item:hover,.nav-link-item:focus{color:#fff;}
    .nav-dd-wrap{position:relative;}
    /* t138: invisible hover bridge — fills the 4px gap between the nav label
       and its dropdown (dropdown sits at top:calc(100% + 4px)). Without it,
       the mouse crossed a dead zone where :hover flickered off and the
       dropdown closed before the pointer could reach the items. */
    .nav-dd-wrap::before{
      content:'';position:absolute;left:0;right:0;top:100%;height:8px;
    }
    .nav-dd-label{
      padding:7px 10px;font-size:0.82rem;color:var(--text-secondary,#ccc);
      border-radius:6px;transition:color .18s;
      white-space:nowrap;user-select:none;cursor:default;display:flex;align-items:center;gap:3px;
      position:relative;
    }
    .nav-dd-wrap:hover .nav-dd-label,.nav-dd-wrap:focus-within .nav-dd-label{color:#fff;}
    /* t138 sliding pill underline (nav items + dropdown trigger labels) */
    .nav-link-item::after,.nav-dd-label::after{
      content:'';position:absolute;left:10px;bottom:1px;height:2px;
      width:calc((100% - 20px) * .58);
      border-radius:999px;background:var(--accent-blue-deep,#3182ce);
      transform:scaleX(0);transform-origin:left center;
      transition:transform .28s cubic-bezier(.33,0,.2,1);pointer-events:none;
    }
    .nav-link-item:hover::after,.nav-link-item:focus::after,
    .nav-dd-wrap:hover .nav-dd-label::after,
    .nav-dd-wrap:focus-within .nav-dd-label::after{transform:scaleX(1);}
    /* ── NAV ICONS (Font Awesome, t117 / recolored t138) ──
       Only the items the owner asked for carry icons: home, genre, country,
       news, forum (both PC + mobile). t138: icons now inherit the CURRENT
       font color (muted grey at rest, white on hover/open) instead of the
       fixed accent blue. .mob-forum-item is a centered flex with its own
       gap -> no extra margin there. */
    .nav-link-item .fa-solid,.nav-dd-label .fa-solid,
    .mob-nav-item .fa-solid,.mob-sub-trigger .fa-solid,.mob-forum-item .fa-solid{
      color:currentColor;font-size:0.92em;
      width:1.1em;text-align:center;margin-right:7px;
    }
    .mob-forum-item .fa-solid{margin-right:0;}
    /* Desktop dropdown: ONLY shown on hover of parent wrapper */
    .nav-dropdown{
      display:none;position:absolute;top:calc(100% + 4px);left:0;
      background:var(--bg-surface,#1A1D29);
      border:1px solid var(--border-medium,rgba(255,255,255,0.12));
      border-radius:14px;padding:14px;z-index:300;
      box-shadow:0 16px 48px rgba(0,0,0,.6);
      pointer-events:none;
    }
    .nav-dd-wrap:hover .nav-dropdown{display:grid;pointer-events:auto;}
    .nav-dropdown.grid-4{min-width:560px;grid-template-columns:repeat(4,1fr);gap:2px;}
    .nav-dropdown.grid-1{min-width:160px;grid-template-columns:1fr;}
    .nav-dropdown a{
      display:block;padding:6px 10px;font-size:0.74rem;
      color:var(--text-secondary,#aaa);border-radius:7px;
      transition:background .15s,color .15s;
    }
    .nav-dropdown a:hover{background:rgba(255,255,255,0.08);color:#fff;}

    /* t192 owner request: horizontal pill line inside each DESKTOP dropdown
       item card (Genre / Country / Top IMDB nav dropdowns). PC-only by design:
       .nav-dropdown exists solely in the desktop nav - the mobile menu uses
       .mobile-nav-panel / .mob-sub-menu, which stay untouched. Pill uses the
       owner's primary fill #498BBB; on hover it brightens and grows to the
       same 58%-of-text endpoint as the t138 nav pill underline. */
    .nav-dropdown a{position:relative;}
    /* t197 owner request: the horizontal pill line inside each DESKTOP dropdown
       item (Genre / Country / Type / Top IMDB) is now HOVER-ONLY - invisible at
       rest (opacity:0), slides in with the same 58%-of-text grow + brighten on
       hover/focus. Everything else (geometry, fill #498BBB, easing) unchanged
       from t192. PC-only by design: .nav-dropdown exists solely in the desktop
       nav; the mobile menu (.mobile-nav-panel / .mob-sub-menu) is untouched. */
    .nav-dropdown a::after{
      content:'';position:absolute;left:10px;bottom:2px;height:2px;width:26px;
      border-radius:999px;background:var(--pill-primary,#498BBB);opacity:0;
      transform-origin:left center;pointer-events:none;
      transition:opacity .18s,width .28s cubic-bezier(.33,0,.2,1);
    }
    .nav-dropdown a:hover::after,.nav-dropdown a:focus::after{
      opacity:1;width:calc((100% - 20px) * .58);
    }

    /* ── SEARCH (Optimized Responsive) ── */
    .header-search-wrap{
      /* flex-basis was "auto" before, meaning this box sized itself to its
         content (tabs + input's intrinsic width, ~400px) and never actually
         reached the max-width cap — so raising max-width alone had no visual
         effect. Giving it an explicit basis forces the real width up; it can
         still shrink (flex-shrink:1) down to min-width if the header gets tight. */
      flex:0 1 520px;
      max-width:680px;
      min-width:280px;
      position:relative;
      margin-left:8px;
    }
    /* Tablet: slightly smaller */
    @media(max-width:1200px){
      .header-search-wrap{max-width:380px;min-width:200px;}
    }
    /* Small tablet/large phone */
    @media(max-width:900px){
      .header-search-wrap{max-width:320px;min-width:180px;}
    }
    .header-search-bar{
      display:flex;align-items:center;
      background:var(--bg-input,#1F2937);
      border-radius:50px;overflow:hidden;
      transition:box-shadow .2s;
    }
    .header-search-bar:focus-within{box-shadow:0 0 0 2px var(--btn-primary,#3b82f6);}
    .search-toggle-tabs{display:flex;padding:4px;gap:2px;flex-shrink:0;}
    .search-toggle-tab{
      padding:4px 9px;font-size:0.6rem;font-weight:700;border-radius:50px;
      cursor:pointer;color:var(--text-muted,#888);white-space:nowrap;
      letter-spacing:.03em;transition:background .18s,color .18s;user-select:none;
    }
    .search-toggle-tab.active{background:var(--btn-primary,#3b82f6);color:#fff;}
    .search-input-field{
      flex:1;padding:9px 6px 9px 2px;background:transparent;
      border:none;outline:none;color:#fff;font-size:0.78rem;min-width:0;
    }
    .search-input-field::placeholder{color:var(--text-muted,#666);}

    /* ── SUGGESTIONS (Match Search Bar Width) ── */
    .search-suggestions{
      display:none;
      position:absolute;
      top:calc(100% + 6px);
      left:0;
      right:0;
      background:var(--bg-surface,#1A1D29);
      border:1px solid var(--border-medium,rgba(255,255,255,0.1));
      border-radius:12px;
      max-height:380px;
      overflow:hidden;
      z-index:350;
      box-shadow:0 16px 40px rgba(0,0,0,.6);
    }
    .suggestions-scroll{
      max-height:340px;overflow-y:auto;overflow-x:hidden;
      scrollbar-width:none;
    }
    .suggestions-scroll::-webkit-scrollbar{display:none;}
    .suggestion-item{
      display:flex;align-items:center;gap:10px;padding:10px 12px;
      cursor:pointer;transition:all .18s ease;
      border-bottom:1px solid rgba(255,255,255,0.04);
      position:relative;
    }
    .suggestion-item:last-of-type{border-bottom:none;}
    .suggestion-item:hover{
      background:linear-gradient(90deg, rgba(66,153,225,0.15) 0%, rgba(66,153,225,0.05) 100%);
      transform:translateX(3px);
      border-left:2px solid #4299e1;
    }
    .suggestion-item:active{
      transform:translateX(1px) scale(0.995);
      background:rgba(66,153,225,0.2);
    }
    .suggestion-poster{
      width:42px;height:60px;border-radius:6px;
      object-fit:cover;flex-shrink:0;background:var(--bg-surface,#1e2633);
      transition:transform .18s ease, box-shadow .18s ease;
    }
    .suggestion-item:hover .suggestion-poster{
      transform:scale(1.05);
      box-shadow:0 4px 12px rgba(66,153,225,0.3);
    }
    .suggestion-info{flex:1;min-width:0;}
    .sug-title{font-size:10.5px;font-weight:600;color:#fff;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;line-height:1.3;}
    .sug-orig{font-size:9px;color:#63b3ed;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:2px;font-weight:500;}
    /* Metadata color: var(--text-muted) = #94a3b8 — lighter, readable, consistent across both tabs.
       Distinguishable from genre color (--text-secondary) below. */
    .sug-meta{font-size:10px;color:var(--text-muted,#94a3b8);margin-top:3px;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;display:flex;align-items:center;gap:6px;}
    .sug-meta::before{content:'';width:3px;height:3px;background:#63b3ed;border-radius:50%;flex-shrink:0;}
    /* Score + cert chips: match metadata color family for visual cohesion */
    .sug-score{display:inline-flex;align-items:center;gap:2px;color:var(--text-muted,#94a3b8);font-weight:600;font-size:8.5px;padding:1px 6px;background:rgba(148,163,184,0.12);border-radius:10px;}
    .sug-cert{display:inline-flex;align-items:center;font-weight:700;font-size:8.5px;padding:1px 6px;color:var(--text-muted,#94a3b8);background:rgba(148,163,184,0.12);border:1px solid rgba(148,163,184,0.3);border-radius:5px;letter-spacing:.02em;}
    .meta-tag{
      font-size:9px;padding:1px 7px;border-radius:6px;font-weight:700;
      letter-spacing:.03em;flex-shrink:0;font-family:'Courier New',monospace;
    }
    .tag-smal{background:rgba(64,93,110,0.15);color:#405d6e;border:1px solid rgba(64,93,110,0.25);}
    .tag-mal{background:rgba(99,179,237,0.15);color:#63b3ed;border:1px solid rgba(99,179,237,0.25);}
    .tag-al{background:rgba(168,85,247,0.15);color:#c084fc;border:1px solid rgba(168,85,247,0.25);}
    .tag-tmdb{background:rgba(245,158,11,0.15);color:#fbbf24;border:1px solid rgba(245,158,11,0.25);}
    .tag-anikoto{background:rgba(236,72,153,0.15);color:#f472b6;border:1px solid rgba(236,72,153,0.25);}
    .sug-genres{display:flex;flex-wrap:wrap;gap:4px;margin-top:4px;}
    /* Genre color: var(--text-secondary) = #b0c7e3 — lighter than metadata, distinguishable.
       Both colors come from the site's existing palette, so they fit the visual identity. */
    .sug-genre{
      --gr:176,199,227;
      font-size:8.5px;font-weight:600;line-height:1.6;
      padding:1px 8px;border-radius:999px;white-space:nowrap;
      color:rgb(var(--gr));
      border:1px solid transparent;
      background:
        linear-gradient(#151b26,#151b26) padding-box,
        linear-gradient(135deg, rgba(var(--gr),0.9), rgba(var(--gr),0.25)) border-box;
    }
    /* Mobile: only first 2 genre pills. Tablet: first 3. Desktop: all 4 rendered. */
    @media (max-width:480px){ .sug-genre:nth-child(n+3){display:none;} }
    @media (min-width:481px) and (max-width:900px){ .sug-genre:nth-child(n+4){display:none;} }

    /* ── DESKTOP SEARCH SUGGESTIONS: bigger fonts + posters for computer view ── */
    /* Mobile keeps the compact sizes above. Desktop (≥901px, where hamburger is hidden)
       gets a more readable layout: ~40% larger fonts, larger posters, more breathing room. */
    @media (min-width:901px){
      /* t237: grown to fit the new filter toolbar (~39px) + kbd-hints strip (~31px)
         above the 400px scroll area and the view-all button — 440px clipped both. */
      .search-suggestions{max-height:545px;}
      .suggestions-scroll{max-height:400px;}
      .suggestion-item{padding:12px 14px;gap:12px;}
      .suggestion-poster{width:52px;height:74px;border-radius:7px;}
      .sug-title{font-size:14px;line-height:1.35;}
      .sug-orig{font-size:11.5px;margin-top:3px;}
      .sug-meta{font-size:12.5px;margin-top:5px;gap:8px;}
      .sug-meta::before{width:4px;height:4px;}
      .sug-score{font-size:11px;padding:2px 8px;}
      .sug-cert{font-size:11px;padding:2px 8px;}
      .meta-tag{font-size:11px;padding:2px 8px;}
      .sug-genres{gap:5px;margin-top:6px;}
      .sug-genre{font-size:11px;padding:2px 10px;}
      .view-all-btn{font-size:0.85rem;padding:12px 0;}
    }
    .view-all-btn{
      display:flex!important;align-items:center;justify-content:center;gap:6px;
      padding:10px 0;margin:0;border-top:1px solid var(--border-medium,rgba(255,255,255,0.08));
      border-radius:0 0 14px 14px;
      color:#63b3ed;font-size:0.75rem;font-weight:700;
      cursor:pointer;background:linear-gradient(180deg, rgba(66,153,225,0.08) 0%, transparent 100%);
      width:100%;transition:all .2s ease;
      position:relative;overflow:hidden;
    }
    .view-all-btn::before{
      content:'';position:absolute;top:0;left:-100%;width:100%;height:100%;
      background:linear-gradient(90deg,transparent, rgba(66,153,225,0.15), transparent);
      transition:left .4s ease;
    }
    .view-all-btn:hover::before{left:100%;}
    .view-all-btn:hover{
      background:linear-gradient(180deg, rgba(66,153,225,0.18) 0%, rgba(66,153,225,0.08) 100%);
      color:#90cdf4;box-shadow:inset 0 1px 0 rgba(255,255,255,0.05);
    }

    /* ── t237: SEARCH UX — clear (x) button, "/" hotkey badge, filter chip, kbd hints ── */
    .search-clear-btn{
      display:none;align-items:center;justify-content:center;flex-shrink:0;
      width:26px;height:26px;margin:0 8px 0 4px;border:none;border-radius:50%;
      background:rgba(255,255,255,0.07);color:var(--text-muted,#8892a6);
      cursor:pointer;transition:background .18s ease,color .18s ease,transform .18s ease;
    }
    .search-clear-btn svg{width:12px;height:12px;}
    .search-clear-btn.visible{display:flex;}
    .search-clear-btn:hover{background:rgba(239,68,68,0.25);color:#f87171;transform:scale(1.1) rotate(90deg);}
    .search-clear-btn:active{transform:scale(0.9);}
    .search-kbd-badge{
      display:flex;align-items:center;justify-content:center;flex-shrink:0;
      min-width:20px;height:20px;margin:0 10px 0 4px;padding:0 6px;
      border:1px solid rgba(255,255,255,0.18);border-bottom-width:2px;border-radius:5px;
      color:var(--text-muted,#8892a6);font-size:11px;font-weight:700;
      font-family:'Courier New',monospace;pointer-events:none;opacity:.8;
    }
    .mob-search-bar .search-clear-btn{width:28px;height:28px;margin:0 12px 0 4px;}
    .sug-toolbar{
      display:flex;align-items:center;justify-content:flex-end;
      padding:6px 10px;border-bottom:1px solid rgba(255,255,255,0.07);
      background:var(--bg-surface,#1A1D29);
      position:sticky;top:0;z-index:2;
    }
    .sug-filter-btn{
      display:inline-flex;align-items:center;gap:6px;
      padding:4px 12px;border-radius:50px;
      border:1px solid rgba(99,179,237,0.35);
      background:rgba(99,179,237,0.12);color:#63b3ed;
      font-size:0.66rem;font-weight:700;letter-spacing:.04em;
      transition:background .18s,color .18s,box-shadow .18s,transform .18s;
    }
    .sug-filter-btn:hover{background:#3b82f6;border-color:#3b82f6;color:#fff;box-shadow:0 3px 14px rgba(59,130,246,.4);transform:translateY(-1px);}
    .sug-filter-btn:active{transform:translateY(0) scale(.97);}
    .sug-kbd-hints{
      display:flex;align-items:center;gap:12px;flex-wrap:wrap;
      padding:7px 12px;color:var(--text-muted,#8892a6);
      font-size:9.5px;letter-spacing:.02em;
    }
    .sug-kbd-hints kbd{
      display:inline-block;padding:1px 5px;margin-right:2px;
      border:1px solid rgba(255,255,255,0.22);border-bottom-width:2px;border-radius:4px;
      font-family:'Courier New',monospace;font-size:9px;font-weight:700;
      color:#cbd5e1;background:rgba(255,255,255,0.06);
    }
    /* Touch devices (no physical keyboard) hide the hints strip */
    @media (pointer:coarse){ .sug-kbd-hints{display:none;} }
    .suggestion-item.kbd-active{
      background:linear-gradient(90deg, rgba(66,153,225,0.18) 0%, rgba(66,153,225,0.06) 100%);
      transform:translateX(3px);
      border-left:2px solid #4299e1;
    }
    .suggestion-item.kbd-active .suggestion-poster{transform:scale(1.05);box-shadow:0 4px 12px rgba(66,153,225,0.3);}

    /* ── SOCIALS ── */
    .header-socials{display:flex;gap:4px;flex-shrink:0;margin-left:auto;}
    .social-icon-btn{
      width:32px;height:32px;border-radius:50%;display:flex;
      align-items:center;justify-content:center;
      color:var(--text-muted,#aaa);background:transparent;
      border:none;transition:background .18s,color .18s;flex-shrink:0;
    }
    .social-icon-btn:hover{background:rgba(255,255,255,0.1);color:#fff;}

    /* ── LOGIN BTN ── */
    .btn-login{
      padding:7px 20px;background:transparent;color:var(--text-secondary,#b0c7e3);
      border-radius:50px;font-weight:600;font-size:0.75rem;
      border:1.5px solid #4299e1;white-space:nowrap;transition:all .2s ease;flex-shrink:0;
      box-shadow:0 0 8px rgba(66,153,225,0.15);
    }
    .btn-login:hover{
      color:#fff;background:rgba(66,153,225,0.12);
      border-color:#63b3ed;box-shadow:0 0 16px rgba(66,153,225,0.35);
    }

    /* ── AVATAR & DROPDOWN – right edge only ── */
    .user-avatar-wrap{position:relative;flex-shrink:0;}
    .user-avatar{
      width:34px;height:34px;border-radius:50%;object-fit:cover;
      cursor:pointer;border:2px solid var(--btn-primary,#3b82f6);display:none;
    }
    .profile-dropdown{
      display:none;position:absolute;top:calc(100% + 10px);right:0;
      background:var(--bg-surface,#1A1D29);
      border:1px solid var(--border-medium,rgba(255,255,255,0.1));
      border-radius:14px;min-width:210px;padding:8px;
      z-index:350;box-shadow:0 16px 40px rgba(0,0,0,.6);
      /* Smooth fade-out when closing — no more abrupt disappearance. */
      opacity:0;transform:translateY(-4px);
      transition:opacity .15s ease-out,transform .15s ease-out;
    }
    .profile-dropdown.open{display:block;opacity:1;transform:translateY(0);}
    .profile-dd-header{
      display:flex;align-items:center;gap:10px;
      padding:10px 10px 12px;
      border-bottom:1px solid rgba(255,255,255,0.07);margin-bottom:6px;
    }
    .profile-dd-header img{width:38px;height:38px;border-radius:50%;object-fit:cover;}
    .profile-dd-uname{font-size:0.82rem;font-weight:700;color:#fff;}
    .dd-sign-out{
      background:none;border:none;color:var(--text-muted,#888);
      display:flex;align-items:center;gap:4px;font-size:0.7rem;
      cursor:pointer;padding:4px 0;margin-top:3px;transition:color .15s;
    }
    .dd-sign-out:hover{color:#ef4444;}
    /* Sign-out button goes RED the instant the user clicks it, then
       fades back.  This gives immediate visual feedback while the
       async signOut() network call is in flight. */
    .dd-sign-out:active{color:#ef4444;transform:scale(.97);}
    .dd-sign-out.signing-out{color:#ef4444;pointer-events:none;opacity:.7;}
    .profile-dd-item{
      display:flex;align-items:center;gap:8px;padding:8px 10px;
      border-radius:8px;font-size:0.76rem;color:var(--text-secondary,#ccc);
      transition:background .15s,color .15s;
    }
    .profile-dd-item:hover{background:rgba(255,255,255,0.07);color:#fff;}

    /* ═══ t265: MID-DESKTOP HEADER FIT ═══
       Live report: at 1280x800 and 1440x900 the 9-item desktop nav pushed
       the search bar and the Sign In button off the right edge. Fix =
       tighter mid-desktop spacing (logo / nav / search) instead of hiding
       navigation; the socials row only yields below 1441px where the row
       genuinely cannot fit. Wide screens (>1680px) are untouched. */
    @media(min-width:901px) and (max-width:1680px){
      .site-header{gap:6px;padding:0 14px;}
      .site-header .header-logo img{width:clamp(92px,9.5vw,148px);max-height:52px;}
      .site-header .main-nav{gap:0;min-width:0;}
      .site-header .nav-link-item,.site-header .nav-dd-label{padding:7px 7px;font-size:0.76rem;}
      .site-header .nav-link-item .fa-solid,.site-header .nav-dd-label .fa-solid{margin-right:5px;}
      .site-header .header-search-wrap{flex:1 1 230px;min-width:185px;max-width:560px;margin-left:6px;}
    }
    @media(min-width:901px) and (max-width:1440px){
      .site-header .header-socials{display:none;}
    }
    @media(min-width:901px) and (max-width:1280px){
      .site-header .nav-link-item,.site-header .nav-dd-label{padding:7px 5px;}
      .site-header .search-kbd-badge{display:none;}
    }

    /* ── HAMBURGER ── */
    .hamburger-btn{
      display:none;flex-direction:column;justify-content:center;
      align-items:center;gap:5px;width:38px;height:38px;
      border:none;background:none;cursor:pointer;flex-shrink:0;padding:0;
    }
    .hamburger-btn span{
      display:block;width:22px;height:2px;background:#fff;
      border-radius:2px;transition:transform .3s,opacity .3s;
    }
    .hamburger-btn.open span:nth-child(1){transform:translateY(7px) rotate(45deg);}
    .hamburger-btn.open span:nth-child(2){opacity:0;}
    .hamburger-btn.open span:nth-child(3){transform:translateY(-7px) rotate(-45deg);}

    /* ── MOBILE NAV PANEL ── */
    .mobile-nav-overlay{
      display:none;position:fixed;inset:0;
      background:rgba(0,0,0,.6);z-index:400;
    }
    .mobile-nav-overlay.open{display:block;}
    .mobile-nav-panel{
      position:fixed;top:0;left:0;bottom:0;
      width:min(300px,80vw);
      background:var(--bg-card,#151926);
      border-right:1px solid var(--border-subtle,rgba(255,255,255,0.08));
      z-index:401;padding:16px;overflow-y:auto;
      transform:translateX(-100%);transition:transform .3s cubic-bezier(.4,0,.2,1);
      scrollbar-width:none;
    }
    .mobile-nav-panel::-webkit-scrollbar{display:none;}
    .mobile-nav-panel.open{transform:translateX(0);}
    .mob-nav-close-row{display:flex;justify-content:flex-end;margin-bottom:14px;}
    .mob-nav-close-btn{
      width:30px;height:30px;border-radius:50%;border:none;
      background:rgba(255,255,255,0.06);color:#fff;
      display:flex;align-items:center;justify-content:center;
    }
    .mob-forum-item{
  display:flex;
  align-items:center;
  justify-content:center;
  gap:8px;
  padding:12px 14px;
  margin-bottom:12px;
  border-radius:14px;
  border:1px solid rgba(255,255,255,0.18);
  background:rgba(255,255,255,0.08);
  backdrop-filter:blur(12px);
  -webkit-backdrop-filter:blur(12px);
  font-size:0.84rem;
  font-weight:600;
  color:#fff;
  transition:background .18s, border-color .18s;
  text-align:center;
}
.mob-forum-item:hover{
  background:rgba(255,255,255,0.15);
  border-color:rgba(255,255,255,0.3);
}   
    .mob-nav-item{
      display:block;padding:9px 10px;font-size:0.82rem;
      color:var(--text-secondary,#ccc);border-radius:8px;
      transition:background .15s,color .15s;
    }
    .mob-nav-item:hover{background:rgba(255,255,255,0.07);color:#fff;}
    /* Mobile sub-triggers (click to open) */
    /* t117: flex-start (was space-between) — the FA icon added inside Genre/
       Country triggers made the text float to center. Icon+label now group
       left like no-icon triggers; the arrow still pins right via auto margin. */
    .mob-sub-trigger{
      display:flex;align-items:center;justify-content:flex-start;
      padding:9px 10px;font-size:0.82rem;color:var(--text-secondary,#ccc);
      border-radius:8px;cursor:pointer;
      transition:background .15s,color .15s;user-select:none;
    }
    .mob-sub-trigger:hover{background:rgba(255,255,255,0.07);color:#fff;}
    .mob-sub-arr{transition:transform .25s;font-size:.7rem;flex-shrink:0;margin-left:auto;padding-left:8px;}
    .mob-sub-trigger.open .mob-sub-arr{transform:rotate(90deg);}
    .mob-sub-menu{
      display:none;padding:4px 0 4px 10px;
      grid-template-columns:1fr 1fr;gap:1px;
    }
    .mob-sub-menu.show{display:grid;}
    .mob-sub-menu.single{grid-template-columns:1fr;}
    .mob-sub-menu a{
      display:block;padding:6px 8px;font-size:0.74rem;
      color:var(--text-muted,#888);border-radius:6px;
      transition:background .15s,color .15s;
    }
    .mob-sub-menu a:hover{background:rgba(255,255,255,0.07);color:#fff;}

    /* ── MOBILE RIGHT CONTROLS ── */
    .mobile-right{display:none;align-items:center;gap:4px;margin-left:auto;}
    .mob-icon-btn{
      width:36px;height:36px;border-radius:50%;border:none;
      background:none;color:var(--text-secondary,#ccc);
      display:flex;align-items:center;justify-content:center;
      position:relative;cursor:pointer;flex-shrink:0;
    }
    .mob-icon-btn:hover{background:rgba(255,255,255,0.08);color:#fff;}

    /* ── MOBILE SEARCH PANEL (Responsive) ── */
    .mob-search-panel{
      display:none;position:fixed;
      top:64px;left:0;right:0;
      background:var(--bg-body,#13191f); /* t192: mobile search stays page background #0B0E19 */
      border-bottom:1px solid var(--border-medium,rgba(255,255,255,0.1));
      padding:14px 5%;z-index:300;
      box-shadow:0 10px 30px rgba(0,0,0,.5);
    }
    .mob-search-panel.open{display:block;}
    .mob-search-bar{
      display:flex;align-items:center;
      background:var(--bg-input,#1F2937);
      border-radius:50px;overflow:hidden;margin-bottom:10px;
    }
    .mob-search-bar .search-toggle-tabs{padding:3px;}
    .mob-search-input{
      flex:1;padding:10px 14px 10px 2px;background:transparent;
      border:none;outline:none;color:#fff;font-size:0.85rem;
    }
    .mob-suggestions{
      max-height:60vh;overflow-y:auto;overflow-x:hidden;
      scrollbar-width:none;
    }
    @media(min-height:700px){.mob-suggestions{max-height:65vh;}}
    @media(min-height:900px){.mob-suggestions{max-height:70vh;}}
    .mob-suggestions::-webkit-scrollbar{display:none;}

    /* ── AUTH MODAL ── */
    .auth-overlay{
      display:none;position:fixed;inset:0;
      background:rgba(0,0,0,.78);z-index:600;
      align-items:center;justify-content:center;padding:16px;
      /* Prevent scroll-chaining: when the user scrolls inside the
         modal and hits the edge, the scroll event should NOT bubble
         up to the body / page behind the modal. */
      overscroll-behavior:contain;
    }
    .auth-overlay.open{display:flex;}
    /* When any auth modal is open, lock the body so the page behind
       cannot scroll.  JS toggles this class on <body> in openModal /
       closeModal.  This is what makes "the scrolling should not
       affect the background/page content" actually true. */
    body.rowana-modal-open{
      overflow:hidden;
      /* On iOS Safari, overflow:hidden alone does NOT prevent
         background scroll — position:fixed + a remembered scroll
         offset does.  JS handles the offset save/restore. */
      position:fixed;
      left:0;right:0;top:0;bottom:0;
    }
    .auth-modal{
      background:var(--bg-surface,#1A1D29);
      border:1px solid var(--border-medium,rgba(255,255,255,0.1));
      border-radius:18px;
      width:100%;max-width:840px;
      max-height:94vh;overflow:hidden;
      display:flex;position:relative;
      box-shadow:0 40px 100px rgba(0,0,0,.85);
    }
    /* LEFT IMAGE – DESKTOP ONLY (mobile uses carousel instead) */
    .auth-img-col{
      flex:0 0 400px;
      position:relative;overflow:hidden;
    }
    .auth-img-col img{
      width:100%;height:100%;object-fit:cover;display:block;
    }
    /* Form column — sticky image stays put, only this column scrolls */
    .auth-form-col{
      flex:1;overflow-y:auto;padding:32px 28px;
      display:flex;flex-direction:column;justify-content:flex-start;min-width:0;
      position:relative;
      /* CRITICAL: without min-height:0 a flex child with overflow:auto
         expands to its content's natural height instead of staying
         inside the parent's max-height, which makes the bottom of the
         form (hCaptcha, terms, submit button, switch link) get clipped
         by the modal's overflow:hidden — and unscrollable.  */
      min-height:0;
      scrollbar-width:none;             /* Firefox: hide scrollbar */
      -ms-overflow-style:none;
      /* Smooth scrolling: programmatic scrollIntoView animates nicely. */
      scroll-behavior:smooth;
      /* iOS < 13 Safari needs this for momentum touch scrolling.  No-op
         on modern browsers but harmless. */
      -webkit-overflow-scrolling:touch;
      /* When the form column is scrolled to its top/bottom limit, do
         NOT chain the scroll to the body / page behind the modal. */
      overscroll-behavior:contain;
      /* Decouple the form column's scroll from the page — wheel events
         inside this element should not bubble to the document. */
      touch-action:pan-y;
    }
    .auth-form-col::-webkit-scrollbar{display:none;}  /* WebKit: hide scrollbar */
    /* Vertically center the slides ONLY when content fits.
       When it overflows, flex-start keeps the top visible & scrollable. */
    .form-slides-wrapper{margin-top:auto;margin-bottom:auto;}
    .auth-close-btn{
      position:absolute;top:12px;right:12px;
      width:30px;height:30px;border-radius:50%;
      border:none;background:rgba(255,255,255,0.08);
      color:#fff;display:flex;align-items:center;
      justify-content:center;z-index:50;transition:background .18s;
    }
    .auth-close-btn:hover{background:rgba(255,255,255,0.15);}

    /* Slides — each slide CLIPS its own content so the inactive slide's
       hCaptcha widget cannot bleed into the visible slide. */
    .form-slides-wrapper{overflow:hidden;position:relative;width:100%;}
    .form-slides{display:flex;transition:transform .42s cubic-bezier(.4,0,.2,1);width:300%;}
    .form-slide{flex:0 0 33.333%;min-width:0;overflow:hidden;}
    .form-slide:not(.active){pointer-events:none;}

    /* hCaptcha responsive scaling — smaller on mobile, normal on desktop */
    .cf-wrap{display:flex;justify-content:center;min-height:0;align-items:center;}
    .cf-wrap iframe{max-width:100%;transform-origin:center center;border:0;}
    /* t290b: the captcha box must never be cut off on small displays —
       scale the widget down on narrow phones so it fits fully inside the
       modal with no horizontal clipping (owner report) */
    @media(max-width:430px){
      .cf-wrap iframe{transform:scale(.85);}
      .cf-wrap{min-height:66px;}
    }
    @media(max-width:360px){
      .cf-wrap iframe{transform:scale(.75);}
      .cf-wrap{min-height:58px;}
    }

    /* Password + Confirm password side-by-side (saves vertical space) */
    .pwd-pair{display:grid;grid-template-columns:1fr 1fr;gap:10px;align-items:start;}
    .pwd-pair .field-group{margin-bottom:0;}
    .pwd-pair .field-group label{font-size:0.62rem;}
    .pwd-pair .pwd-bar{margin-top:4px;}
    .pwd-pair .pwd-label{font-size:0.6rem;}
    .pwd-pair .field-err{font-size:0.6rem;}
    @media(max-width:480px){
      .pwd-pair{gap:8px;}
      .pwd-pair .field-input{padding:9px 10px;font-size:0.76rem;}
      .pwd-pair .field-input{padding-right:30px !important;}
      .pwd-pair .eye-btn{right:6px;}
    }

    /* "← Back to Sign In" link — top of sign-up form, always visible */
    .auth-back-link{
      display:inline-flex;align-items:center;gap:4px;
      font-size:0.7rem;color:var(--text-muted,#888);
      background:none;border:none;cursor:pointer;padding:4px 0;
      margin-bottom:10px;font-family:inherit;transition:color .18s;
    }
    .auth-back-link:hover{color:var(--btn-primary,#3b82f6);}

    /* "Forgot password?" inline link — sits below the password field, right-aligned */
    .forgot-inline{
      display:block;width:100%;text-align:right;
      font-size:0.72rem;color:#63b3ed;font-weight:600;
      background:none;border:none;cursor:pointer;padding:4px 0;
      font-family:inherit;margin-top:8px;margin-bottom:12px;line-height:1.3;
      transition:all .18s ease;letter-spacing:.02em;
    }
    .forgot-inline:hover{
      opacity:.85;color:#90cdf4;text-decoration:underline;
      text-underline-offset:2px;
    }

    /* ─── MOBILE CAROUSEL (hidden on desktop) ─── */
    .auth-mobile-carousel{
      display:none;position:relative;width:100%;
      aspect-ratio:16/9;overflow:hidden;background:#000;flex-shrink:0;
      transition:aspect-ratio .3s ease;
    }
    /* Sign-in has less content → taller carousel looks balanced */
    /* Sign-in & forgot: taller image — less form content below */
    .auth-mobile-carousel.carousel-signin{ aspect-ratio:16/6.5; }
    /* Sign-up: short — avatar + 4 fields need the space */
    .auth-mobile-carousel.carousel-signup{ aspect-ratio:16/4; }
    /* Forgot: tallest — only 1 field */
    .auth-mobile-carousel.carousel-forgot{ aspect-ratio:16/7; }
    .auth-mobile-carousel .mc-slide{
      position:absolute;inset:0;background-size:cover;background-position:center;
      opacity:0;transform:scale(1.06);
      transition:opacity 1.6s cubic-bezier(.4,0,.2,1),transform 6s ease-out;
      will-change:opacity,transform;
    }
    .auth-mobile-carousel .mc-slide.active{opacity:1;transform:scale(1);}
    /* Gradient merges image bottom into the form below — no visual seam */
    .auth-mobile-carousel::after{
      content:'';position:absolute;left:0;right:0;bottom:0;height:55%;
      background:linear-gradient(to bottom,transparent 0%,var(--bg-body,#13191f) 95%);
      pointer-events:none;z-index:2;
    }

    /* === MOBILE: single column with carousel on top === */
    @media(max-width:680px){
      /* Center the modal vertically with breathing room on all sides
         so it no longer "covers the full display". */
      .auth-overlay{padding:12px;align-items:center;justify-content:center;}
      .auth-modal{
        flex-direction:column;
        max-width:94vw;             /* was 100% — leaves 3vw margin each side */
        max-height:90vh;            /* was 96vh — leaves breathing room top/bottom */
        width:100%;border-radius:16px;
      }
      .auth-img-col{display:none;}
      .auth-mobile-carousel{
        display:block;flex-shrink:0;
        /* Carousel slightly taller than 16/5 (was too thin) but still
           well below the original 16/9.  16/6 ≈ 38vw tall — enough to
           show the anime character's face clearly without consuming
           the vertical space the form fields need. */
        border-top-left-radius:16px;border-top-right-radius:16px;
      }
      .auth-mobile-carousel.carousel-signin{ aspect-ratio:16/7.5; }
      .auth-mobile-carousel.carousel-signup{ aspect-ratio:16/3.5; }
      .auth-mobile-carousel.carousel-forgot{ aspect-ratio:16/6; }
      .auth-form-col{
        padding:10px 16px 12px;flex:1;
        border-radius:0 0 16px 16px;
        /* Mobile scroll fix: allow shrinking below content height so
           overflow-y:auto actually engages. */
        min-height:0;
        overflow-y:auto;
        justify-content:flex-start;
        /* Smooth + contained scroll on mobile too (mirrors desktop rules). */
        scroll-behavior:smooth;
        -webkit-overflow-scrolling:touch;
        overscroll-behavior:contain;
        touch-action:pan-y;
      }
      /* On mobile, keep the slides at the top so users see the first
         field immediately rather than the middle of the form. */
      .form-slides-wrapper{margin-top:0;margin-bottom:0;}
      .auth-close-btn{top:6px;right:6px;width:26px;height:26px;background:rgba(0,0,0,.55);}

      /* ── COMPACT ELEMENT SPACING (mobile) ──
         Goal: every element of the SIGN IN slide fits on one screen
         (heading + 2 fields + forgot link + hCaptcha + Sign In button +
         divider + Google button + "No account? Sign up" link).
         For SIGN UP (which has 4 fields + avatar + captcha + terms),
         the form is still scrollable as a fallback on very small phones. */
      .auth-heading{font-size:1.05rem;margin-bottom:2px;}
      .auth-subheading{font-size:0.7rem;margin-bottom:10px;}
      .field-group{margin-bottom:8px;}
      .field-group label{font-size:0.62rem;margin-bottom:3px;}
      .field-input{padding:8px 12px;font-size:0.78rem;border-radius:8px;}
      .eye-btn{right:8px;}
      .field-err{font-size:0.62rem;margin-top:2px;}
      .form-err{font-size:0.66rem;margin-bottom:4px;min-height:14px;}
      .forgot-btn{font-size:0.66rem;margin-top:2px;margin-bottom:8px;}
      .forgot-inline{font-size:0.66rem;margin-top:4px;margin-bottom:6px;}
      .terms-row{font-size:0.65rem;margin-bottom:8px;gap:6px;}
      .terms-row input[type=checkbox]{width:13px;height:13px;margin-top:1px;}

      /* Buttons — slightly shorter to save vertical pixels. */
      .btn-primary-full{padding:9px;font-size:0.78rem;border-radius:40px;}
      .btn-google{padding:8px;font-size:0.73rem;margin-bottom:8px;border-radius:40px;gap:7px;}
      .divider{margin:8px 0;font-size:0.66rem;gap:8px;}
      .auth-switch{margin-top:10px;font-size:0.68rem;}
      .auth-switch-btn{font-size:0.68rem;}

      /* Avatar picker — pre-set with Frieren, click to change.
         Made slightly bigger (60→72) so the Frieren avatar is clearly
         visible as the default profile picture. */
      .avatar-pick-wrap{margin-bottom:2px;}
      .avatar-frame{width:56px;height:56px;}
      .avatar-frame::after{width:20px;height:20px;font-size:11px;}
      .avatar-pick-lbl{font-size:0.62rem;margin-top:5px;}

      /* Compact hCaptcha on mobile — minimum viable size. */
      .cf-wrap{min-height:0;margin:2px 0 3px;}
      .cf-wrap iframe{transform:scale(.72);}
      /* t290: hCaptcha CHALLENGE popup — never cut off on any device.
         The challenge iframe is body-appended; clamp it to the viewport
         on small screens so no side can fall outside the display. */
      @media (max-width: 520px) {
        iframe[src*="frame=challenge"] {
          max-width: calc(100vw - 16px) !important;
          max-height: calc(100vh - 16px) !important;
        }
        .cf-wrap iframe { transform: scale(.8); }
      }

      /* Password strength bar — tighter. */
      .pwd-bar{height:2px;margin-top:3px;}
      .pwd-label{font-size:0.58rem;margin-top:1px;}
    }

    /* ── EVEN SMALLER PHONES (≤ 480px) — super-compact ── */
    @media(max-width:480px){
      .auth-overlay{padding:8px;}
      .auth-modal{max-width:96vw;max-height:92vh;}
      .auth-mobile-carousel.carousel-signin{ aspect-ratio:16/4.8; }
      .auth-mobile-carousel.carousel-signup{ aspect-ratio:16/3; }
      .auth-mobile-carousel.carousel-forgot{ aspect-ratio:16/5.2; }
      .auth-form-col{padding:8px 12px 10px;}
      .auth-heading{font-size:0.98rem;}
      .auth-subheading{font-size:0.66rem;margin-bottom:8px;}
      .field-group{margin-bottom:6px;}
      .field-input{padding:7px 10px;font-size:0.74rem;}
      .forgot-btn{font-size:0.62rem;margin-bottom:6px;}
      .forgot-inline{font-size:0.62rem;margin-top:3px;margin-bottom:5px;}
      .btn-primary-full{padding:8px;font-size:0.74rem;}
      .btn-google{padding:7px;font-size:0.7rem;margin-bottom:6px;}
      .divider{margin:6px 0;font-size:0.62rem;}
      .auth-switch{margin-top:8px;font-size:0.64rem;}
      .avatar-frame{width:50px;height:50px;}
      .avatar-pick-wrap{margin-bottom:2px;}
      .cf-wrap{min-height:0;margin:1px 0 3px;}
      .cf-wrap iframe{transform:scale(.66);}
      .terms-row{font-size:0.62rem;margin-bottom:6px;}
      /* Username + Email row — tighten gap on small phones. */
      .field-row-2{gap:8px;margin-bottom:8px;}
    }

    /* ── TINY PHONES (≤ 380px) — minimal ── */
    @media(max-width:380px){
      .auth-modal{max-width:98vw;max-height:94vh;}
      .auth-mobile-carousel.carousel-signin{ aspect-ratio:16/4.2; }
      .auth-mobile-carousel.carousel-signup{ aspect-ratio:16/2.5; }
      .auth-mobile-carousel.carousel-forgot{ aspect-ratio:16/4.5; }
      .auth-form-col{padding:6px 10px 8px;}
      .auth-heading{font-size:0.92rem;}
      .auth-subheading{font-size:0.62rem;margin-bottom:6px;}
      .field-group{margin-bottom:5px;}
      .field-input{padding:6px 9px;font-size:0.7rem;}
      .btn-primary-full{padding:7px;font-size:0.7rem;}
      .btn-google{padding:6px;font-size:0.66rem;margin-bottom:5px;}
      .cf-wrap{min-height:0;}
      .cf-wrap iframe{transform:scale(.6);}
      .auth-switch{margin-top:6px;}
      .avatar-frame{width:46px;height:46px;}
      .avatar-frame::after{width:18px;height:18px;font-size:10px;}
    }

    /* Fields */
    .auth-heading{font-size:1.25rem;font-weight:800;color:#fff;margin-bottom:4px;}
    .auth-subheading{font-size:0.76rem;color:var(--text-muted,#888);margin-bottom:10px;}
    .auth-subheading span{color:var(--btn-primary,#3b82f6);font-weight:600;}
    .field-group{margin-bottom:12px;}
    .field-group label{
      display:block;font-size:0.68rem;font-weight:700;
      color:var(--text-muted,#888);margin-bottom:4px;
      letter-spacing:.05em;text-transform:uppercase;
    }
    .field-wrap{position:relative;}
    .field-input{
      width:100%;padding:10px 14px;
      background:var(--bg-surface,rgba(255,255,255,0.05));
      border:1px solid var(--border-medium,rgba(255,255,255,0.1));
      border-radius:10px;color:#fff;font-size:0.82rem;
      outline:none;transition:border-color .2s,box-shadow .2s;
      font-family:inherit;
    }
    .field-input:focus{
      border-color:var(--btn-primary,#3b82f6);
      box-shadow:0 0 0 3px rgba(59,130,246,.15);
    }
    .eye-btn{
      position:absolute;right:10px;top:50%;transform:translateY(-50%);
      background:none;border:none;color:var(--text-muted,#888);
      display:flex;align-items:center;cursor:pointer;padding:2px;
    }
    .field-err{font-size:0.67rem;color:#ef4444;margin-top:3px;}
    .form-err{
      font-size:0.72rem;color:#ef4444;text-align:center;
      margin-bottom:8px;min-height:18px;
    }

    /* Avatar frame */
    .avatar-pick-wrap{display:flex;flex-direction:column;align-items:center;margin-bottom:6px;}
    /* Two-column field row (username + email side-by-side on Sign Up) */
    .field-row-2{
      display:grid;grid-template-columns:1fr 1fr;gap:10px;
      margin-bottom:12px;
    }
    .field-row-2 .field-group{margin-bottom:0;}  /* the row handles spacing */
    .avatar-frame{
      width:84px;height:84px;border-radius:50%;
      border:2px solid var(--btn-primary,#3b82f6);
      display:flex;align-items:center;justify-content:center;
      cursor:pointer;overflow:hidden;position:relative;
      background:var(--bg-surface,rgba(255,255,255,0.05));
      transition:border-color .2s,transform .15s,box-shadow .2s;flex-shrink:0;
      box-shadow:0 4px 14px rgba(59,130,246,.25);
    }
    .avatar-frame:hover{transform:scale(1.04);box-shadow:0 6px 20px rgba(59,130,246,.4);}
    .avatar-frame:active{transform:scale(.98);}
    .avatar-frame img{width:100%;height:100%;object-fit:cover;border-radius:50%;}
    /* Tiny "edit" badge in the corner so the user knows the pre-set
       Frieren avatar is clickable to change. */
    .avatar-frame::after{
      content:'✎';position:absolute;right:-2px;bottom:-2px;
      width:24px;height:24px;border-radius:50%;
      background:var(--btn-primary,#3b82f6);color:#fff;
      font-size:12px;display:flex;align-items:center;justify-content:center;
      border:2px solid var(--bg-body,#13191f);pointer-events:none;
    }
    .avatar-pick-lbl{font-size:0.62rem;color:var(--text-muted,#888);margin-top:3px;text-align:center;}

    /* Avatar popup */
    .avatar-popup-overlay{
      display:none;position:fixed;inset:0;
      background:rgba(0,0,0,.72);z-index:700;
      align-items:center;justify-content:center;padding:16px;
    }
    .avatar-popup-overlay.open{display:flex;}
    .avatar-popup{
      background:var(--bg-surface,#1A1D29);
      border:1px solid var(--border-medium,rgba(255,255,255,0.12));
      border-radius:16px;padding:16px;
      width:min(320px,90vw);max-height:400px;
      overflow-y:auto;position:relative;scrollbar-width:none;
    }
    .avatar-popup::-webkit-scrollbar{display:none;}
    .avatar-popup-hdr{
      display:flex;align-items:center;justify-content:space-between;margin-bottom:12px;
    }
    .avatar-popup-title{font-size:0.82rem;font-weight:700;color:#fff;}
    .avatar-upload-btn{
      display:flex;align-items:center;gap:4px;
      padding:5px 10px;border-radius:8px;font-size:0.7rem;font-weight:600;
      border:1px solid var(--btn-primary,#3b82f6);
      color:var(--btn-primary,#3b82f6);background:transparent;
      cursor:pointer;transition:background .18s,color .18s;
    }
    .avatar-upload-btn:hover{background:var(--btn-primary,#3b82f6);color:#fff;}
    .avatar-action-btn{transition:all .18s;}
    .avatar-action-btn:hover{filter:brightness(1.15);transform:scale(1.02);}
    /* t271: the grid is the scroll surface — two 64px rows visible by default.
       The thin scrollbar lamp is a custom element (.avatar-lamp) because native
       scrollbars are overlay-only on some platforms and never paint. */
    .avatar-scroll-wrap{position:relative;}
    .avatar-lamp{
      position:absolute;top:0;right:0;bottom:0;width:6px;
      background:rgba(255,255,255,.07);border-radius:3px;
      opacity:0;pointer-events:none;transition:opacity .18s;
    }
    .avatar-scroll-wrap.has-scroll .avatar-lamp{opacity:1;}
    .avatar-lamp-thumb{
      position:absolute;left:1px;width:4px;min-height:24px;
      background:rgba(255,255,255,.38);border-radius:2px;
    }
    .avatar-grid{
      display:grid;grid-template-columns:repeat(4,1fr);gap:8px;
      max-height:136px; /* 2 rows = 64px + 8px gap + 64px */
      overflow-y:auto;
      scrollbar-width:none; /* lamp replaces the native bar everywhere */
      padding-right:8px; /* room for the lamp column */
      overscroll-behavior:contain;
      scroll-behavior:smooth;
    }
    .avatar-grid::-webkit-scrollbar{display:none;}
    .avatar-grid:focus-visible{outline:1px solid rgba(99,179,237,.6);outline-offset:2px;}
    .avatar-opt{
      width:64px;height:64px;border-radius:50%;overflow:hidden;
      cursor:pointer;border:2px solid transparent;
      transition:border-color .18s,transform .18s;
    }
    .avatar-opt:hover{border-color:#63b3ed;transform:scale(1.08);}
    .avatar-opt.selected{border-color:#4299e1;}
    .avatar-opt img{width:100%;height:100%;object-fit:cover;}

    /* Cloudflare Turnstile wrapper */
    .cf-wrap{margin-bottom:4px;display:flex;justify-content:center;}

    /* Forgot password link */
    .forgot-btn{
      display:block;text-align:right;font-size:0.7rem;
      color:var(--btn-primary,#3b82f6);cursor:pointer;
      margin-top:3px;margin-bottom:12px;
      background:none;border:none;font-family:inherit;
      transition:opacity .18s;
    }
    .forgot-btn:hover{opacity:.75;}

    /* Terms row */
    .terms-row{
      display:flex;align-items:flex-start;gap:8px;
      margin-bottom:14px;font-size:0.71rem;color:var(--text-muted,#888);
    }
    .terms-row input[type=checkbox]{
      width:15px;height:15px;flex-shrink:0;margin-top:2px;
      accent-color:var(--btn-primary,#3b82f6);cursor:pointer;
    }
    .terms-row a{color:var(--btn-primary,#3b82f6);text-decoration:underline;}

    /* Buttons */
    .btn-primary-full{
      width:100%;padding:11px;border-radius:50px;
      background:var(--btn-primary,#3b82f6);color:#fff;
      font-weight:700;font-size:0.82rem;border:none;
      transition:opacity .2s,transform .1s;letter-spacing:.03em;
    }
    .btn-primary-full:hover{opacity:.88;}
    .btn-primary-full:active{transform:scale(.98);}
    .btn-primary-full:disabled{opacity:.5;cursor:not-allowed;}
    .btn-google{
      width:100%;padding:10px;border-radius:50px;
      background:var(--bg-surface,rgba(255,255,255,0.06));
      border:1px solid var(--border-medium,rgba(255,255,255,0.1));
      color:#fff;font-weight:600;font-size:0.78rem;
      display:flex;align-items:center;justify-content:center;gap:9px;
      margin-bottom:12px;transition:background .18s;
    }
    .btn-google:hover{background:rgba(255,255,255,0.1);}
    .divider{
      display:flex;align-items:center;gap:10px;
      margin:12px 0;color:var(--text-muted,#666);font-size:0.72rem;
    }
    .divider::before,.divider::after{
      content:'';flex:1;height:1px;background:rgba(255,255,255,0.09);
    }
    .auth-switch{text-align:center;font-size:0.73rem;color:var(--text-muted,#888);margin-top:16px;}
    .auth-switch-btn{
      background:none;border:none;color:var(--btn-primary,#3b82f6);
      font-weight:600;cursor:pointer;font-size:0.73rem;font-family:inherit;padding:0;
    }
    .auth-switch-btn:hover{text-decoration:underline;}

    /* Password strength */
    .pwd-bar{height:3px;border-radius:3px;margin-top:4px;background:rgba(255,255,255,0.08);overflow:hidden;}
    .pwd-fill{height:100%;border-radius:3px;transition:width .3s,background .3s;width:0;}
    .pwd-label{font-size:0.63rem;margin-top:2px;}

    /* Reset success */
    .reset-success{
      text-align:center;padding:16px 8px;
      color:var(--text-secondary,#ccc);font-size:0.8rem;line-height:1.6;
    }
    .reset-success .big{font-size:1.6rem;display:block;margin-bottom:8px;}

    /* ── RESPONSIVE BREAKPOINTS ── */
    @media(max-width:900px){
  .main-nav,.header-search-wrap,.header-socials,.btn-login,#desktopAvatarWrap{display:none!important;}
  .hamburger-btn{display:flex!important;}
  .mobile-right{display:flex!important;}
}
    
    @media(min-width:901px){
      .hamburger-btn,.mobile-right{display:none!important;}
    }
  `;
  const styleEl = document.createElement('style');
  styleEl.textContent = css;
  document.head.appendChild(styleEl);

  /* ── FONT AWESOME GUARD (t117: nav icons) ──
     The shared nav uses FA icons (home/genre/country/news/forum). Pages
     include the FA stylesheet in their own <head>; this guard guarantees it
     on EVERY page that renders the nav, without ever double-loading it.
     Runs after DOM parse: on index.html shared.js executes BEFORE that
     page's own FA <link> (line 13 vs line 20), so a synchronous check here
     would miss it and inject a duplicate stylesheet. */
  (function ensureFontAwesome() {
    var addFa = function () {
      if (document.querySelector('link[href*="font-awesome"]')) return;
      var fa = document.createElement('link');
      fa.rel = 'stylesheet';
      fa.href = 'https://cdnjs.cloudflare.com/ajax/libs/font-awesome/6.4.0/css/all.min.css';
      document.head.appendChild(fa);
    };
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', addFa);
    else addFa();
  })();

  /* ── DYNAMIC FAVICON ──
     Automatically sets/updates favicon on EVERY page that loads shared.js.
     No manual setup needed - just include shared.js and favicon appears!
  */
  (function setDynamicFavicon() {
    const faviconUrl = 'https://i.postimg.cc/BvwTjXgv/image-359e594e.png';
    let link = document.querySelector('link[rel="icon"]') || document.querySelector('link[rel="shortcut icon"]');
    if (link) {
      // Update existing favicon
      link.href = faviconUrl;
      link.type = 'image/png';
    } else {
      // Create new favicon element if none exists
      link = document.createElement('link');
      link.rel = 'icon';
      link.type = 'image/png';
      link.href = faviconUrl;
      document.head.appendChild(link);
    }
  })();

  /* ═══════════════════════════════════════════════════════════
     HELPERS
  ═══════════════════════════════════════════════════════════ */
  const esc = s => String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;');

  /* ═══════════════════════════════════════════════════════════
     BUILD NAV LINKS
  ═══════════════════════════════════════════════════════════ */
  const GENRES = [
    ['Action','action'],['Adventure','adventure'],['Animation','animation'],['Apocalyptic','apocalyptic'],
    ['Avant Garde','avant-garde'],['Biography','biography'],['Boys Love','boys-love'],['Comedy','comedy'],
    ['Cult','cult'],['Demons','demons'],['Documentary','documentary'],['Drama','drama'],
    ['Ecchi','ecchi'],['Family','family'],['Fantasy','fantasy'],['Film-Noir','film-noir'],
    ['Girls Love','girls-love'],['Gourmet','gourmet'],['Harem','harem'],['Horror','horror'],
    ['Isekai','isekai'],['Iyashikei','iyashikei'],['Josei','josei'],['Kids','kids'],
    ['Kodomomuke','kodomomuke'],['Magic','magic'],['Mahou Shoujo','mahou-shoujo'],['Martial Arts','martial-arts'],
    ['Mecha','mecha'],['Military','military'],['Music','music'],['Music &amp; Musical','music-musical'],
    ['Mystery','mystery'],['Parody','parody'],['Psychological','psychological'],['Reverse Harem','reverse-harem'],
    ['Rom-Com','rom-com'],['Romance','romance'],['School','school'],['Sci-Fi','sci-fi'],
    ['Seinen','seinen'],['Shoujo','shoujo'],['Shounen','shounen'],['Slice of Life','slice-of-life'],
    ['Space','space'],['Sports','sports'],['Super Power','super-power'],['Supernatural','supernatural'],
    ['Suspense','suspense'],['Thriller','thriller'],['Vampire','vampire'],
    ['Anthropomorphic','anthropomorphic'],['Historical','historical'],['Medical','medical'],
    ['Mythology','mythology'],['Otaku Culture','otaku-culture'],['Performing Arts','performing-arts'],
    ['Pets','pets'],['Police','police'],['Racing','racing'],['Samurai','samurai'],
    ['Strategy Game','strategy-game'],['Survival','survival'],['Team Sports','team-sports'],
    ['Time Travel','time-travel'],['Video Game','video-game'],['Workplace','workplace'],
    ['Action & Adventure','action-adventure'],['Reality TV','reality-tv'],
    ['Sci-Fi & Fantasy','sci-fi-fantasy'],['Talk Show','talk-show'],['TV Movie','tv-movie'],
    ['War','war'],['Western','western']
  ];
  const COUNTRIES = [
    ['Argentina','argentina'],['Australia','australia'],['Austria','austria'],['Belgium','belgium'],
    ['Brazil','brazil'],['Canada','canada'],['China','china'],['Colombia','colombia'],
    ['Czech Republic','czech-republic'],['Denmark','denmark'],['Finland','finland'],['France','france'],
    ['Germany','germany'],['Hong Kong','hong-kong'],['Hungary','hungary'],['India','india'],
    ['Ireland','ireland'],['Israel','israel'],['Italy','italy'],['Japan','japan'],
    ['Luxembourg','luxembourg'],['Mexico','mexico'],['Netherlands','netherlands'],['New Zealand','new-zealand'],
    ['Nigeria','nigeria'],['Norway','norway'],['Philippines','philippines'],['Poland','poland'],
    ['Romania','romania'],['Russia','russia'],['South Africa','south-africa'],['South Korea','south-korea'],
    ['Spain','spain'],['Sweden','sweden'],['Switzerland','switzerland'],['Taiwan','taiwan'],
    ['Thailand','thailand'],['Turkey','turkey'],['United Kingdom','united-kingdom'],['United States','united-states']
  ];
  // Anime-genre dropdown uses the type-prefixed route /anime/genre/ (identifier
  // scheme unified with popup + info-page genre links: /anime|tv|movie/genre/)
  const genreLinks    = GENRES.map(([n,s])=>`<a href="/anime/genre/${s}">${n}</a>`).join('');
  const countryLinks  = COUNTRIES.map(([n,s])=>`<a href="/country/${s}">${n}</a>`).join('');
  const genreMob      = GENRES.map(([n,s])=>`<a href="/anime/genre/${s}">${n}</a>`).join('');
  const countryMob    = COUNTRIES.map(([n,s])=>`<a href="/country/${s}">${n}</a>`).join('');

  /* ═══════════════════════════════════════════════════════════
     HEADER HTML
  ═══════════════════════════════════════════════════════════ */
  const HEADER = `
<header class="site-header" id="siteHeader">
  <!-- Hamburger (mobile only) -->
  <button class="hamburger-btn" id="hamburgerBtn" aria-label="Menu">
    <span></span><span></span><span></span>
  </button>

  <!-- Logo -->
  <a href="/" class="header-logo">
    <img src="https://i.postimg.cc/X7d0fPtJ/1778142012237-removebg-preview.png" alt="Rowana">
  </a>

  <!-- Desktop Nav -->
  <nav class="main-nav" id="mainNav">
    <a href="/" class="nav-link-item"><i class="fa-solid fa-house"></i>Home</a>

    <div class="nav-dd-wrap">
      <span class="nav-dd-label"><i class="fa-solid fa-layer-group"></i>Genre ▾</span>
      <div class="nav-dropdown grid-4">${genreLinks}</div>
    </div>

    <div class="nav-dd-wrap">
      <span class="nav-dd-label"><i class="fa-solid fa-globe"></i>Country ▾</span>
      <div class="nav-dropdown grid-4">${countryLinks}</div>
    </div>

    <div class="nav-dd-wrap">
      <span class="nav-dd-label">Type ▾</span>
      <div class="nav-dropdown grid-1">
        <a href="/type/anime">Anime</a>
        <a href="/type/drama">Drama</a>
        <a href="/type/movie">Movie</a>
        <a href="/type/tv-show">TV Show</a>
      </div>
    </div>

    <a href="/status/ongoing" class="nav-link-item">Ongoing</a>
    <a href="/latest-updates" class="nav-link-item">Updates</a>
    <a href="/schedule" class="nav-link-item"><i class="fa-solid fa-calendar-days"></i>Schedule</a>
    <a href="#" class="nav-link-item"><i class="fa-solid fa-rss"></i>News</a>
    <a href="#" class="nav-link-item"><i class="fa-solid fa-comments"></i>Forum</a>
  </nav>

  <!-- Desktop Socials (left of search) -->
  <div class="header-socials">
    <a href="https://discord.gg/Bqge9nBezG" target="_blank" rel="noopener" class="social-icon-btn" title="Join our Discord">${SVG.discord}</a>
    <a href="https://tumblr.com" target="_blank" class="social-icon-btn" title="Tumblr">${SVG.tumblr}</a>
    <a href="https://bsky.app" target="_blank" class="social-icon-btn" title="Bluesky">${SVG.bluesky}</a>
  </div>

  <!-- Desktop Search -->
  <div class="header-search-wrap" id="desktopSearchWrap">
    <div class="header-search-bar">
      <div class="search-toggle-tabs" id="desktopTabs">
        <span class="search-toggle-tab active" data-mode="non-anime">Non-Anime</span>
        <span class="search-toggle-tab" data-mode="anime">Anime</span>
      </div>
      <input type="text" class="search-input-field" id="searchInput" placeholder="Search shows…" autocomplete="off">
      <span class="search-kbd-badge" id="searchKbdBadge" title="Press / to search">/</span>
      <button type="button" class="search-clear-btn" id="searchClearBtn" aria-label="Clear search">${SVG.close}</button>
    </div>
    <div class="search-suggestions" id="searchSuggestions"></div>
  </div>

  <!-- Desktop Login / Avatar (RIGHT EDGE) -->
  <button class="btn-login" id="btnLogin">Sign In</button>
  <div class="user-avatar-wrap" id="desktopAvatarWrap">
    <img class="user-avatar" id="desktopAvatar" src="${DEFAULT_AVATAR}" alt="Profile">
    <div class="profile-dropdown" id="desktopDropdown">
      <div class="profile-dd-header">
        <img id="ddAvatarImg" src="${DEFAULT_AVATAR}" alt="">
        <div>
          <div class="profile-dd-uname" id="ddUsername">—</div>
          <button class="dd-sign-out" id="btnLogoutDesktop">${SVG.logout} Sign out</button>
        </div>
      </div>
      <a href="" class="profile-dd-item">${SVG.profile}&nbsp;Profile</a>
      <a href="" class="profile-dd-item">${SVG.film}&nbsp;Continue Watching</a>
      <a href="" class="profile-dd-item">${SVG.list}&nbsp;Watchlist</a>
      <a href="" class="profile-dd-item">${SVG.bar}&nbsp;Stats</a>
      <a href="" class="profile-dd-item">${SVG.settings}&nbsp;Settings</a>
    </div>
  </div>

  <!-- Mobile right controls -->
  <div class="mobile-right" id="mobileRight">
    <a href="https://discord.gg/Bqge9nBezG" target="_blank" rel="noopener" class="mob-icon-btn" title="Join our Discord" aria-label="Join our Discord">${SVG.discord}</a>
    <a href="https://tumblr.com" target="_blank" class="mob-icon-btn">${SVG.tumblr}</a>
    <a href="https://bsky.app" target="_blank" class="mob-icon-btn">${SVG.bluesky}</a>
    <button class="mob-icon-btn" id="mobSearchBtn" aria-label="Search">${SVG.search}</button>
    <!-- Mobile profile / avatar -->
    <button class="mob-icon-btn" id="mobProfileBtn" aria-label="Profile">${SVG.user}</button>
    <div class="user-avatar-wrap" id="mobAvatarWrap" style="display:none;">
      <img class="user-avatar" id="mobAvatar" src="${DEFAULT_AVATAR}" alt="Profile" style="display:block;">
      <div class="profile-dropdown" id="mobDropdown">
        <div class="profile-dd-header">
          <img id="mobDdAvatarImg" src="${DEFAULT_AVATAR}" alt="">
          <div>
            <div class="profile-dd-uname" id="mobDdUsername">—</div>
            <button class="dd-sign-out" id="btnLogoutMob">${SVG.logout} Sign out</button>
          </div>
        </div>
        <a href="" class="profile-dd-item">${SVG.profile}&nbsp;Profile</a>
        <a href="" class="profile-dd-item">${SVG.film}&nbsp;Continue Watching</a>
        <a href="" class="profile-dd-item">${SVG.list}&nbsp;Watchlist</a>
        <a href="" class="profile-dd-item">${SVG.bar}&nbsp;Stats</a>
        <a href="" class="profile-dd-item">${SVG.settings}&nbsp;Settings</a>
      </div>
    </div>
  </div>
</header>

<!-- Mobile search panel (drops below header) -->
<div class="mob-search-panel" id="mobSearchPanel">
  <div class="mob-search-bar">
    <div class="search-toggle-tabs" id="mobTabs">
      <span class="search-toggle-tab active" data-mode="non-anime">Non-Anime</span>
      <span class="search-toggle-tab" data-mode="anime">Anime</span>
    </div>
    <input type="text" class="mob-search-input" id="mobSearchInput" placeholder="Search…" autocomplete="off">
    <button type="button" class="search-clear-btn" id="mobSearchClearBtn" aria-label="Clear search">${SVG.close}</button>
  </div>
  <div class="mob-suggestions" id="mobSuggestions"></div>
</div>

<!-- Mobile Nav Overlay -->
<div class="mobile-nav-overlay" id="mobNavOverlay">
  <div class="mobile-nav-panel" id="mobNavPanel">
    <div class="mob-nav-close-row">
      <button class="mob-nav-close-btn" id="mobNavClose">${SVG.close}</button>
    </div>
    <a href="#" class="mob-forum-item"><i class="fa-solid fa-comments" style="font-size:0.95em;"></i>Community</a>
    <a href="/" class="mob-nav-item"><i class="fa-solid fa-house"></i>Home</a>

    <div class="mob-sub-trigger" data-target="mobGenreMenu"><i class="fa-solid fa-layer-group"></i>Genre <span class="mob-sub-arr">▶</span></div>
    <div class="mob-sub-menu" id="mobGenreMenu">${genreMob}</div>

    <div class="mob-sub-trigger" data-target="mobCountryMenu"><i class="fa-solid fa-globe"></i>Country <span class="mob-sub-arr">▶</span></div>
    <div class="mob-sub-menu" id="mobCountryMenu">${countryMob}</div>

    <div class="mob-sub-trigger" data-target="mobTypeMenu">Type <span class="mob-sub-arr">▶</span></div>
    <div class="mob-sub-menu single" id="mobTypeMenu">
      <a href="/type/anime">Anime</a>
      <a href="/type/drama">Drama</a>
      <a href="/type/movie">Movie</a>
      <a href="/type/tv-show">TV Show</a>
    </div>

    <a href="/status/ongoing" class="mob-nav-item">Ongoing</a>
    <a href="/latest-updates" class="mob-nav-item">Updates</a>
    <a href="/schedule" class="mob-nav-item"><i class="fa-solid fa-calendar-days"></i>Schedule</a>
    <a href="#" class="mob-nav-item"><i class="fa-solid fa-rss"></i>News</a>
  </div>
</div>
`;

  /* ═══════════════════════════════════════════════════════════
     FOOTER HTML
  ═══════════════════════════════════════════════════════════ */
  const FOOTER = `
<footer style="background:var(--bg-footer,#0C0E14);padding:28px 20px;margin-top:50px;border-top:1px solid var(--border-subtle,rgba(255,255,255,0.07));display:flex;flex-wrap:wrap;gap:24px;justify-content:space-between;align-items:flex-start;">
  <div style="flex:1;min-width:260px;">
        <img src="https://i.postimg.cc/X7d0fPtJ/1778142012237-removebg-preview.png" alt="Rowana" style="max-width:190px; height:auto; margin-bottom:8px;">
    <p style="font-size:0.82rem;color:var(--text-muted,#888);margin-bottom:12px;line-height:1.6;">Stream free anime, movies, and TV shows on AniOcean. Enjoy fast, high-quality streaming with multi-language subtitles and real-time updates.</p>
    <div style="display:flex;align-items:center;gap:8px;margin-bottom:14px;flex-wrap:wrap;">
      <span style="font-size:0.78rem;color:#fff;font-weight:600;">Follow us!</span>
      <a href="https://t.me" target="_blank" class="social-icon-btn"><svg fill="currentColor" viewBox="0 0 24 24" width="20" height="20"><path d="M19.2,4.4L2.9,10.7c-1.1,0.4-1.1,1.1-0.2,1.3l4.1,1.3l1.6,4.8c0.2,0.5,0.1,0.7,0.6,0.7c0.4,0,0.6-0.2,0.8-0.4c0.1-0.1,1-1,2-2l4.2,3.1c0.8,0.4,1.3,0.2,1.5-0.7l2.8-13.1C20.6,4.6,19.9,4,19.2,4.4z M17.1,7.4l-7.8,7.1L9,17.8L7.4,13l9.2-5.8C17,6.9,17.4,7.1,17.1,7.4z"/></svg></a>
      <a href="https://bsky.app" target="_blank" class="social-icon-btn"><svg viewBox="0 0 16 16" fill="currentColor" width="20" height="20"><path d="M3 1H0V5C0 6.65685 1.34315 8 3 8L2.03553 8.96447C1.37249 9.62751 1 10.5268 1 11.4645C1 13.4171 2.58291 15 4.53553 15C5.47322 15 6.37249 14.6275 7.03553 13.9645L8 13L8.96447 13.9645C9.62751 14.6275 10.5268 15 11.4645 15C13.4171 15 15 13.4171 15 11.4645C15 10.5268 14.6275 9.62751 13.9645 8.96447L13 8C14.6569 8 16 6.65685 16 5V1H13L8 6L3 1Z"/></svg></a>
      <a href="https://discord.gg/Bqge9nBezG" target="_blank" rel="noopener" class="social-icon-btn" title="Join our Discord">${SVG.discord}</a>
      <a href="https://x.com" target="_blank" class="social-icon-btn"><svg viewBox="0 0 24 24" fill="currentColor" width="18" height="18"><path d="M18.244 2.25h3.308l-7.227 8.26 8.502 11.24H16.17l-4.714-6.231-5.401 6.231H2.744l7.73-8.835L1.254 2.25H8.08l4.253 5.622 5.911-5.622zm-1.161 17.52h1.833L7.084 4.126H5.117z"/></svg></a>
      <a href="https://tumblr.com" target="_blank" class="social-icon-btn">${SVG.tumblr}</a>
    </div>
    <div style="display:flex;flex-wrap:wrap;gap:12px;font-size:0.72rem;margin-bottom:8px;">
      <a href="/" style="color:var(--text-secondary,#ccc);">Home</a>
      <a href="#" style="color:var(--text-secondary,#ccc);">Blog</a>
      <a href="#" style="color:var(--text-secondary,#ccc);">Forum</a>
      <a href="#" style="color:var(--text-secondary,#ccc);">Report</a>
      <a href="/terms-&-Condition" target="_blank" style="color:var(--text-secondary,#ccc);">Terms &amp; Conditions</a>
      <a href="/privacy-policy" target="_blank" style="color:var(--text-secondary,#ccc);">Privacy Policy</a>
      <a href="#" style="color:var(--text-secondary,#ccc);">Support</a>
    </div>
    <p style="font-size:0.67rem;color:var(--text-muted,#666);">This site does not store any files on its server. All contents are provided by non-affiliated third parties.</p>
    <p style="font-size:0.67rem;color:var(--text-muted,#666);">Copyright © ${new Date().getFullYear()} AniOcean. All Rights Reserved</p>
  </div>
  <div style="flex-shrink:0;">
    <img src="https://i.postimg.cc/hPqN8Q8v/Chisato-bow-Lycoris-Recoil-01-removebg-preview.png" alt="Mascot" style="height:180px;object-fit:contain;">
  </div>
</footer>`;

  /* ═══════════════════════════════════════════════════════════
     AUTH MODAL HTML  (3 slides: Login | Sign Up | Forgot Pwd)
  ═══════════════════════════════════════════════════════════ */
  const AUTH_MODAL = `
<div class="auth-overlay" id="authOverlay">
  <div class="auth-modal" id="authModal">

    <!-- Left image column – DESKTOP ONLY (mobile uses carousel below) -->
    <div class="auth-img-col">
      <img src="https://i.postimg.cc/pr6CQhM8/e1223c0a1599b039da4ac536a39f0223.jpg" alt="Rowana">
    </div>

    <!-- MOBILE-ONLY landscape image carousel — direct child of .auth-modal
         so it stays FULLY VISIBLE at the top while the form scrolls below.
         The gradient on the carousel merges seamlessly with the form column. -->
    <div class="auth-mobile-carousel" id="authMobileCarousel" aria-hidden="true">
      ${AUTH_CAROUSEL_IMAGES.map((url,i) => `<div class="mc-slide${i===0?' active':''}" style="background-image:url('${url}')"></div>`).join('')}
    </div>

    <!-- Right form column -->
    <div class="auth-form-col">
      <button class="auth-close-btn" id="authClose">${SVG.close}</button>

      <div class="form-slides-wrapper">
        <div class="form-slides" id="formSlides">

          <!-- ── SLIDE 0 · LOGIN ──
               Field order: email → password (+inline forgot) → hCaptcha →
                            Sign In button → Google auth → nav button (Sign up) -->
          <div class="form-slide active" id="slideLogin">
            <div class="auth-heading">Welcome back 👋</div>
            <div class="auth-subheading">Sign in to continue your anime journey.</div>

            <!-- 1. Email -->
            <div class="field-group">
              <label>Email</label>
              <input class="field-input" type="text" id="loginUsername" placeholder="Your email address" autocomplete="username">
            </div>

            <!-- 2. Password -->
            <div class="field-group" style="margin-bottom:4px;">
              <label>Password</label>
              <div class="field-wrap">
                <input class="field-input" type="password" id="loginPassword" placeholder="Your password" autocomplete="current-password" style="padding-right:38px;">
                <button class="eye-btn" type="button" data-target="loginPassword">${SVG.eye}</button>
              </div>
            </div>
            <!-- Forgot password link — outside field-group so it never gets clipped -->
            <button class="forgot-inline" id="forgotLink" type="button">Forgot password?</button>

            <!-- 3. hCaptcha -->
            <div class="cf-wrap">
              <div class="h-captcha" data-sitekey="${HCAPTCHA_SITEKEY}" data-theme="dark" data-callback="onHcaptchaSuccess" data-expired-callback="onHcaptchaExpired" data-error-callback="onHcaptchaError"></div>
            </div>

            <div class="form-err" id="loginErr"></div>

            <!-- 4. Sign In button -->
            <button class="btn-primary-full" id="btnSignIn">Sign In</button>

            <!-- 5. Google auth -->
            <div class="divider">or</div>
            <button class="btn-google" id="btnGoogleLogin">${SVG.google} Continue with Google</button>

            <!-- 6. Navigate to Sign Up -->
            <div class="auth-switch">No account? <button class="auth-switch-btn" id="goSignUp">Sign up</button></div>
          </div>

          <!-- ── SLIDE 1 · SIGN UP ──
               Field order: username → email → password|confirm (side-by-side) →
                            terms → hCaptcha → Sign Up button → Google → nav (Sign in)
               Avatar picker removed to save vertical space (DEFAULT_AVATAR used;
               users can change avatar from profile page after signup). -->
          <div class="form-slide" id="slideSignUp">
            <!-- Always-visible back link at the TOP so user is never trapped -->
            <button class="auth-back-link" id="backLoginTop" type="button">← Back to Sign In</button>

            <div class="auth-heading">Create account ✨</div>
            <div class="auth-subheading">Join <span>RuriStream</span> — it's free forever.</div>

            <!-- Avatar picker — Frieren.jpeg pre-set, click to change
                 (upload from device OR choose from bucket collection). -->
            <div class="avatar-pick-wrap">
              <div class="avatar-frame" id="avatarFrame">
                <img src="${DEFAULT_AVATAR}" id="selectedAvatar" alt="avatar">
              </div>
              <div class="avatar-pick-lbl">Tap the avatar to change it</div>
            </div>

            <!-- Username + Email side-by-side (saves vertical space
                 so the avatar picker can stay prominent). -->
            <div class="field-row-2">
              <div class="field-group">
                <label>Username <span style="font-size:.6rem;text-transform:none;letter-spacing:0;">(max 12)</span></label>
                <input class="field-input" type="text" id="regUsername" placeholder="OtakuNinja" maxlength="12" autocomplete="off">
                <div class="field-err" id="errUsername"></div>
              </div>
              <div class="field-group">
                <label>Email</label>
                <input class="field-input" type="email" id="regEmail" placeholder="you@example.com" autocomplete="email">
              </div>
            </div>

            <!-- 3. Password + Confirm Password (SIDE-BY-SIDE) -->
            <div class="pwd-pair">
              <div class="field-group">
                <label>Password <span style="font-size:.58rem;text-transform:none;letter-spacing:0;">(max 20)</span></label>
                <div class="field-wrap">
                  <input class="field-input" type="password" id="regPassword" placeholder="Min 8 chars" maxlength="20" style="padding-right:30px;" autocomplete="new-password">
                  <button class="eye-btn" type="button" data-target="regPassword">${SVG.eye}</button>
                </div>
                <div class="pwd-bar"><div class="pwd-fill" id="pwdFill"></div></div>
                <div class="pwd-label" id="pwdLabel"></div>
              </div>
              <div class="field-group">
                <label>Confirm</label>
                <div class="field-wrap">
                  <input class="field-input" type="password" id="regConfirm" placeholder="Repeat" maxlength="20" style="padding-right:30px;" autocomplete="new-password">
                  <button class="eye-btn" type="button" data-target="regConfirm">${SVG.eye}</button>
                </div>
                <div class="field-err" id="errConfirm"></div>
              </div>
            </div>

            <!-- 4. Terms checkbox -->
            <div class="terms-row">
              <input type="checkbox" id="termsCheck">
              <label for="termsCheck">I have read and agree to the
                <a href="/terms-&-Condition" target="_blank">Terms &amp; Conditions</a> and
                <a href="/privacy-policy" target="_blank">Privacy Policy</a>.
              </label>
            </div>

            <!-- 5. hCaptcha -->
            <div class="cf-wrap">
              <div class="h-captcha" data-sitekey="${HCAPTCHA_SITEKEY}" data-theme="dark" data-callback="onHcaptchaSuccess" data-expired-callback="onHcaptchaExpired" data-error-callback="onHcaptchaError"></div>
            </div>

            <div class="form-err" id="signUpErr"></div>

            <!-- 6. Sign Up button -->
            <button class="btn-primary-full" id="btnSignUp">Create Account</button>

            <!-- 7. Google auth -->
            <div class="divider">or</div>
            <button class="btn-google" id="btnGoogleSignUp">${SVG.google} Sign up with Google</button>

            <!-- 8. Navigate to Sign In (also at top — bottom is a fallback) -->
            <div class="auth-switch">Already have an account? <button class="auth-switch-btn" id="goLogin">Sign in</button></div>
          </div>

          <!-- ── SLIDE 2 · FORGOT PASSWORD ── -->
          <div class="form-slide" id="slideForgot">
            <div class="auth-heading">Reset password 🔑</div>
            <div class="auth-subheading">Enter your email and we'll send a reset link.</div>

            <div class="field-group">
              <label>Email Address</label>
              <input class="field-input" type="email" id="resetEmail" placeholder="you@example.com" autocomplete="email">
            </div>
            <div class="form-err" id="resetErr"></div>
            <div class="reset-success" id="resetOk" style="display:none;">
              <span class="big">📧</span>
              Check your inbox! We've sent a password reset link to your email.
            </div>

            <!-- 2. hCaptcha (t270) — Supabase captcha protection also covers
                 the /recover endpoint, so a solved-captcha token is required
                 before the Reset Password button (responsive via .cf-wrap) -->
            <div class="cf-wrap">
              <div class="h-captcha" data-sitekey="${HCAPTCHA_SITEKEY}" data-theme="dark" data-callback="onHcaptchaSuccess" data-expired-callback="onHcaptchaExpired" data-error-callback="onHcaptchaError"></div>
            </div>

            <button class="btn-primary-full" id="btnReset">Reset Password</button>
            <div class="auth-switch"><button class="auth-switch-btn" id="backLogin">← Back to Sign In</button></div>
          </div>

        </div><!-- /form-slides -->
      </div><!-- /form-slides-wrapper -->
    </div><!-- /auth-form-col -->
  </div><!-- /auth-modal -->
</div><!-- /auth-overlay -->

<!-- Avatar picker popup -->
<div class="avatar-popup-overlay" id="avatarPopupOverlay">
  <div class="avatar-popup" id="avatarPopup">
    <div class="avatar-popup-hdr">
      <span class="avatar-popup-title">Choose Avatar</span>
    </div>
    <div style="display:flex;gap:8px;margin-bottom:12px;">
      <label class="avatar-action-btn" for="avatarFileInput" style="flex:1;text-align:center;cursor:pointer;border-radius:20px;padding:8px 12px;font-size:0.75rem;font-weight:600;background:#4299e1;color:#fff;border:none;display:flex;align-items:center;justify-content:center;gap:6px;">${SVG.upload} Upload from Device</label>
      <button class="avatar-action-btn" id="btnChooseFromBucket" type="button" style="flex:1;border-radius:20px;padding:8px 12px;font-size:0.75rem;font-weight:600;background:transparent;color:#63b3ed;border:2px solid #4299e1;cursor:pointer;display:flex;align-items:center;justify-content:center;gap:6px;">Choose from Collection</button>
    </div>
    <input type="file" id="avatarFileInput" accept="image/*" style="display:none;">
    <!-- t271: wrapper hosts the custom scrollbar lamp (native scrollbars are
         overlay-only on some platforms — headless/macOS never paint them) -->
    <div class="avatar-scroll-wrap" id="avatarScrollWrap">
      <div class="avatar-grid" id="avatarGrid" style="display:none;">
        <div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--text-muted,#888);font-size:0.76rem;">Loading avatars…</div>
      </div>
      <div class="avatar-lamp" id="avatarLamp" aria-hidden="true"><div class="avatar-lamp-thumb" id="avatarLampThumb"></div></div>
    </div>
  </div>
</div>
`;

  /* ═══════════════════════════════════════════════════════════
     DOM INJECTION
  ═══════════════════════════════════════════════════════════ */
  document.addEventListener('DOMContentLoaded', () => {
    document.body.insertAdjacentHTML('afterbegin', HEADER);
    document.body.insertAdjacentHTML('beforeend', FOOTER);
    document.body.insertAdjacentHTML('beforeend', AUTH_MODAL);

    // t270: hCaptcha boots only after the runtime config resolves, so every
    // widget (login / sign-up / forgot-password) renders with the
    // server-supplied sitekey instead of a value baked into this bundle.
    window.__supabaseReady.then(() => bootHcaptcha());

    initHeader();
    initSearch();
    initAuthModal();
    initAvatarPicker();

    // Auth state listener with session expiry — t269: attached as soon as
    // the runtime-fetched client exists (supabase-js fires INITIAL_SESSION
    // on attach, so the header self-updates without extra code).
    window.__supabaseReady.then((ok) => {
      if (!ok || !supabase) return;
      supabase.auth.onAuthStateChange(async (evt, session) => {
        currentUser = session?.user || null;
        // Session expiry check
        if (session) {
          const lastActivity = localStorage.getItem('aniumi_last_activity');
          const now = Date.now();
          if (lastActivity && (now - parseInt(lastActivity)) > SESSION_MAX_AGE) {
            await supabase.auth.signOut();
            currentUser = null;
          } else {
            localStorage.setItem('aniumi_last_activity', now.toString());
          }
        }
        // Pass the auth event so handleOAuthCallback only increments
        // login_count on a genuine new sign-in, not on every page load.
        updateUserUI(evt);
      });
    });
    // Track activity for session expiry
    ['click', 'keydown', 'scroll', 'mousemove'].forEach(evt => {
      document.addEventListener(evt, () => {
        if (currentUser) localStorage.setItem('aniumi_last_activity', Date.now().toString());
      }, { passive: true });
    });
    // t269: initial header render — runs as soon as the runtime-fetched
    // client exists (the INITIAL_SESSION auth event refreshes it again).
    window.__supabaseReady.then((ok) => { if (ok) updateUserUI(); });
  });

  /* ═══════════════════════════════════════════════════════════
     HEADER LOGIC
  ═══════════════════════════════════════════════════════════ */
  function initHeader() {
    /* ── Login button ── */
    document.getElementById('btnLogin')?.addEventListener('click', () => openModal(0));

    /* ── Desktop avatar toggle ── */
    document.getElementById('desktopAvatar')?.addEventListener('click', e => {
      e.stopPropagation();
      document.getElementById('desktopDropdown').classList.toggle('open');
    });

    /* ── Mobile avatar toggle ── */
    document.getElementById('mobAvatar')?.addEventListener('click', e => {
      e.stopPropagation();
      document.getElementById('mobDropdown').classList.toggle('open');
    });

    /* ── Close dropdowns on outside click ── */
    document.addEventListener('click', e => {
      if (!e.target.closest('#desktopAvatarWrap')) {
        document.getElementById('desktopDropdown')?.classList.remove('open');
      }
      if (!e.target.closest('#mobAvatarWrap')) {
        document.getElementById('mobDropdown')?.classList.remove('open');
      }
    });

    /* ── Logout ──
       FIXED (v3): previously the dropdown stayed open during the
       await supabase.auth.signOut() network call, then updateUserUI()
       ran (which calls auth.getUser() + profiles.select() — TWO more
       network calls) before finally hiding the avatar wrap.  That
       200–600ms async gap is what caused the visible "flicker" the
       user saw: dropdown-open → wait → dropdown-suddenly-disappears.

       Now: the dropdown closes IMMEDIATELY on click (synchronously,
       before any await), the button turns red instantly, and the
       signOut + UI refresh runs in the background.  The user sees
       one smooth transition: click → dropdown closes → header
       reverts to "Sign In" button.  No flicker, no multiple-click
       needed. */
    document.getElementById('btnLogoutDesktop')?.addEventListener('click', handleLogoutClick);
    document.getElementById('btnLogoutMob')?.addEventListener('click', handleLogoutClick);

    function handleLogoutClick(e) {
      e.stopPropagation();
      e.preventDefault();
      const btn = e.currentTarget;
      // 1) Instant red feedback so the user knows the click registered.
      btn.classList.add('signing-out');
      // 2) Close BOTH dropdowns immediately (synchronous, before any await).
      document.getElementById('desktopDropdown')?.classList.remove('open');
      document.getElementById('mobDropdown')?.classList.remove('open');
      // 3) Clear the local user state synchronously so the header
      //    reverts to "Sign In" instantly — don't wait for the network.
      currentUser = null;
      // Clear OAuth login-counted flag so next sign-in is counted properly
      try {
        Object.keys(sessionStorage)
          .filter(k => k.startsWith('aniumi_oauth_counted_'))
          .forEach(k => sessionStorage.removeItem(k));
      } catch(e) {}
      // 4) Update UI synchronously: hide avatar, show Sign In button.
      //    We pass { skipNetwork:true } so updateUserUI doesn't re-fetch
      //    the user from Supabase (which would still return the old
      //    session for ~100ms until signOut resolves).
      updateUserUIImmediate();
      // 5) Fire-and-forget the actual signOut network call.  The auth
      //    state change listener will also fire updateUserUI() when
      //    signOut completes, but by then the UI is already correct.
      supabase.auth.signOut().catch(err => {
        console.warn('[signOut] network call failed (UI already updated):', err);
      }).finally(() => {
        btn.classList.remove('signing-out');
      });
    }

    /* Synchronous UI update — used by handleLogoutClick so the header
       reverts to the signed-out state instantly.  No network calls. */
    function updateUserUIImmediate() {
      const btnLogin      = document.getElementById('btnLogin');
      const deskAvatar    = document.getElementById('desktopAvatar');
      const mobProfileBtn = document.getElementById('mobProfileBtn');
      const mobAvatarWrap = document.getElementById('mobAvatarWrap');
      if (btnLogin)      btnLogin.style.display = '';
      if (deskAvatar)    deskAvatar.style.display = 'none';
      if (mobProfileBtn) mobProfileBtn.style.display = 'flex';
      if (mobAvatarWrap) mobAvatarWrap.style.display = 'none';
    }

    /* Kept for backward compatibility (any external callers). */
    async function doLogout() { handleLogoutClick({ currentTarget:{ classList:{add(){},remove(){}}, stopPropagation(){}, preventDefault(){} } }); }

    /* ── Mobile profile button ── */
    document.getElementById('mobProfileBtn')?.addEventListener('click', e => {
      e.stopPropagation();
      if (currentUser) {
        document.getElementById('mobDropdown')?.classList.toggle('open');
      } else {
        openModal(0);
      }
    });

    /* ── Hamburger ── */
    const hBtn    = document.getElementById('hamburgerBtn');
    const overlay = document.getElementById('mobNavOverlay');
    const panel   = document.getElementById('mobNavPanel');
    const closeBtn= document.getElementById('mobNavClose');

    const openNav  = () => { hBtn.classList.add('open'); overlay.classList.add('open'); panel.classList.add('open'); };
    const closeNav = () => { hBtn.classList.remove('open'); overlay.classList.remove('open'); panel.classList.remove('open'); };

    hBtn?.addEventListener('click', openNav);
    closeBtn?.addEventListener('click', closeNav);
    overlay?.addEventListener('click', e => { if (!e.target.closest('#mobNavPanel')) closeNav(); });

    /* ── Mobile sub-menus (click only) ── */
    document.querySelectorAll('.mob-sub-trigger').forEach(trigger => {
      trigger.addEventListener('click', () => {
        const menuId = trigger.dataset.target;
        const menu   = document.getElementById(menuId);
        const isOpen = menu.classList.contains('show');
        // close all
        document.querySelectorAll('.mob-sub-menu').forEach(m => m.classList.remove('show'));
        document.querySelectorAll('.mob-sub-trigger').forEach(t => t.classList.remove('open'));
        if (!isOpen) {
          menu.classList.add('show');
          trigger.classList.add('open');
        }
      });
    });

    /* ── Mobile search ── */
    document.getElementById('mobSearchBtn')?.addEventListener('click', e => {
      e.stopPropagation();
      document.getElementById('mobSearchPanel').classList.toggle('open');
      if (document.getElementById('mobSearchPanel').classList.contains('open')) {
        setTimeout(() => document.getElementById('mobSearchInput')?.focus(), 100);
      }
    });
    document.addEventListener('click', e => {
      if (!e.target.closest('#mobSearchPanel') && !e.target.closest('#mobSearchBtn')) {
        document.getElementById('mobSearchPanel')?.classList.remove('open');
      }
    });
  }

  /* ═══════════════════════════════════════════════════════════
     SEARCH  (uses CF Worker for TMDB, Jikan direct for anime)
  ═══════════════════════════════════════════════════════════ */
  function initSearch() {
    /* Desktop tabs */
    document.querySelectorAll('#desktopTabs .search-toggle-tab').forEach(tab => {
      tab.addEventListener('click', function () {
        document.querySelectorAll('#desktopTabs .search-toggle-tab').forEach(t => t.classList.remove('active'));
        this.classList.add('active');
        currentSearchMode = this.dataset.mode;
        const q = document.getElementById('searchInput').value.trim();
        if (q.length >= 2) handleSearchInput(q, document.getElementById('searchSuggestions'));
      });
    });
    /* Mobile tabs */
    document.querySelectorAll('#mobTabs .search-toggle-tab').forEach(tab => {
      tab.addEventListener('click', function () {
        document.querySelectorAll('#mobTabs .search-toggle-tab').forEach(t => t.classList.remove('active'));
        this.classList.add('active');
        currentSearchMode = this.dataset.mode;
        const q = document.getElementById('mobSearchInput').value.trim();
        if (q.length >= 2) handleSearchInput(q, document.getElementById('mobSuggestions'));
      });
    });

    /* Desktop input */
    document.getElementById('searchInput')?.addEventListener('input', function () {
      handleSearchInput(this.value, document.getElementById('searchSuggestions'));
    });
    /* Mobile input */
    document.getElementById('mobSearchInput')?.addEventListener('input', function () {
      handleSearchInput(this.value, document.getElementById('mobSuggestions'));
    });

    /* Close desktop suggestions on outside click */
    document.addEventListener('click', e => {
      if (!e.target.closest('#desktopSearchWrap')) {
        document.getElementById('searchSuggestions').style.display = 'none';
      }
    });

    /* ── t237: clear (x) button + "/" hotkey badge (desktop) ── */
    const dInp = document.getElementById('searchInput');
    const dClr = document.getElementById('searchClearBtn');
    const dBdg = document.getElementById('searchKbdBadge');
    const mInp = document.getElementById('mobSearchInput');
    const mClr = document.getElementById('mobSearchClearBtn');

    const syncSearchUI = (inp, clr, badge) => {
      const hasText = !!(inp && inp.value.trim());
      if (clr)   clr.classList.toggle('visible', hasText);
      if (badge) badge.style.display = (hasText || document.activeElement === inp) ? 'none' : 'flex';
    };
    dInp?.addEventListener('input', () => syncSearchUI(dInp, dClr, dBdg));
    dInp?.addEventListener('focus', () => syncSearchUI(dInp, dClr, dBdg));
    dInp?.addEventListener('blur',  () => setTimeout(() => syncSearchUI(dInp, dClr, dBdg), 150));
    mInp?.addEventListener('input', () => syncSearchUI(mInp, mClr, null));

    const wireClear = (btn, inp, sugEl, badge) => {
      btn?.addEventListener('click', e => {
        e.preventDefault(); e.stopPropagation();
        if (!inp) return;
        inp.value = '';
        if (sugEl) sugEl.style.display = 'none';
        syncSearchUI(inp, btn, badge);
        inp.focus();
      });
    };
    wireClear(dClr, dInp, document.getElementById('searchSuggestions'), dBdg);
    wireClear(mClr, mInp, document.getElementById('mobSuggestions'), null);

    /* ── t237: global keyboard support — "/" / Ctrl+K focus, Esc exit, ↑/↓ navigate, Enter select ── */
    document.addEventListener('keydown', e => {
      if (e.isComposing) return;
      const t = e.target || {};
      const tag = (t.tagName || '').toLowerCase();
      const typing = tag === 'input' || tag === 'textarea' || tag === 'select' || t.isContentEditable;

      /* 1) "/" or Ctrl/Cmd+K → focus the search bar (only when not typing in another field,
            and not while the auth modal is open) */
      if (((e.key === '/' && !typing) || ((e.ctrlKey || e.metaKey) && !typing && (e.key === 'k' || e.key === 'K')))
          && !document.body.classList.contains('rowana-modal-open')) {
        e.preventDefault();
        const dWrap = document.getElementById('desktopSearchWrap');
        const desktopVisible = dWrap && getComputedStyle(dWrap).display !== 'none';
        if (desktopVisible) {
          dInp?.focus(); dInp?.select();
        } else {
          const panel = document.getElementById('mobSearchPanel');
          if (panel && !panel.classList.contains('open')) panel.classList.add('open');
          setTimeout(() => mInp?.focus(), 100);
        }
        return;
      }

      /* 2) Esc → exit search: close open suggestions / mobile panel and blur the input */
      if (e.key === 'Escape') {
        const dSug2  = document.getElementById('searchSuggestions');
        const panel2 = document.getElementById('mobSearchPanel');
        let handled = false;
        if (dSug2 && dSug2.style.display === 'block') { dSug2.style.display = 'none'; handled = true; }
        if (panel2 && panel2.classList.contains('open')) { panel2.classList.remove('open'); handled = true; }
        if (!handled && document.activeElement === dInp) handled = true;
        if (handled) {
          e.preventDefault();
          dInp?.blur();
          mInp?.blur();
        }
        return;
      }

      /* 3) ↑/↓ navigate the open suggestion list, Enter selects (or falls through to view-all) */
      const dSug  = document.getElementById('searchSuggestions');
      const mSug  = document.getElementById('mobSuggestions');
      const panel = document.getElementById('mobSearchPanel');
      let navContainer = null;
      if (dSug && dSug.style.display === 'block' && dSug.querySelector('.suggestion-item')) navContainer = dSug;
      else if (mSug && panel?.classList.contains('open') && mSug.querySelector('.suggestion-item')) navContainer = mSug;
      if (!navContainer) return;
      const items = Array.from(navContainer.querySelectorAll('.suggestion-item'));
      if (!items.length) return;

      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        let idx = items.findIndex(el => el.classList.contains('kbd-active'));
        if (e.key === 'ArrowDown') idx = (idx + 1) % items.length;
        else idx = (idx <= 0 ? items.length : idx) - 1;
        items.forEach((el, i) => el.classList.toggle('kbd-active', i === idx));
        items[idx].scrollIntoView({ block: 'nearest' });
        return;
      }

      if (e.key === 'Enter' && (document.activeElement === dInp || document.activeElement === mInp)) {
        e.preventDefault();
        const active = navContainer.querySelector('.suggestion-item.kbd-active');
        if (active && active.getAttribute('href') && active.getAttribute('href') !== '#') {
          window.location.assign(active.getAttribute('href'));
        } else {
          const inp = document.activeElement === dInp ? dInp : mInp;
          const q = (inp.value || '').trim();
          if (q.length >= 2) window.location.assign(`/latest-updates?q=${encodeURIComponent(q)}&mode=${currentSearchMode}`);
        }
      }
    });
  }

  function handleSearchInput(rawQ, container) {
    const q = rawQ.trim();
    clearTimeout(searchDebounceTimer);
    if (q.length < 2) { container.style.display = 'none'; return; }
    container.innerHTML = '<div style="padding:14px 12px;font-size:0.76rem;color:var(--text-muted,#888);">Searching…</div>';
    container.style.display = 'block';
    searchDebounceTimer = setTimeout(() => fetchSuggestions(q, container), 300);
  }

  async function fetchSuggestions(q, container) {
    // Guard against out-of-order responses: if the user types "na", pauses (fires a
    // request), then keeps typing to "naruto" (fires another), the two requests race
    // slower/faster through DB/Jikan/AniList fallback tiers with no guarantee of finishing
    // in the order they started. Without this check, an older "na" response landing after
    // the newer "naruto" one silently overwrote the correct results in the UI.
    const mySeq = ++searchRequestSeq;
    try {
      const results = currentSearchMode === 'anime'
        ? await fetchAnimeWithSeasonGrouping(q)
        : await fetchTMDB(q);
      if (mySeq !== searchRequestSeq) return; // a newer search has since started - discard this stale result
      renderSuggestions(results.slice(0, 10), q, container); // Show up to 10 for seasons
    } catch (err) {
      if (mySeq !== searchRequestSeq) return;
      container.innerHTML = `<div style="padding:14px 12px;font-size:0.76rem;color:var(--text-muted,#888);">Failed to fetch. Try again.</div>`;
      console.error('Search error:', err);
    }
  }

  /* ═══════════════════════════════════════════════════════════
     SEASON DETECTION & GROUPING FOR SEARCH SUGGESTIONS
     
     When user searches "Naruto" (base name), show ALL seasons:
     - Naruto (2002) → Naruto Shippuden (2007) → Boruto (2016)
     Sorted oldest to newest automatically!
     
     Only triggers when query is a BASE name (no season/part specified).
  ═══════════════════════════════════════════════════════════ */
  
  // Patterns that indicate user is searching for a SPECIFIC season
  const SEASON_PATTERNS = [
    /\bseason\s*\d+/i,
    /\bpart\s*\d+[a-z]?\b/i,
    /\bpart\s+(i{1,3}|iv|v|vi)\b/i,           // Part I, II, III, IV, V, VI
    /\b\s*(i{1,3}|iv|v|vi)\s*$/i,              // Ends with II, III, IV, etc.
    /\b\d+nd\b/i,                               // 2nd, 3rd
    /\b\d*rd\b/i,
    /\b\d*th\b/i,
    /\b(?:cour|arc|saga|chapter)\b/i,
    /:\s*\w+\s*\d/i,                            // Title: Subtitle 2
    /-\s*\d+$/,                                 // ends with -2, -3
    /\bshippuden\b/i,                           // Specific to Naruto
    /\bbrotherhood\b/i,                         // Specific to FMA
    /\bstone wars\b/i,                          // Dr. Stone specific
    /\bfinal season\b/i,
    /\badventures?\b/i,                          // Konosuba, Slime isekai
  ];
  
  /**
   * Check if query looks like a base anime name (no specific season)
   * @param {string} q - Search query
   * @returns {boolean} True if this appears to be a base name search
   */
  function isBaseNameQuery(q) {
    const trimmed = q.trim().toLowerCase();
    // If it matches any season pattern, it's NOT a base name query
    return !SEASON_PATTERNS.some(pattern => pattern.test(trimmed));
  }
  
  /**
   * Extract base anime name from query (for finding related seasons)
   * @param {string} q - Search query
   * @returns {string} Cleaned base name
   */
  function extractBaseName(q) {
    let base = q.trim()
      .replace(/\s*(?:season|part|cour|arc|saga|chapter)\s*\d+[a-z]*\s*/gi, '')
      .replace(/\s*(i{1,3}|iv|v|vi)\s*$/gi, '')
      .replace(/\s*\d+nd\s*$/gi, '')
      .replace(/\s*\d*rd\s*$/gi, '')
      .replace(/\s*\d*th\s*$/gi, '')
      .replace(/\s*-\s*\d+$/g, '')
      .trim();
    
    // Handle special cases
    base = base.replace(/\bnaruto\s*shippuden/gi, 'naruto');
    base = base.replace(/\bfullmetal\s*alchemist\s*brotherhood/gi, 'fullmetal alchemist');
    base = base.replace(/\bdr\.?\s*stone\s*wars/gi, 'dr stone');
    base = base.replace(/\bthat time.*slime/gi, 'slime'); // Tensei Shitara
    
    return base;
  }
  
  /**
   * Season order mapping - helps sort seasons correctly
   * Maps common season identifiers to numeric values
   */
  function getSeasonOrder(title, year) {
    const t = title.toLowerCase();
    
    // Check for explicit season numbers
    const seasonMatch = t.match(/season\s*(\d+)/i);
    if (seasonMatch) return parseInt(seasonMatch[1]) * 1000;
    
    const partMatch = t.match(/part\s*(\d+|[ivx]+)/i);
    if (partMatch) {
      const partNum = partMatch[1];
      if (/^\d+$/.test(partNum)) return parseInt(partNum) * 1000;
      // Roman numerals
      const romanMap = { i: 1, ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
      return (romanMap[partNum.toLowerCase()] || 0) * 1000;
    }
    
    // Check for sequel patterns
    if (/\b(ii|iii|iv|v|vi)\b/.test(t)) {
      const romanMap = { ii: 2, iii: 3, iv: 4, v: 5, vi: 6 };
      for (const [roman, num] of Object.entries(romanMap)) {
        if (new RegExp(`\\b${roman}\\b`).test(t)) return num * 1000;
      }
    }
    
    // Special keywords that indicate later seasons
    if (/\b(shippuden|brotherhood|final|stone wars|adventure)\b/.test(t)) {
      return 5000; // Usually sequels
    }
    
    // Default: use year as primary sort key
    return year || 9999;
  }

  /**
   * Fetch anime results with automatic season grouping
   * If user searches base name like "Naruto", finds all seasons sorted chronologically
   */
  async function fetchAnimeWithSeasonGrouping(q) {
    // First get normal search results
    let results = await fetchAnimeWithFallbacks(q);
    
    // Only apply season grouping for anime mode with base name queries
    if (!isBaseNameQuery(q) || results.length === 0) {
      return results;
    }
    
    console.log(`[Season] Base name detected: "${q}", checking for related seasons...`);
    
    const baseName = extractBaseName(q);
    if (!baseName || baseName.length < 2) return results;
    
    try {
      // Prefer real AniList relation data when available - it's exact, unlike title guessing.
      // Falls back to the base-title prefix heuristic for rows the pipeline hasn't
      // backfilled `relations` for yet.
      const topWithRelations = results.find(r => Array.isArray(r.relations) && r.relations.length > 0);
      const seasonResults = topWithRelations
        ? await fetchSeasonsByRelations(topWithRelations.relations)
        : await fetchRelatedSeasons(baseName, results);
      
      if (seasonResults.length > 0) {
        // Merge and deduplicate (mal_id OR AniList identity — NULL-mal rows
        // carry no mal_id, so the season heuristic would otherwise re-add
        // the very row the main search already returned)
        const existingIds = new Set(results.map(r => r.mal_id).filter(Boolean));
        const existingAlis = new Set(results.map(r => r.anilist_id || r.anilistId).filter(Boolean));
        const newSeasons = seasonResults.filter(r =>
          !existingIds.has(r.mal_id) && !(r.anilist_id && existingAlis.has(r.anilist_id)));
        
        if (newSeasons.length > 0) {
          console.log(`[Season] Found ${newSeasons.length} additional seasons for "${baseName}"`);
          
          // Combine all results
          const allResults = [...results, ...newSeasons];
          
          // Sort by year (oldest first, unknown/0 years pushed LAST instead of first -
          // most Specials/OVAs have year:0 from incomplete scrapes, and sorting them as
          // if year 0 were "oldest" was shoving junk-year entries ahead of the real main
          // series/seasons, which then got cut off by the top-10 slice in fetchSuggestions).
          // Ties (same year, or both unknown) break by type so the main TV series bubbles
          // above OVAs/Specials/Movies sharing that year.
          const TYPE_RANK = { TV: 0, ONA: 1, Movie: 2, OVA: 3, Special: 4, Music: 5 };
          allResults.sort((a, b) => {
            const yearA = a.year > 0 ? a.year : Infinity;
            const yearB = b.year > 0 ? b.year : Infinity;
            if (yearA !== yearB) return yearA - yearB;

            const typeRankA = TYPE_RANK[a.meta?.split(' · ')[0]] ?? TYPE_RANK[a.type] ?? 9;
            const typeRankB = TYPE_RANK[b.meta?.split(' · ')[0]] ?? TYPE_RANK[b.type] ?? 9;
            if (typeRankA !== typeRankB) return typeRankA - typeRankB;

            // Same year and type? Use title-based season ordering
            const orderA = getSeasonOrder(a.title || '', a.year || 0);
            const orderB = getSeasonOrder(b.title || '', b.year || 0);
            return orderA - orderB;
          });
          
          console.log(`[Season] Total ${allResults.length} results, sorted oldest→newest`);
          return allResults;
        }
      }
    } catch (err) {
      console.warn('[Season] Could not fetch related seasons:', err.message);
    }
    
    return results;
  }
  
  /**
   * Fetch related entries using real AniList relation edges stored on the row
   * (relations: [{mal_id, relation_type, title}, ...], populated by the pipeline).
   * Exact by construction - no title guessing, no false negatives from wording differences.
   */
  async function fetchSeasonsByRelations(relations) {
    const RELEVANT_TYPES = new Set(['SEQUEL', 'PREQUEL', 'PARENT', 'SIDE_STORY', 'ALTERNATIVE']);
    // Defense in depth: accept both raw relations shapes (pipeline object or
    // flat array) in case a caller passes an un-normalized payload.
    relations = flattenRelations(relations) || [];
    const relatedIds = [...new Set(
      relations
        .filter(r => r && r.mal_id && RELEVANT_TYPES.has((r.relation_type || '').toUpperCase()))
        .map(r => r.mal_id)
    )];
    if (relatedIds.length === 0) return [];

    // ── Try 1: ruri batch lookup (edge-cached jikan-v4 over anime_data) ──
    // Results are reordered to match the relations order so sequel/prequel
    // chains read top-down; the old RPC returned rows in arbitrary DB order.
    try {
      const items = await ruriFetch(`/s-mal/anime?mal_ids=${encodeURIComponent(relatedIds.slice(0, 25).join(','))}&limit=25`);
      if (Array.isArray(items) && items.length > 0) {
        const byId = new Map(items.map(it => [it.mal_id, it]));
        return relatedIds
          .map(id => byId.get(id))
          .filter(Boolean)
          .map(mapRuriSeasonCard);
      }
    } catch (e) {
      console.warn('[Season] ruri relations lookup failed:', e.message);
    }

    // ── Try 2 (fallback, unchanged): get_anime_data_by_mal_ids RPC ──
    try {
      const { data, error } = await callSearchRPC('get_anime_data_by_mal_ids', { p_mal_ids: relatedIds });
      if (error || !data) return [];
      return data.map(item => ({
        poster: item.large_image_url_jpg || item.image_url_jpg || '',
        title: item.english_title || item.default_title || 'Unknown Title',
        original: [item.japanese_title, item.romanji_title].filter(Boolean).join(' / ') || '',
        meta: [item.type, item.year, item.episodes ? `${item.episodes} eps` : null].filter(Boolean).join(' · '),
        score: item.score ? `★ ${item.score}` : null,
        genres: parseGenres(item.genres),
        certification: shortCertification(item.rating),
        mal_id: item.mal_id,
        anilist_id: item.anilist_id ?? null,
        source: 'db',
        year: item.year,
        episodes: item.episodes,
        status: item.status
      }));
    } catch (e) {
      console.warn('[Season] relations lookup failed:', e.message);
      return [];
    }
  }

  /**
   * Fetch related seasons for a base anime name (fallback heuristic when a row
   * has no `relations` data yet - searches DB by base-title prefix)
   */
  async function fetchRelatedSeasons(baseName, existingResults) {
    // Previously this guessed up to 8 literal suffixes ("X Season 2", "X 2nd Season", "X S2"...)
    // and ran a SEPARATE Supabase query for each guess (up to 16 DB round trips per search,
    // the main source of DB load) - and still missed any season titled differently than the
    // guess (e.g. "Shippuuden" vs "Shippuden", "Final Season Part 2"). Instead, run ONE query
    // that finds every row whose title starts with the base franchise name - Postgres does the
    // matching via the existing btree text_pattern_ops indexes, so this is both cheaper and
    // catches every season/movie/OVA regardless of exact suffix wording.
    try {
      const safeBase = sanitizeSearchQuery(baseName);
      if (!safeBase) return [];

      // ── Try 1: ruri prefix search ordered by year (edge-cached) ──
      // match=prefix anchors the pattern exactly like the old RPC's
      // p_match_mode:'prefix' instead of ruri's default contains mode.
      try {
        const items = await ruriFetch(`/s-mal/anime?q=${encodeURIComponent(safeBase)}&match=prefix&order_by=year&sort=asc&limit=20`);
        if (Array.isArray(items) && items.length > 0) return items.map(mapRuriSeasonCard);
      } catch (e) {
        console.warn('[Season] ruri related-seasons query failed:', e.message);
      }

      // ── Try 2 (fallback, unchanged): prefix RPC via the edge proxy ──
      const { data, error } = await callSearchRPC('search_anime_data', {
        p_query: safeBase,
        p_match_mode: 'prefix',
        p_order_by: 'year_asc',
        p_limit: 20
      });
      if (error || !data) return [];
      return data.map(item => ({
        poster: item.large_image_url_jpg || item.image_url_jpg || '',
        title: item.english_title || item.default_title || 'Unknown Title',
        original: [item.japanese_title, item.romanji_title].filter(Boolean).join(' / ') || '',
        meta: [item.type, item.year, item.episodes ? `${item.episodes} eps` : null].filter(Boolean).join(' · '),
        score: item.score ? `★ ${item.score}` : null,
        genres: parseGenres(item.genres),
        certification: shortCertification(item.rating),
        mal_id: item.mal_id,
        anilist_id: item.anilist_id ?? null,
        source: 'db',
        year: item.year,
        episodes: item.episodes,
        status: item.status
      }));
    } catch (e) {
      console.warn('[Season] related-seasons query failed:', e.message);
      return [];
    }
  }

  /* ═══════════════════════════════════════════════════════════
     ANIME SEARCH WITH TIMING FALLBACK CHAIN
     Priority: Supabase DB (20ms) → Jikan API (15ms) → AniList GraphQL
     
     TIMING-BASED FALLBACK LOGIC:
     - Primary: DB must respond within 20ms, otherwise trigger fallback
     - Fallback #1: Jikan must respond within 15ms of starting, else next fallback
     - Fallback #2: AniList as final safety net
     
     Uses Promise.race() for timeout-based source switching.
     Includes rate limiting & caching for API protection.
  ═══════════════════════════════════════════════════════════ */
  
  // Rate limiting: cache results + enforce minimum delay between API calls
  const animeSearchCache = new Map();
  let lastApiCallTime = 0;
  const MIN_API_DELAY = 800; // ms between API calls (rate limiting)
  const CACHE_TTL = 5 * 60 * 1000; // 5 minutes cache
  
  // ⏱️ TIMING FALLBACK CONSTANTS (in milliseconds) - REALISTIC VALUES
  const DB_TIMEOUT_MS = 1200;      // Max wait for anime_data before trying anikoto_data
  const ANIKOTO_TIMEOUT_MS = 1200; // Max wait for anikoto_data before trying AniList
  const ANILIST_TIMEOUT_MS = 2000; // Max wait for AniList before trying Jikan
  // t155: raised 2500 → 9000. The self-hosted jikan search scrapes MAL upstream
  // on Render (~6-7s even warm), so 2500ms guaranteed the last-resort tier
  // timed out on EVERY query — the UI could never show a single jikan card.
  // 9000 sits just above searchAnimeFromJikan's own 8s AbortSignal so the
  // inner abort always fires first (deterministic settle). Only reached when
  // ruri + both Supabase tiers + AniList all underdeliver/fail.
  const JIKAN_TIMEOUT_MS = 9000;   // Max wait for Jikan (last resort, public API)
  
  // API endpoints
  const JIKAN_API_BASE = '/api/jikan/search/anime';
  
  /**
   * Race a promise against a timeout
   * @param {Promise} promise - The promise to race
   * @param {number} ms - Timeout in milliseconds
   * @param {string} sourceName - Name for logging
   * @returns {Promise} Resolves with {result, timedOut, source}
   */
  function withTimeout(promise, ms, sourceName) {
    return Promise.race([
      promise.then(result => ({ result, timedOut: false, source: sourceName })),
      new Promise(resolve => 
        setTimeout(() => resolve({ result: null, timedOut: true, source: sourceName }), ms)
      )
    ]);
  }
  
  /**
   * Anime search fallback chain (in priority order):
   *   1. ruri (Cloudflare Worker)  — primary, jikan-v4 API over BOTH Supabase
   *      DBs (anime_data + anikoto_data) with edge caching; s-mal first,
   *      anikoto fills in when s-mal has < 3 hits
   *   2. Supabase anime_data via supabase-search-proxy — first fallback, same
   *      table ruri's s-mal profile reads (runs only when ruri fails or
   *      underdelivers)
   *   3. Supabase anikoto_data — second fallback (skipped when ruri already
   *      served the anikoto tier), fills gaps anime_data is missing
   *   4. AniList GraphQL       — external, broad coverage
   *   5. Jikan API             — external, last resort (slowest / most rate-limit sensitive)
   * Each tier only runs if the previous tier didn't already return >= 3 results,
   * so a healthy ruri answers from the edge and neither Supabase nor the
   * external APIs get hit at all — important for staying fast and not
   * overloading anything at high traffic.
   */
  // t154 — persistent search mirror (localStorage): survives reloads and
  // serves stale results when the whole chain is down (e.g. a Supabase
  // outage killing the ruri + anime_data + anikoto_data tiers at once).
  const SEARCH_SWR_TTL = 60 * 60 * 1000;        // fresh window: 1h
  const SEARCH_STALE_MAX = 24 * 60 * 60 * 1000; // stale-if-error window: 24h

  function searchSwrKey(cacheKey) { return `search:swr:${cacheKey}`; }

  function rememberSearch(cacheKey, results) {
    animeSearchCache.set(cacheKey, { results, timestamp: Date.now() });
    try {
      if (Array.isArray(results) && results.length) {
        localStorage.setItem(searchSwrKey(cacheKey),
          JSON.stringify({ at: Date.now(), results: results.slice(0, 30) }));
      }
    } catch (e) { /* quota exceeded — best effort */ }
  }

  function recallSearch(cacheKey) {
    try {
      const raw = localStorage.getItem(searchSwrKey(cacheKey));
      if (!raw) return null;
      const box = JSON.parse(raw);
      if (!box || !Array.isArray(box.results)) return null;
      const age = Date.now() - (box.at || 0);
      if (age > SEARCH_STALE_MAX) { localStorage.removeItem(searchSwrKey(cacheKey)); return null; }
      return { results: box.results, stale: age > SEARCH_SWR_TTL };
    } catch (e) { return null; }
  }

  async function fetchAnimeWithFallbacks(q) {
    const cacheKey = `anime:${q}`;
    const overallStart = performance.now();
    
    // Check cache first (memory 5-min, then the persistent localStorage mirror)
    if (animeSearchCache.has(cacheKey)) {
      const cached = animeSearchCache.get(cacheKey);
      if (Date.now() - cached.timestamp < CACHE_TTL) {
        console.log(`[Search] Cache hit for "${q}"`);
        return cached.results;
      }
      animeSearchCache.delete(cacheKey);
    }
    // t154 — persistent layer: a fresh localStorage copy answers instantly
    // after reloads (survives page unload); a stale copy rides along as a
    // stale-if-error fallback in case every tier fails below.
    let staleSearchCopy = null;
    {
      const persistent = recallSearch(cacheKey);
      if (persistent) {
        if (!persistent.stale) {
          console.log(`[Search] localStorage hit for "${q}"`);
          return persistent.results;
        }
        staleSearchCopy = persistent.results;
      }
    }
    
    // NOTE: the shared MIN_API_DELAY throttle used to run here, before even hitting our
    // own Supabase DB. That's needless latency on every keystroke - Supabase reads aren't
    // externally rate-limited like Jikan/AniList are, so the DB and anikoto tiers now run
    // immediately. The delay is applied later, only in front of the AniList/Jikan tiers
    // that actually need it.
    let results = [];
    
    // ── SOURCE 0: RURI (primary — jikan-v4 API serving both DBs from the edge) ──
    console.log(`[Search] Starting ruri search for "${q}" (timeout: ${RURI_TIMEOUT_MS}ms)`);
    const ruriStart = performance.now();
    
    const ruriResult = await withTimeout(
      ruriSearch(q).catch(err => {
        console.warn(`[Search] ruri error: ${err.message}`);
        return null;
      }),
      RURI_TIMEOUT_MS,
      'ruri'
    );
    
    let ruriServedAnikoto = false;
    if (!ruriResult.timedOut && ruriResult.result && ruriResult.result.items && ruriResult.result.items.length > 0) {
      results = ruriResult.result.items;
      ruriServedAnikoto = ruriResult.result.servedAnikoto;
      const ruriElapsed = (performance.now() - ruriStart).toFixed(0);
      console.log(`[Search] ✅ ruri returned ${results.length} results in ${ruriElapsed}ms (s-mal:${ruriResult.result.servedSMal} anikoto:${ruriServedAnikoto})`);
      
      if (results.length >= 3) {
        rememberSearch(cacheKey, results);
        console.log(`[Search] ✅ Sufficient results from ruri (${results.length}), returning early [${(performance.now() - overallStart).toFixed(0)}ms total]`);
        return results;
      }
    } else if (ruriResult.timedOut) {
      console.log(`[Search] ⏰ ruri timed out after ${RURI_TIMEOUT_MS}ms, falling back to supabase-search-proxy...`);
    } else {
      console.log(`[Search] ⚠️ ruri returned 0/unusable results, falling back to supabase-search-proxy...`);
    }
    
    // ── SOURCE 1: SUPABASE anime_data via edge proxy (Fallback #1 — unchanged) ──
    console.log(`[Search] Starting anime_data search for "${q}" (timeout: ${DB_TIMEOUT_MS}ms)`);
    const dbStart = performance.now();
    
    const dbResult = await withTimeout(
      searchAnimeFromDB(q).catch(err => {
        console.warn(`[Search] anime_data error: ${err.message}`);
        return [];
      }),
      DB_TIMEOUT_MS,
      'anime_data'
    );
    
    const dbElapsed = (performance.now() - dbStart).toFixed(0);
    
    if (!dbResult.timedOut && dbResult.result && dbResult.result.length > 0) {
      // ruri may already have produced partial results - dedupe-append so the
      // proxy path only tops up what ruri missed (keeps ruri as primary).
      const dbExistingIds = new Set(results.map(r => r.mal_id).filter(Boolean));
      const dbExistingAlis = new Set(results.map(r => r.anilist_id || r.anilistId).filter(Boolean));
      const dbNewResults = dbResult.result.filter(r =>
        !(r.mal_id && dbExistingIds.has(r.mal_id)) && !(r.anilist_id && dbExistingAlis.has(r.anilist_id)));
      results = [...results, ...dbNewResults];
      console.log(`[Search] ✅ anime_data returned ${dbResult.result.length} results (${dbNewResults.length} new) in ${dbElapsed}ms`);
      
      if (results.length >= 3) {
        rememberSearch(cacheKey, results);
        console.log(`[Search] ✅ Sufficient results from anime_data (${results.length}), returning early [${(performance.now() - overallStart).toFixed(0)}ms total]`);
        return results;
      }
    } else if (dbResult.timedOut) {
      console.log(`[Search] ⏰ anime_data timed out after ${DB_TIMEOUT_MS}ms, trying anikoto_data...`);
    } else {
      console.log(`[Search] ⚠️ anime_data returned 0 results in ${dbElapsed}ms, trying anikoto_data...`);
    }
    
    // ── SOURCE 2: SUPABASE anikoto_data (Fallback #2) ──
    // Tier skipped when ruri already served the anikoto profile for this
    // query - the RPC would return the same rows and entries without a
    // mal_id can't be deduped, so re-running it would only add duplicates.
    if (ruriServedAnikoto) console.log(`[Search] ↩️ anikoto_data already served by ruri, skipping RPC tier`);
    const anikotoStart = performance.now();
    
    const anikotoResult = ruriServedAnikoto
      ? { timedOut: false, result: [] }
      : await withTimeout(
          searchAnimeFromAnikoto(q).catch(err => {
            console.warn(`[Search] anikoto_data error: ${err.message}`);
            return [];
          }),
          ANIKOTO_TIMEOUT_MS,
          'anikoto_data'
        );
    
    const anikotoElapsed = (performance.now() - anikotoStart).toFixed(0);
    
    if (!anikotoResult.timedOut && anikotoResult.result && anikotoResult.result.length > 0) {
      // Dedupe against anime_data results by mal_id OR AniList identity
      // (NULL-mal backfilled rows, e.g. Soul Land S6-8, collide by anilist_id
      // even though they carry no mal_id).
      const existingIds = new Set(results.map(r => r.mal_id).filter(Boolean));
      const existingAlis = new Set(results.map(r => r.anilist_id || r.anilistId).filter(Boolean).map(String));
      const newResults = anikotoResult.result.filter(r => {
        if (r.mal_id && existingIds.has(r.mal_id)) return false;
        if (r.anilist_id && existingAlis.has(String(r.anilist_id))) return false;
        return true;
      });
      results = [...results, ...newResults];
      console.log(`[Search] ✅ anikoto_data returned ${anikotoResult.result.length} results (${newResults.length} new) in ${anikotoElapsed}ms`);
      
      if (results.length >= 3) {
        rememberSearch(cacheKey, results);
        console.log(`[Search] ✅ Sufficient results from anime_data+anikoto_data (${results.length}), returning [${(performance.now() - overallStart).toFixed(0)}ms total]`);
        return results;
      }
    } else if (anikotoResult.timedOut) {
      console.log(`[Search] ⏰ anikoto_data timed out after ${ANIKOTO_TIMEOUT_MS}ms, trying AniList...`);
    } else {
      console.log(`[Search] ⚠️ anikoto_data returned 0 results${ruriServedAnikoto ? ' (tier served by ruri)' : ''} in ${anikotoElapsed}ms, trying AniList...`);
    }
    
    // ── SOURCE 3: ANILIST GRAPHQL (Fallback #3) ──
    // Rate limit only applies from here on - this is the first tier hitting an external API.
    const nowBeforeExternal = Date.now();
    const timeSinceLastCall = nowBeforeExternal - lastApiCallTime;
    if (timeSinceLastCall < MIN_API_DELAY) {
      await new Promise(resolve => setTimeout(resolve, MIN_API_DELAY - timeSinceLastCall));
    }
    lastApiCallTime = Date.now();

    console.log(`[Search] Starting AniList search for "${q}" (timeout: ${ANILIST_TIMEOUT_MS}ms)`);
    const anilistStart = performance.now();
    
    const anilistResult = await withTimeout(
      searchAnimeFromAniList(q).catch(err => {
        console.warn(`[Search] AniList error: ${err.message}`);
        return [];
      }),
      ANILIST_TIMEOUT_MS,
      'AniList'
    );
    
    const anilistElapsed = (performance.now() - anilistStart).toFixed(0);
    
    if (!anilistResult.timedOut && anilistResult.result && anilistResult.result.length > 0) {
      const existingIds = new Set(results.map(r => r.mal_id || r.anilistId || r.anilist_id).filter(Boolean));
      const newResults = anilistResult.result.filter(r => !existingIds.has(r.anilistId) && !existingIds.has(r.mal_id));
      results = [...results, ...newResults];
      console.log(`[Search] ✅ AniList returned ${anilistResult.result.length} results (${newResults.length} new) in ${anilistElapsed}ms`);
      
      if (results.length >= 3) {
        rememberSearch(cacheKey, results);
        console.log(`[Search] ✅ Sufficient results (${results.length}), returning [${(performance.now() - overallStart).toFixed(0)}ms total]`);
        return results;
      }
    } else if (anilistResult.timedOut) {
      console.log(`[Search] ⏰ AniList timed out after ${ANILIST_TIMEOUT_MS}ms, trying Jikan...`);
    } else {
      console.log(`[Search] ⚠️ AniList returned 0 results in ${anilistElapsed}ms, trying Jikan...`);
    }
    
    // ── SOURCE 4: JIKAN API (Final fallback — public API, slowest) ──
    console.log(`[Search] Starting Jikan search for "${q}" (timeout: ${JIKAN_TIMEOUT_MS}ms)`);
    const jikanStart = performance.now();
    
    const jikanResult = await withTimeout(
      searchAnimeFromJikan(q).catch(err => {
        console.warn(`[Search] Jikan error: ${err.message}`);
        return [];
      }),
      JIKAN_TIMEOUT_MS,
      'Jikan'
    );
    
    const jikanElapsed = (performance.now() - jikanStart).toFixed(0);
    
    if (!jikanResult.timedOut && jikanResult.result && jikanResult.result.length > 0) {
      const existingIds = new Set(results.map(r => r.mal_id).filter(Boolean));
      const newResults = jikanResult.result.filter(r => !existingIds.has(r.mal_id));
      results = [...results, ...newResults];
      console.log(`[Search] ✅ Jikan returned ${jikanResult.result.length} results (${newResults.length} new) in ${jikanElapsed}ms`);
    } else if (jikanResult.timedOut) {
      console.log(`[Search] ⏰ Jikan timed out after ${JIKAN_TIMEOUT_MS}ms`);
    } else {
      console.log(`[Search] ⚠️ Jikan returned 0 results in ${jikanElapsed}ms`);
    }
    
    // Cache final results (even if empty - avoids repeated slow queries)
    const totalElapsed = (performance.now() - overallStart).toFixed(0);
    // t154 — when every tier died (e.g. a Supabase outage taking ruri + both
    // Supabase tiers with it) and even the external APIs failed, serve the
    // stale localStorage copy instead of an empty page.
    if ((!results || !results.length) && staleSearchCopy) {
      console.log(`[Search] 🏁 all tiers failed — serving stale localStorage copy [${totalElapsed}ms total]`);
      return staleSearchCopy;
    }
    rememberSearch(cacheKey, results);
    console.log(`[Search] 🏁 Final: ${results.length} results from all sources [${totalElapsed}ms total]`);
    
    return results;
  }

  /* ── SOURCE 0: RURI (primary — one edge API over anime_data + anikoto_data) ──
     Serves the same two Supabase tables the fallback chain uses, but from
     Cloudflare's edge with a 5-minute cache per query. Semantics mirror the
     fallback tiers so primary and fallback agree: anime_data (/s-mal) first,
     anikoto (/anikoto) only fills in when s-mal has fewer than 3 hits, results
     deduped by mal_id. Both profiles are fetched in parallel (see ruriSearch).
     Any failure (timeout / 5xx / bad payload / network)
     throws -> fetchAnimeWithFallbacks falls through to the untouched proxy
     chain below. */

  const ruriSearchCache = new Map();
  const RURI_CACHE_TTL = 3 * 60 * 1000; // same as DB_CACHE_TTL

  async function ruriFetch(pathAndQuery, timeoutMs = RURI_TIMEOUT_MS) {
    const res = await fetch(`${RURI_URL}${pathAndQuery}`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(timeoutMs)
    });
    if (!res.ok) throw new Error(`ruri HTTP ${res.status}`);
    const json = await res.json();
    if (!json || !Array.isArray(json.data)) throw new Error('ruri bad payload');
    return json.data;
  }

  // The relations column stores two shapes in the wild:
  //   - {primary: {seasons: {...}, relations: [{mal_id, relation_type, title, ...}]}}
  //     (pipeline-written rows - ALL current rows use this shape)
  //   - flat arrays [{mal_id, relation_type, title}] (the shape
  //     fetchSeasonsByRelations was written against)
  // Because every row uses the nested object shape, the Array.isArray() check
  // in fetchSeasonsByRelations never matched and relations-based season
  // grouping silently never ran - every lookup fell to the prefix heuristic.
  // Normalizing both shapes here fixes that for the ruri AND the RPC path.
  function flattenRelations(relations) {
    if (Array.isArray(relations)) return relations.filter(r => r && r.mal_id);
    const arr = relations && typeof relations === 'object' ? relations.primary?.relations : null;
    if (Array.isArray(arr)) {
      return arr
        .filter(r => r && r.mal_id)
        .map(r => ({ mal_id: r.mal_id, relation_type: r.relation_type || r.relation || '', title: r.title || '' }));
    }
    return null;
  }

  // ruri s-mal list item -> the db-source shape searchAnimeFromDB produces,
  // so everything downstream (season grouping, rendering, dedupe) is agnostic
  // of which source served the row.
  function mapRuriSMalItem(item) {
    const romanji = (item.titles || []).find(t => t.type === 'Romanji');
    return {
      poster: item.images?.jpg?.large_image_url || item.images?.jpg?.image_url || '',
      title: item.title_english || item.title || 'Unknown Title',
      original: [item.title_japanese, romanji?.title].filter(Boolean).join(' / ') || '',
      meta: [
        item.type,
        (item.studios || []).map(s => s.name).filter(Boolean).join(', '),
        item.year,
        item.episodes ? `${item.episodes} eps` : null
      ].filter(Boolean).join(' · '),
      score: item.score ? `★ ${item.score}` : null,
      mal_id: item.mal_id,
      anilist_id: item.anilist_id ?? null,
      source: 'db',
      year: item.year,
      episodes: item.episodes,
      status: item.status,
      genres: (item.genres || []).map(g => g.name).filter(Boolean),
      certification: shortCertification(item.rating),
      relations: flattenRelations(item.relations)
    };
  }

  // Card shape used by the related-seasons helpers (no studio in meta there).
  function mapRuriSeasonCard(item) {
    const romanji = (item.titles || []).find(t => t.type === 'Romanji');
    return {
      poster: item.images?.jpg?.large_image_url || item.images?.jpg?.image_url || '',
      title: item.title_english || item.title || 'Unknown Title',
      original: [item.title_japanese, romanji?.title].filter(Boolean).join(' / ') || '',
      meta: [item.type, item.year, item.episodes ? `${item.episodes} eps` : null].filter(Boolean).join(' · '),
      score: item.score ? `★ ${item.score}` : null,
      genres: (item.genres || []).map(g => g.name).filter(Boolean),
      certification: shortCertification(item.rating),
      mal_id: item.mal_id,
      anilist_id: item.anilist_id ?? null,
      source: 'db',
      year: item.year,
      episodes: item.episodes,
      status: item.status
    };
  }

  // ruri anikoto list item -> the anikoto-source shape searchAnimeFromAnikoto
  // produces (mal_id only when it's a real number so the UI can fall back to
  // an anikoto-{id} link).
  function mapRuriAnikotoItem(item) {
    const parsedMalId = item.mal_id && /^\d+$/.test(String(item.mal_id).trim())
      ? parseInt(item.mal_id, 10)
      : null;
    const synonym = (item.titles || []).find(t => t.type === 'Synonym');
    // t155: exact s-mal card shape — ruri's mapAnikoto already emits
    // v4-style studios/genres [{name}] + short rating from anikoto_data
    // jsonb, the old mapper just ignored them (cards showed "TV · 2023 ·
    // 12 eps · Finished Airing", no pills, no cert).
    return {
      poster: item.images?.jpg?.large_image_url || '',
      title: item.title || 'Unknown Title',
      original: [
        item.title_japanese,
        synonym && synonym.title !== item.title ? synonym.title : null
      ].filter(Boolean).join(' / ') || '',
      meta: buildSuggestionMeta(
        item.type,
        (item.studios || []).map(s => s.name).filter(Boolean),
        item.year,
        item.episodes
      ),
      score: item.score ? `★ ${item.score}` : null,
      mal_id: parsedMalId,
      anilist_id: item.anilist_id ?? null,
      anikoto_id: item.anikoto_id,
      slug: item.slug || null,
      source: 'anikoto',
      year: item.year,
      episodes: item.episodes,
      status: item.status,
      genres: (item.genres || []).map(g => g.name).filter(Boolean),
      certification: shortCertification(item.rating)
    };
  }

  /**
   * ruri search: /s-mal (anime_data) and /anikoto fire IN PARALLEL via
   * Promise.allSettled and the merge is s-mal-first - anikoto only fills in
   * when the s-mal side has fewer than 3 hits, mirroring the tier semantics
   * of fetchAnimeWithFallbacks. (Both profiles always FIRE - the responses
   * are edge-cached and cheap; only the MERGE applies the < 3 tier rule.)
   * Racing the profiles caps the wait at the slowest single profile instead
   * of their sequential sum, so a slow-but-alive s-mal (cold edge cache
   * ~1.1s + user RTT) can no longer overflow the outer ruri budget and get
   * discarded while anikoto-only results slip in through the gap.
   * Returns { items, servedSMal, servedAnikoto }; never throws for a
   * single-profile failure (a partial ruri win is still used), only a total
   * failure surfaces as empty items.
   */
  async function ruriSearch(q) {
    const cacheKey = `ruri:${q}`;
    if (ruriSearchCache.has(cacheKey)) {
      const cached = ruriSearchCache.get(cacheKey);
      if (Date.now() - cached.timestamp < RURI_CACHE_TTL) {
        console.log(`[Ruri Search] Cache hit for:`, q);
        return cached.value;
      }
      ruriSearchCache.delete(cacheKey);
    }

    const safeQ = sanitizeSearchQuery(q);
    if (!safeQ) return { items: [], servedSMal: false, servedAnikoto: false };

    const enc = encodeURIComponent;
    let servedSMal = false, servedAnikoto = false;
    let items = [];

    const [smalRes, anikotoRes] = await Promise.allSettled([
      ruriFetch(`/s-mal/anime?q=${enc(safeQ)}&order_by=score&sort=desc&limit=${RURI_LIMIT}`, RURI_SMAL_TIMEOUT_MS),
      ruriFetch(`/anikoto/anime?q=${enc(safeQ)}&order_by=score&sort=desc&limit=${RURI_LIMIT}`, RURI_ANIKOTO_TIMEOUT_MS)
    ]);

    if (smalRes.status === 'fulfilled') {
      items = smalRes.value.map(mapRuriSMalItem);
      servedSMal = true;
    } else {
      console.warn(`[Ruri Search] s-mal failed (${smalRes.reason?.message || smalRes.reason})`);
    }

    // Tier semantics preserved: anikoto only fills in when the s-mal side has
    // fewer than 3 hits. Dedupe against s-mal results by mal_id OR AniList
    // identity - anime_data rows that carry only an anilist_id (no MAL entry
    // exists, e.g. Soul Land S6-8) would otherwise render TWICE for the same
    // anime: once as the s-mal card and once as the anikoto card.
    if (items.length < 3) {
      if (anikotoRes.status === 'fulfilled') {
        const anikoto = anikotoRes.value.map(mapRuriAnikotoItem);
        servedAnikoto = true;
        const existingIds = new Set(items.map(r => r.mal_id).filter(Boolean));
        const existingAlis = new Set(
          items.map(r => r.anilist_id ?? r.anilistId).filter(v => v !== null && v !== undefined && v !== '').map(String)
        );
        items = [...items, ...anikoto.filter(r => {
          if (r.mal_id && existingIds.has(r.mal_id)) return false;
          if (r.anilist_id && existingAlis.has(String(r.anilist_id))) return false;
          return true;
        })];
      } else {
        console.warn(`[Ruri Search] anikoto failed (${anikotoRes.reason?.message || anikotoRes.reason})`);
      }
    }

    const value = { items, servedSMal, servedAnikoto };
    ruriSearchCache.set(cacheKey, { value, timestamp: Date.now() });
    return value;
  }

  /* ── FALLBACK #1: SUPABASE DB SEARCH via supabase-search-proxy (OPTIMIZED) ──
     Runs only when ruri failed or returned fewer than 3 results. */
  // Performance optimizations:
  // 1. Prefix match first (uses index) → faster than contains
  // 2. Minimal field selection → less data transfer
  // 3. Lower limit initially → faster response
  // 4. Two-phase query: exact/prefix → contains fallback
  
  // In-memory cache for DB results (separate from API cache)
  const dbSearchCache = new Map();
  const DB_CACHE_TTL = 3 * 60 * 1000; // 3 min DB cache

  // PostgREST's .or() filter syntax reserves `,` `(` `)` as structural characters, and
  // ILIKE reserves `%` `_` as wildcards. Left un-escaped, a query containing any of these
  // (e.g. a title with a comma) breaks the filter server-side -> PostgREST error -> caught
  // -> empty array returned -> shows as "not found" even though the row exists.
  function sanitizeSearchQuery(q) {
    return q
      .replace(/[%_]/g, '\\$&')   // escape ILIKE wildcards so literal % / _ match literally
      .replace(/[,()]/g, ' ')     // these break the or() filter grammar itself - drop them
      .replace(/\s{2,}/g, ' ')
      .trim();
  }

  // genres is stored as a plain comma-separated string (e.g. "Action, Adventure, Fantasy")
  // genres is inconsistent across rows: some store a plain comma-separated string
  // ("Action, Adventure, Fantasy"), others store a JSON array double-encoded as a string
  // ('"[\"Action\",\"Martial Arts\"]"') - the same messy pattern parseStudio() already
  // handles for the studios column. Unwrap/parse JSON when present, else split on commas.
  function parseGenres(genres) {
    if (!genres || typeof genres !== 'string') return [];
    let trimmed = genres.trim();
    // Strip one layer of wrapping quotes some rows have around the whole JSON string
    if (trimmed.startsWith('"') && trimmed.endsWith('"') && trimmed.length > 1) {
      trimmed = trimmed.slice(1, -1);
    }
    if (trimmed.startsWith('[')) {
      try {
        const parsed = JSON.parse(trimmed);
        if (Array.isArray(parsed)) {
          return parsed.map(g => (typeof g === 'string' ? g.trim() : String(g))).filter(Boolean);
        }
      } catch (e) {
        // Double-escaped JSON (backslashes survived a layer of unescaping) - unescape and retry once
        try {
          const parsed = JSON.parse(trimmed.replace(/\\"/g, '"'));
          if (Array.isArray(parsed)) {
            return parsed.map(g => (typeof g === 'string' ? g.trim() : String(g))).filter(Boolean);
          }
        } catch (e2) {
          // Fall through to plain-string handling below
        }
      }
    }
    return trimmed.split(',').map(g => g.trim().replace(/^["\[]+|["\]]+$/g, '')).filter(Boolean);
  }

  // rating column stores full MAL certification text ("PG-13 - Teens 13 or older",
  // "R - 17+ (violence & profanity)"). Show just the short code.
  function shortCertification(rating) {
    if (!rating || typeof rating !== 'string') return '';
    const trimmed = rating.trim();
    if (!trimmed || trimmed === 'None' || trimmed === 'N/A') return '';
    return trimmed.split(' - ')[0].trim();
  }

  // ── t155: unified suggestion-card shape ──
  // Every anime source (s-mal db, anikoto, anilist, self-hosted jikan) now emits
  // the SAME card fields so the suggestion dropdown looks identical no matter
  // which tier served the row — matching the s-mal card exactly:
  //   meta    = "TV · Madhouse · 2023 · 28 eps"   (type proper-cased, studios, year, eps)
  //   score   = "★ 9.3"                            (AniList's 100-pt % normalized to 10-pt)
  //   genres  = [..]                               (genre pills, up to 4, CSS-trimmed)
  //   cert    = "PG-13"                            (certification chip when upstream has it)

  // Type label map mirrors ruri's s-mal profile typeMap so "tv"/"TV_SHORT"/
  // "MOVIE" from any source all render the same way s-mal renders them.
  const ANIME_TYPE_LABELS = {
    tv: 'TV', tv_short: 'TV', movie: 'Movie', ova: 'OVA', ona: 'ONA',
    special: 'Special', tv_special: 'TV Special', music: 'Music',
    cm: 'CM', pv: 'PV', unknown: 'Unknown',
  };
  function normAnimeType(t) {
    if (!t) return null;
    const key = String(t).toLowerCase().replace(/\s+/g, '_');
    return ANIME_TYPE_LABELS[key] || String(t);
  }

  // anikoto_data genre/studios jsonb arrives as a real array (jsonb) or a
  // (sometimes double-encoded) JSON string — mirrors ruri worker's jsonbToNameArr.
  function jsonbNameArr(v) {
    let a = v;
    if (typeof a === 'string') {
      try { a = JSON.parse(a); } catch (e) { /* leave */ }
      if (typeof a === 'string') { try { a = JSON.parse(a); } catch (e2) { return []; } }
    }
    if (!Array.isArray(a)) return [];
    return a.filter(Boolean)
      .map(x => (typeof x === 'string' ? x : String(x?.name ?? x)).trim())
      .filter(x => x && x.toLowerCase() !== 'unknown' && x.toLowerCase() !== 'null' && x.toLowerCase() !== 'none');
  }

  // s-mal-style meta line builder used by all four source mappers.
  // Missing pieces drop out via filter(Boolean) exactly like the s-mal mapper.
  function buildSuggestionMeta(type, studios, year, episodes) {
    return [
      normAnimeType(type),
      (studios || []).filter(Boolean).join(', ') || null,
      year || null,
      episodes ? `${episodes} eps` : null
    ].filter(Boolean).join(' · ');
  }

  async function searchAnimeFromDB(q) {
    const dbCacheKey = `db:${q}`;
    
    // Check DB-specific cache first
    if (dbSearchCache.has(dbCacheKey)) {
      const cached = dbSearchCache.get(dbCacheKey);
      if (Date.now() - cached.timestamp < DB_CACHE_TTL) {
        console.log(`[DB Search] Cache hit for:`, q);
        return cached.results;
      }
      dbSearchCache.delete(dbCacheKey);
    }
    
    const startTime = performance.now();
    const safeQ = sanitizeSearchQuery(q);
    if (!safeQ) return [];
    
    try {
      // Single round trip via the rate-limited edge proxy. `contains` mode
      // (ILIKE '%query%') already matches everything `prefix` mode
      // (ILIKE 'query%') would, so running both sequentially was just paying
      // for a second full browser -> Worker -> Supabase -> Worker -> browser
      // trip on every query that didn't get >=3 prefix hits (the common
      // case for mid-word/partial searches) - eating into DB_TIMEOUT_MS for
      // no correctness benefit. One contains call gives the same result set
      // in half the requests and half the latency.
      let { data, error } = await callSearchRPC('search_anime_data', {
        p_query: safeQ,
        p_match_mode: 'contains',
        p_order_by: 'score_desc',
        p_limit: 8
      });
      
      if (error) {
        console.warn('[DB Search] Query error:', error.message);
        return [];
      }
      
      if (!data || !data.length) {
        console.log(`[DB Search] No results for:`, q, `(${(performance.now() - startTime).toFixed(0)}ms)`);
        return [];
      }
      
      const elapsed = (performance.now() - startTime).toFixed(0);
      console.log(`[DB Search] Found ${data.length} results for:`, q, `(${elapsed}ms)`);
      
      // Helper: Parse studio field (might be JSON array or plain string)
      const parseStudio = (studio) => {
        if (!studio) return '';
        
        // If already a clean string (not JSON), return directly
        if (typeof studio === 'string') {
          const trimmed = studio.trim();
          // Not JSON format - return as-is
          if (!trimmed.startsWith('[') && !trimmed.startsWith('{')) {
            return trimmed;
          }
          
          // Try to parse JSON array
          try {
            const parsed = JSON.parse(trimmed);
            if (Array.isArray(parsed)) {
              return parsed.map(s => {
                if (s === null || s === undefined) return '';
                // Handle nested quoted strings like "\"Production I.G\""
                if (typeof s === 'string') {
                  const innerTrim = s.trim();
                  // Try parsing nested JSON strings
                  if ((innerTrim.startsWith('"') && innerTrim.endsWith('"')) || 
                      (innerTrim.startsWith("'") && innerTrim.endsWith("'"))) {
                    try {
                      const unescaped = JSON.parse(innerTrim);
                      return typeof unescaped === 'string' ? unescaped : String(unescaped);
                    } catch {
                      // Remove surrounding quotes manually
                      return innerTrim.slice(1, -1);
                    }
                  }
                  return s;
                }
                return String(s);
              }).filter(Boolean).join(', ');
            }
            // If parsed but not array, convert to string
            return String(parsed);
          } catch (e) {
            // If JSON parse fails, try to extract text from common patterns
            // Pattern: ["text"] or ["\"text\""]
            const match = trimmed.match(/"([^"\\]*(?:\\.[^"\\]*)*)"/g);
            if (match) {
              return match.map(m => {
                try { return JSON.parse(m); } catch { return m.replace(/^"|"$/g, ''); }
              }).join(', ');
            }
            return trimmed;
          }
        }
        
        // Handle non-string types
        if (Array.isArray(studio)) {
          return studio.filter(Boolean).map(s => String(s)).join(', ');
        }
        return String(studio);
      };

      const results = data.map(item => ({
        poster: item.large_image_url_jpg || item.image_url_jpg || '',
        title: item.english_title || item.default_title || 'Unknown Title',
        original: [item.japanese_title, item.romanji_title].filter(Boolean).join(' / ') || '',
        meta: [
          item.type,
          parseStudio(item.studios),
          item.year,
          item.episodes ? `${item.episodes} eps` : null
        ].filter(Boolean).join(' · '),
        score: item.score ? `★ ${item.score}` : null,
        mal_id: item.mal_id,
        anilist_id: item.anilist_id ?? null,
        source: 'db',
        year: item.year,
        episodes: item.episodes,
        status: item.status,
        genres: parseGenres(item.genres),
        certification: shortCertification(item.rating),
        relations: flattenRelations(item.relations)
      }));
      
      // Cache the results
      dbSearchCache.set(dbCacheKey, { results, timestamp: Date.now() });
      
      return results;
    } catch (err) {
      console.error('[DB Search] Failed:', err.message);
      return []; // Return empty array instead of throwing - allows fallback to work!
    }
  }

  /* ── FALLBACK #2: SUPABASE anikoto_data (fallback when anime_data has nothing) ──
     Uses the search_anikoto_fuzzy RPC (SQL function, trigram-indexed) instead
     of building .or()/ilike filters client-side — one indexed round trip,
     safe under very high request volume since Postgres does all the matching
     work via the trgm GIN indexes rather than the client shaping the query. */
  const anikotoSearchCache = new Map();
  const ANIKOTO_CACHE_TTL = 3 * 60 * 1000;

  async function searchAnimeFromAnikoto(q) {
    const cacheKey = `anikoto:${q}`;
    if (anikotoSearchCache.has(cacheKey)) {
      const cached = anikotoSearchCache.get(cacheKey);
      if (Date.now() - cached.timestamp < ANIKOTO_CACHE_TTL) {
        console.log(`[Anikoto Search] Cache hit for:`, q);
        return cached.results;
      }
      anikotoSearchCache.delete(cacheKey);
    }

    const startTime = performance.now();
    try {
      const { data, error } = await callSearchRPC('search_anikoto_fuzzy', {
        p_query: q,
        p_limit: 8
      });

      if (error) {
        console.warn('[Anikoto Search] RPC error:', error.message);
        return [];
      }
      if (!data || !data.length) {
        console.log(`[Anikoto Search] No results for:`, q, `(${(performance.now() - startTime).toFixed(0)}ms)`);
        return [];
      }

      console.log(`[Anikoto Search] Found ${data.length} results for:`, q, `(${(performance.now() - startTime).toFixed(0)}ms)`);

      const results = data.map(item => {
        // mal_id is stored as text in anikoto_data and can be null/empty for
        // some rows — only use it if it's genuinely a valid number, otherwise
        // leave it unset so the UI falls back to an anikoto-{id} link instead.
        const parsedMalId = item.mal_id && /^\d+$/.test(String(item.mal_id).trim())
          ? parseInt(item.mal_id, 10)
          : null;

        // t155: exact s-mal card shape. The RPC (extended t155) now also
        // returns native/rating/genre/studios; genre+studios jsonb arrive as
        // (sometimes double-encoded) JSON strings — jsonbNameArr unwraps both.
        return {
          poster: item.poster || '',
          title: item.title || 'Unknown Title',
          original: [
            item.native,
            item.alternative && item.alternative !== item.title ? item.alternative : null
          ].filter(Boolean).join(' / ') || '',
          meta: buildSuggestionMeta(
            item.anime_type,
            jsonbNameArr(item.studios),
            item.year,
            item.episodes
          ),
          score: item.score ? `★ ${item.score}` : null,
          mal_id: parsedMalId,
          anilist_id: item.anilist_id ?? null,
          anikoto_id: item.anikoto_id,
          slug: item.slug || null,
          source: 'anikoto',
          year: item.year,
          episodes: item.episodes,
          status: item.status,
          genres: jsonbNameArr(item.genre),
          certification: shortCertification(item.rating)
        };
      });

      anikotoSearchCache.set(cacheKey, { results, timestamp: Date.now() });
      return results;
    } catch (err) {
      console.error('[Anikoto Search] Failed:', err.message);
      return [];
    }
  }

  /* ── FALLBACK #4: JIKAN API SEARCH (last resort — public API, slowest & most
     rate-limit-sensitive of the sources) ── */
  async function searchAnimeFromJikan(q) {
    const response = await fetch(`${JIKAN_API_BASE}?q=${encodeURIComponent(q)}&page=1&limit=8&sfw=true`, {
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(8000)
    });
    
    if (!response.ok) throw new Error(`Jikan HTTP ${response.status}`);
    
    const json = await response.json();
    // t155: the self-hosted fork serves the LEGACY search shape (results[] with
    // flat image_url/rated/start_date, no studios/genres), while a real V4
    // upstream returns data[] with images/titles/studios/genres. The old code
    // read json.data only — every self-hosted jikan search silently produced
    // ZERO results and the tier never showed a single card. Handle both.
    const items = Array.isArray(json.data)
      ? json.data
      : (Array.isArray(json.results) ? json.results : []);

    return items.map(item => {
      const legacy = !item.images; // legacy rows have flat image_url, no images{jpg,webp}
      const year = legacy
        ? (item.start_date ? parseInt(String(item.start_date).slice(0, 4), 10) || null : null)
        : (item.year || item.season?.year || null);
      const studios = legacy
        ? []  // legacy search rows carry no studios (MAL search table has none)
        : (item.studios || []).map(s => s.name).filter(Boolean);
      const genres = legacy
        ? []
        : (item.genres || []).map(g => g.name).filter(Boolean);

      return {
        poster: legacy
          ? (item.image_url || '')
          : (item.images?.jpg?.large_image_url || item.images?.jpg?.image_url || ''),
        title: legacy
          ? (item.title || 'Unknown Title')
          : (item.title_english || item.title || 'Unknown Title'),
        original: legacy
          ? '' // legacy rows carry a single (romaji) title — nothing to add
          : ([item.title_japanese, item.title].filter((t, i, arr) => t && arr.indexOf(t) === i && t !== item.title_english).join(' / ') || ''),
        meta: buildSuggestionMeta(item.type, studios, year, item.episodes),
        score: item.score ? `★ ${item.score}` : null,
        genres,
        certification: shortCertification(legacy ? item.rated : item.rating),
        mal_id: item.mal_id,
        source: 'jikan',
        year,
        episodes: item.episodes,
        status: item.status
      };
    });
  }

  /* ── FALLBACK #3: ANILIST GRAPHQL SEARCH ── */
  async function searchAnimeFromAniList(q) {
    const query = `
      query ($search: String, $page: Int, $perPage: Int) {
        Page(page: $page, perPage: $perPage) {
          media(search: $search, type: ANIME, sort: SEARCH_MATCH) {
            id
            idMal
            title {
              romaji
              english
              native
            }
            coverImage {
              large
              medium
            }
            type
            format
            status
            episodes
            seasonYear
            averageScore
            genres
            studios(isMain: true) {
              nodes {
                name
              }
            }
          }
        }
      }
    `;
    
    const response = await fetch('https://graphql.anilist.co', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      },
      body: JSON.stringify({
        query,
        variables: { search: q, page: 1, perPage: 12 } // Fetch more to account for filtering
      }),
      signal: AbortSignal.timeout(10000)
    });
    
    if (!response.ok) throw new Error(`AniList HTTP ${response.status}`);
    
    const json = await response.json();
    const items = json.data?.Page?.media || [];
    
    // Filter out items WITHOUT mal_id - we need consistent /jikan-{mal_id}/slug links
    const itemsWithMalId = items.filter(item => item.idMal);
    
    // t155: exact s-mal card shape — studios join the meta line, MOVIE/TV_SHORT
    // formats render proper-cased like s-mal ("Movie"/"TV"), and AniList's
    // 100-point averageScore is normalized to the 10-point "★ 8.7" style every
    // other source uses (the old "★ 87%" chip made anilist cards look foreign).
    return itemsWithMalId.map(item => ({
      poster: item.coverImage?.large || item.coverImage?.medium || '',
      title: item.title?.english || item.title?.romaji || 'Unknown Title',
      original: [item.title?.native, item.title?.romaji].filter(Boolean).join(' / ') || '',
      meta: buildSuggestionMeta(
        item.format,
        (item.studios?.nodes || []).map(n => n.name).filter(Boolean),
        item.seasonYear,
        item.episodes
      ),
      score: item.averageScore ? `★ ${(item.averageScore / 10).toFixed(1)}` : null,
      genres: item.genres || [],
      mal_id: item.idMal, // Use idMal as mal_id for consistent link format
      anilistId: item.id,
      source: 'anilist',
      year: item.seasonYear,
      episodes: item.episodes,
      status: item.status
    }));
  }

  /* ── TMDB Search (Primary: mapplee, Fallback: t-umi CF Worker) ──
     Swapped 2026-09 per site owner's preference: mapplee tried first,
     t-umi only used if mapplee is down, rate-limited, or CF-challenged. ── */
  async function fetchTMDB(q, page = 1) {
    try {
      const results = await fetchTMDBPrimary(q, page);
      console.log(`[Search] ✅ mapplee (primary) returned ${results.length} results`);
      return results;
    } catch (primaryError) {
      console.warn(`[Search] ⚠️ mapplee primary failed: ${primaryError.message}, trying t-umi fallback...`);
      try {
        const fallbackResults = await fetchTMDBFallback(q, page);
        console.log(`[Search] ✅ t-umi (fallback) returned ${fallbackResults.length} results`);
        return fallbackResults;
      } catch (fallbackError) {
        console.error(`[Search] ❌ Both APIs failed:`, fallbackError);
        return [];
      }
    }
  }

  /* ── Primary TMDB API (mapplee) ── */
  async function fetchTMDBPrimary(q, page = 1) {
    // mapplee requires browser-like User-Agent (Cloudflare protection)
    const headers = {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36',
      'Accept': 'application/json'
    };

    // Use + for spaces in query as requested
    const encodedQuery = q.replace(/\s+/g, '+');

    const [movieRes, tvRes] = await Promise.all([
      fetch(`${MAPLEE_API_URL}/search/movie?query=${encodedQuery}&language=en-US&page=${page}`, { headers, signal: AbortSignal.timeout(7000) }),
      fetch(`${MAPLEE_API_URL}/search/tv?query=${encodedQuery}&language=en-US&page=${page}`, { headers, signal: AbortSignal.timeout(7000) })
    ]);

    // Check for errors
    if (!movieRes.ok || !tvRes.ok) {
      throw new Error(`mapplee HTTP error: movie=${movieRes.status}, tv=${tvRes.status}`);
    }

    const movieData = await movieRes.json();
    const tvData    = await tvRes.json();

    // mapplee returns Cloudflare challenge sometimes
    if (movieData.hasOwnProperty('cf-chl-out') || typeof movieData.results === 'undefined') {
      throw new Error('mapplee Cloudflare challenge detected');
    }

    return normalizeTMDBResults(movieData, tvData, 'mapplee');
  }

  /* ── Fallback TMDB API (t-umi / CF Worker) ──
     IMPORTANT: t-umi's worker.js prepends "/3" itself before forwarding to
     TMDB (`https://api.themoviedb.org/3${tmdbPath}`). Never include a
     leading "/3" here — doing so previously caused every t-umi call to
     404 against TMDB (double "/3/3/..." path), which was the actual root
     cause of the Non-Anime search tab showing "No results". ── */
  async function fetchTMDBFallback(q, page = 1) {
    const [movieRes, tvRes] = await Promise.all([
      fetch(`${CF_WORKER_URL}/search/movie?query=${encodeURIComponent(q)}&language=en-US&page=${page}`, { signal: AbortSignal.timeout(7000) }),
      fetch(`${CF_WORKER_URL}/search/tv?query=${encodeURIComponent(q)}&language=en-US&page=${page}`, { signal: AbortSignal.timeout(7000) })
    ]);

    // Check for HTTP errors or rate limiting
    if (!movieRes.ok || !tvRes.ok) {
      throw new Error(`t-umi HTTP error: movie=${movieRes.status}, tv=${tvRes.status}`);
    }

    const movieData = await movieRes.json();
    const tvData    = await tvRes.json();

    // Validate response structure
    if (!movieData.results && !tvData.results) {
      throw new Error('t-umi invalid response structure');
    }

    return normalizeTMDBResults(movieData, tvData, 't-umi');
  }

  /* ── Normalize TMDB Results (handles both mapplee and t-umi formats) ── */
  function normalizeTMDBResults(movieData, tvData, sourceApi = 't-umi') {
    const isMapplee = sourceApi === 'mapplee';
    const movieResults = (movieData.results || []).map(r => {
      // Normalize genre_ids: mapplee returns [{id,name}], t-umi returns [number]
      const normalizedItem = { ...r, media_type: 'movie' };
      if (isMapplee && Array.isArray(r.genre_ids) && r.genre_ids.length > 0 && 
          typeof r.genre_ids[0] === 'object') {
        normalizedItem.genre_ids = r.genre_ids.map(g => g.id);
      }
      return normalizedItem;
    });

    const tvResults = (tvData.results || []).map(r => {
      const normalizedItem = { ...r, media_type: 'tv' };
      if (isMapplee && Array.isArray(r.genre_ids) && r.genre_ids.length > 0 && 
          typeof r.genre_ids[0] === 'object') {
        normalizedItem.genre_ids = r.genre_ids.map(g => g.id);
      }
      return normalizedItem;
    });

    const combined = [...movieResults, ...tvResults]
      .sort((a, b) => (b.popularity || 0) - (a.popularity || 0))
      .slice(0, 8); // Slightly more results for better UX

    return combined.map(item => {
      const date      = item.release_date || item.first_air_date || '';
      const monthYear = date ? new Date(date).toLocaleDateString('en-US', { month: 'long', year: 'numeric' }) : '—';
      const typeLabel = item.media_type === 'movie' ? 'Movie' : 'TV';
      const poster    = item.poster_path ? `https://image.tmdb.org/t/p/w92${item.poster_path}` : '';
      const score     = item.vote_average ? `★ TMDB ${Number(item.vote_average).toFixed(1)}` : null;
      return {
        poster,
        title:    item.title || item.name || '—',
        original: item.original_title || item.original_name || '',
        meta:     `${monthYear} · ${typeLabel}`,
        score,
        id:       item.id,
        source:   sourceApi === 'mapplee' ? 'tmdb' : 'tmdb-fallback', // Differentiate source for logging
        mediaType: item.media_type,
        // Store pagination info for "View All" functionality
        _totalPages: Math.max(movieData.total_pages || 1, tvData.total_pages || 1),
        _sourceApi: sourceApi
      };
    });
  }

  // Genre pills now use one fixed, cohesive color instead of a per-letter rainbow —
  // chosen from the same cool/desaturated family as the .sug-meta metadata color
  // (#94a3b8 = var(--text-muted)) so genre tags read as part of the same design language
  // rather than an unrelated accent. Slightly lighter than metadata so the two are
  // distinguishable at a glance. Signature kept as genreHue(name) so the call site is unchanged.
  const GENRE_FIXED_RGB = '176,199,227'; // #b0c7e3 = var(--text-secondary) — lighter, readable against bg, distinct from metadata color
  function genreHue(name) {
    return GENRE_FIXED_RGB;
  }

  /* ── t237: filter chip toolbar (top-right corner of the suggestion dropdown) ──
     Same-tab navigation to the browse page, where the full filter set lives. */
  const sugToolbar = () => `
    <div class="sug-toolbar">
      <a class="sug-filter-btn" href="https://ruristream.vercel.app/browse" title="Open the browse page with full filters" aria-label="Open browse filters">${SVG.filter}<span>Filter</span></a>
    </div>`;

  /* ── t237: keyboard hints strip (rendered for pointer+keyboard devices only) ── */
  const sugKbdHints = () => `
    <div class="sug-kbd-hints">
      <span><kbd>↑</kbd><kbd>↓</kbd> navigate</span>
      <span><kbd>Enter</kbd> select</span>
      <span><kbd>Esc</kbd> exit</span>
    </div>`;

  function renderSuggestions(results, q, container) {
    const slugify = (title) => {
      if (!title) return '';
      return title
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, '-')
        .replace(/^-+|-+$/g, '');
    };

    if (!results.length) {
      container.innerHTML = `
        ${sugToolbar()}
        <div class="suggestions-scroll">
          <div style="padding:20px 12px;text-align:center;font-size:0.76rem;color:var(--text-muted,#888);">
            <i class="fa-regular fa-circle-xmark" style="font-size:1.8rem;color:#63b3ed;display:block;margin-bottom:10px;opacity:.6;"></i>
            No results for "<strong style="color:#63b3ed">${esc(q)}</strong>"
          </div>
        </div>
        ${sugKbdHints()}
        <button class="view-all-btn" onclick="location.href='/latest-updates?q=${encodeURIComponent(q)}&mode=${currentSearchMode}'">${SVG.arrow} View all results</button>`;
      container.style.display = 'block';
      return;
    }

    const html = results.map(r => {
      let detailsUrl = '#';
      const slug = slugify(r.title);

      // ── ANIME: source-aware identity links ──
      // anikoto_data rows ALWAYS link by their own anikoto_id: the DB row is
      // the identity (ruri serves the info page from that same row), so an
      // upstream mal_id error can never route the card to the wrong anime.
      if (r.source === 'anikoto' && r.anikoto_id) {
        detailsUrl = `/info/anime/anikoto-${r.anikoto_id}`;
        const anikotoSlug = r.slug || slug;
        if (anikotoSlug) detailsUrl += `/${anikotoSlug}`;
      }

      // ── ANIME (db/jikan/anilist rows with mal_id): /info/anime/jikan-{mal_id}/slug ──
      else if (r.mal_id) {
        detailsUrl = `/info/anime/jikan-${r.mal_id}`;
        if (slug) detailsUrl += `/${slug}`;
      }

      // ── ANIME (anime_data row with NO mal_id): fall back to its AniList id ──
      // 230 anime_data rows have no mal_id — their cards previously rendered
      // dead "#" links. ruri resolves anilist-{id} on /s-mal and info.html
      // already renders anilist- pages.
      else if (r.anilist_id || r.anilistId) {
        detailsUrl = `/info/anime/anilist-${r.anilist_id || r.anilistId}`;
        if (slug) detailsUrl += `/${slug}`;
      }
      
      // ── TMDB MOVIE/TV: Link to TMDB info pages ──
      // Non-Anime toggle tab uses these patterns (works for both t-umi and mapplee)
      else if ((r.source === 'tmdb' || r.source === 'tmdb-fallback') && r.id) {
        if (r.mediaType === 'tv') {
          // TV Show: /info/tv/tmdb-tv-{tmdb_id}/slug
          detailsUrl = `/info/tv/tmdb-tv-${r.id}`;
          if (slug) detailsUrl += `/${slug}`;
        } else if (r.mediaType === 'movie') {
          // Movie: /info/movie/tmdb-movie-{tmdb_id}/slug
          detailsUrl = `/info/movie/tmdb-movie-${r.id}`;
          if (slug) detailsUrl += `/${slug}`;
        }
      }

      const img = r.poster
        ? `<img class="suggestion-poster" src="${esc(r.poster)}" alt="" loading="lazy" onerror="this.style.background='linear-gradient(135deg,#1e2633,#2d3748)';this.src='data:image/svg+xml,<svg xmlns=%22http://www.w3.org/2000/svg%22 viewBox=%220 0 42 60%22><rect fill=%22%231e2633%22 width=%2242%22 height=%2260%22 rx=%226%22/><text x=%2221%22 y=%2235%22 text-anchor=%22middle%22 fill=%22%2363b3ed%22 font-size=%2214%22>📺</text></svg>';">`
        : `<div class="suggestion-poster" style="background:linear-gradient(135deg,#1e2633,#2d3748);display:flex;align-items:center;justify-content:center;font-size:1.2rem;">📺</div>`;
      
      const orig = r.original && r.original !== r.title
        ? `<div class="sug-orig">${esc(r.original)}</div>` : '';
      
      const score = r.score
        ? `<span class="sug-score">${esc(r.score)}</span>` : '';

      const cert = r.certification
        ? `<span class="sug-cert">${esc(r.certification)}</span>` : '';

      const meta = [r.meta].filter(Boolean).join('');

      // Up to 4 genre pills, gradient-bordered per starting letter. CSS below trims the
      // visible count further on smaller screens (2 on mobile, 3 on tablet) without a
      // separate render path.
      const genreHtml = (r.genres && r.genres.length)
        ? `<div class="sug-genres">${r.genres.slice(0, 4).map(g =>
            `<span class="sug-genre" style="--gr:${genreHue(g)}">${esc(g)}</span>`
          ).join('')}</div>`
        : '';
      
      // Metadata tag: S-Mal (DB), Mal (Jikan), AL (AniList) - same for both APIs.
      // NOTE: TMDB (Movie/TV) tag intentionally omitted — the r.meta string for TMDB
      // already includes the type label (e.g. "April 2026 · TV" or "April 2026 · Movie"),
      // so showing a duplicate yellow chip was redundant. Removing it keeps the row clean.
      let metaTag = '';
      if (r.source === 'db') {
        metaTag = '<span class="meta-tag tag-smal">S-Mal</span>';
      } else if (r.source === 'jikan') {
        metaTag = '<span class="meta-tag tag-mal">Mal</span>';
      } else if (r.source === 'anilist') {
        metaTag = '<span class="meta-tag tag-al">AL</span>';
      } else if (r.source === 'anikoto') {
        metaTag = '<span class="meta-tag tag-anikoto">Anikoto</span>';
      }
      // (tmdb / tmdb-fallback: no metaTag — r.meta already contains the type)

      return `<a href="${detailsUrl}" class="suggestion-item">
        ${img}
        <div class="suggestion-info">
          <div class="sug-title">${esc(r.title)}</div>
          ${orig}
          <div class="sug-meta">${meta} ${score} ${cert} ${metaTag}</div>
          ${genreHtml}
        </div>
      </a>`;
    }).join('');

    // Structure: filter toolbar + scrollable suggestions + keyboard hints + always-visible "View All" button
    container.innerHTML = `
      ${sugToolbar()}
      <div class="suggestions-scroll">${html}</div>
      ${sugKbdHints()}
      <button class="view-all-btn" onclick="location.href='/latest-updates?q=${encodeURIComponent(q)}&mode=${currentSearchMode}'">${SVG.arrow} View all results for "${esc(q)}"</button>`;
    container.style.display = 'block';
  }

  /* ═══════════════════════════════════════════════════════════
     AUTH MODAL
  ═══════════════════════════════════════════════════════════ */
  let currentSlide = 0;

  let carouselTimer = null;
  function startCarousel() {
    stopCarousel();
    const slides = document.querySelectorAll('#authMobileCarousel .mc-slide');
    if (slides.length < 2) return;
    let idx = 0;
    carouselTimer = setInterval(() => {
      slides[idx].classList.remove('active');
      idx = (idx + 1) % slides.length;
      slides[idx].classList.add('active');
    }, 3000);  // 3-second morphine crossfade
  }
  function stopCarousel() {
    if (carouselTimer) { clearInterval(carouselTimer); carouselTimer = null; }
  }

  // Body scroll-lock state — saved so we can restore the exact scroll
  // position when the modal closes (iOS Safari quirk: position:fixed on
  // <body> resets the scroll offset, so we have to put it back manually).
  let rowanaSavedScrollY = 0;

  function openModal(n = 0) {
    document.getElementById('authOverlay').classList.add('open');
    // Set initial carousel class based on which slide we're opening
    const _carousel = document.getElementById('authMobileCarousel');
    if (_carousel) {
      _carousel.classList.remove('carousel-signin','carousel-signup','carousel-forgot');
      _carousel.classList.add(n === 0 ? 'carousel-signin' : n === 1 ? 'carousel-signup' : 'carousel-forgot');
    }
    // Lock the body so the page behind the modal cannot scroll.
    // Save the current scroll offset first so we can restore it on close.
    rowanaSavedScrollY = window.scrollY || window.pageYOffset || 0;
    document.body.classList.add('rowana-modal-open');
    // The body is now position:fixed — nudge it so the user still
    // appears to be at the same scroll position rather than the top.
    document.body.style.top = `-${rowanaSavedScrollY}px`;
    slideTo(n);
    ['loginErr','signUpErr','resetErr','errUsername','errConfirm'].forEach(id => {
      const el = document.getElementById(id); if (el) el.textContent = '';
    });
    document.getElementById('resetOk').style.display = 'none';
    // Kick off the mobile image carousel
    startCarousel();
  }
  window.openLoginModal = () => openModal(0);

  function closeModal() {
    document.getElementById('authOverlay').classList.remove('open');
    stopCarousel();
    // Unlock the body & restore the saved scroll offset.
    document.body.classList.remove('rowana-modal-open');
    document.body.style.top = '';
    window.scrollTo(0, rowanaSavedScrollY);
  }

  function slideTo(n) {
    currentSlide = n;
    document.getElementById('formSlides').style.transform = `translateX(-${n * 33.333}%)`;
    // Toggle .active so the inactive slide can't be interacted with
    document.querySelectorAll('.form-slide').forEach((s, i) => {
      s.classList.toggle('active', i === n);
    });
    // Update carousel aspect-ratio class per slide so sign-in gets a
    // taller image (less form content) and sign-up gets a shorter one.
    const carousel = document.getElementById('authMobileCarousel');
    if (carousel) {
      carousel.classList.remove('carousel-signin','carousel-signup','carousel-forgot');
      if (n === 0) carousel.classList.add('carousel-signin');
      else if (n === 1) carousel.classList.add('carousel-signup');
      else carousel.classList.add('carousel-forgot');
    }
    resetHCaptcha();
  }

  function initAuthModal() {
    document.getElementById('authClose')?.addEventListener('click', closeModal);
    document.getElementById('authOverlay')?.addEventListener('click', e => {
      if (e.target.id === 'authOverlay') closeModal();
    });

    document.getElementById('goSignUp')?.addEventListener('click', () => slideTo(1));
    document.getElementById('goLogin')?.addEventListener('click',  () => slideTo(0));
    document.getElementById('forgotLink')?.addEventListener('click', () => slideTo(2));
    document.getElementById('backLogin')?.addEventListener('click',  () => slideTo(0));
    // New "← Back to Sign In" link at the top of the sign-up form
    document.getElementById('backLoginTop')?.addEventListener('click', () => slideTo(0));

    document.querySelectorAll('.eye-btn').forEach(btn => {
      btn.addEventListener('click', function () {
        const inp = document.getElementById(this.dataset.target);
        if (!inp) return;
        const show = inp.type === 'password';
        inp.type = show ? 'text' : 'password';
        this.innerHTML = show ? SVG.eyeOff : SVG.eye;
      });
    });

    document.getElementById('regUsername')?.addEventListener('input', function () {
      this.value = this.value.replace(/[^a-zA-Z0-9]/g, '');
      document.getElementById('errUsername').textContent =
        this.value.length > 0 && this.value.length < 3 ? 'Minimum 3 characters.' : '';
    });

    document.getElementById('regPassword')?.addEventListener('input', function () {
      updatePwdStrength(this.value);
    });

    document.getElementById('regConfirm')?.addEventListener('input', function () {
      const pwd = document.getElementById('regPassword')?.value || '';
      document.getElementById('errConfirm').textContent =
        this.value && this.value !== pwd ? 'Passwords do not match.' : '';
    });

    document.getElementById('btnSignIn')?.addEventListener('click', async () => {
      const username = document.getElementById('loginUsername').value.trim();
      const password = document.getElementById('loginPassword').value;
      const errEl   = document.getElementById('loginErr');
      errEl.textContent = '';
      if (!username || !password) { errEl.textContent = 'Please fill in all fields.'; return; }
      if (!hcaptchaToken) {
        errEl.textContent = 'Please complete the captcha verification below.';
        // Scroll the form column so the captcha widget is visible — most
        // users click submit before realising the captcha hasn't verified.
        document.getElementById('slideLogin')?.querySelector('.cf-wrap')
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        document.getElementById('loginErr')?.parentElement?.querySelector('.cf-wrap')
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }

      const btn = document.getElementById('btnSignIn');
      btn.disabled = true; btn.textContent = 'Signing in…';
      try {
        let email = username;
        if (!username.includes('@')) {
          // Server-side lookup: username → email (needed because Supabase Auth
          // only supports email login, not username). Goes through /api/profile-lookup
          // which uses the service_role key server-side — no client-side DB access.
          const lookupResp = await fetch('/api/profile-lookup', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ action: 'get_email', username })
          });
          const lookup = await lookupResp.json();
          if (lookup.email) email = lookup.email;
          else { errEl.textContent = 'Username not found.'; return; }
        }
        const { data, error } = await supabase.auth.signInWithPassword({
          email, password,
          options: { captchaToken: hcaptchaToken }
        });
        if (error) {
          // Supabase captcha errors come back with `error.code` like
          // "captcha_failed" or with the word "captcha" in the message.
          // Give the user a friendly explanation + scroll to the widget.
          const msg = (error.message || '').toLowerCase();
          if (msg.includes('captcha') || (error.code || '').includes('captcha')) {
            errEl.textContent = 'Captcha verification failed. Please solve it again.';
            document.getElementById('slideLogin')?.querySelector('.cf-wrap')
              ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } else {
            errEl.textContent = error.message;
          }
          return;
        }
        localStorage.setItem('aniumi_last_activity', Date.now().toString());
        // Record login metadata (IP / country / state / count / last-login)
        if (data.user) await recordLogin(data.user.id);
        closeModal();
      } catch { errEl.textContent = 'An error occurred. Try again.'; }
      finally {
        btn.disabled = false; btn.textContent = 'Sign In';
        const _hadErr = !!errEl.textContent;
        resetHCaptcha();
        // hCaptcha tokens are single-use: any failed submit consumed the token
        // and the widget was just reset. Tell the user plainly, so they don't
        // hit "complete the captcha" on the next submit out of nowhere.
        if (_hadErr && errEl.textContent) {
          errEl.textContent += ' For security the captcha was reset — please verify it again below.';
        }
      }
    });

    document.getElementById('btnGoogleLogin')?.addEventListener('click', async () => {
        // Login — no geo needed
        await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: oauthReturnUrl() }
        });
      });
    document.getElementById('btnGoogleSignUp')?.addEventListener('click', async () => {
        // Sign-up — collect geo for new user profile
        const geo = await getUserGeo();
        try { localStorage.setItem('aniumi_pending_geo', JSON.stringify(geo)); } catch(e){}
        await supabase.auth.signInWithOAuth({
          provider: 'google',
          options: { redirectTo: oauthReturnUrl() }
        });
      });

    document.getElementById('btnSignUp')?.addEventListener('click', async () => {
      const username = document.getElementById('regUsername').value.trim();
      const email    = document.getElementById('regEmail').value.trim();
      const password = document.getElementById('regPassword').value;
      const confirm  = document.getElementById('regConfirm').value;
      const terms    = document.getElementById('termsCheck').checked;
      const errEl    = document.getElementById('signUpErr');
      errEl.textContent = '';

      if (!username || !email || !password || !confirm) { errEl.textContent = 'Please fill in all fields.'; return; }
      if (!/^[a-zA-Z0-9]+$/.test(username))             { errEl.textContent = 'Username: letters and numbers only.'; return; }
      if (username.length < 3)                           { errEl.textContent = 'Username must be at least 3 characters.'; return; }
      if (password !== confirm)                          { errEl.textContent = 'Passwords do not match.'; return; }
      if (!isStrongPwd(password))                        { errEl.textContent = 'Password must include upper, lower, number, and symbol.'; return; }
      if (!terms)                                        { errEl.textContent = 'Please accept the Terms & Conditions.'; return; }
      if (!hcaptchaToken)                                {
        errEl.textContent = 'Please complete the captcha verification below.';
        // Auto-scroll the form column so the captcha widget is visible.
        document.getElementById('slideSignUp')?.querySelector('.cf-wrap')
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }

      const btn = document.getElementById('btnSignUp');
      btn.disabled = true; btn.textContent = 'Creating…';
      try {
        // Check username uniqueness — server-side to avoid client DB access
        const checkUserResp = await fetch('/api/profile-lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'check_exists', field: 'username', value: username })
        });
        const checkUser = await checkUserResp.json();
        if (checkUser.exists) { errEl.textContent = 'Username already taken.'; return; }

        // Check email uniqueness — server-side
        const checkEmailResp = await fetch('/api/profile-lookup', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'check_exists', field: 'email', value: email })
        });
        const checkEmail = await checkEmailResp.json();
        if (checkEmail.exists) { errEl.textContent = 'This email address is already registered. Please sign in instead.'; return; }

        // Use the avatar selected by the user from the picker.
        // selectedAvatarUrl is updated by initAvatarPicker() when user
        // chooses an avatar from bucket or uploads from device.
        const avatarUrl = selectedAvatarUrl;
        const geo = await getUserGeo();

        const { data, error } = await supabase.auth.signUp({
          email, password,
          options: {
            // hCaptcha token — REQUIRED when "Attack Protection → Captcha"
            // is enabled in Supabase.  Without it Supabase rejects the
            // request with `captcha_failed`.  Frontend already checks the
            // token is non-empty before we get here.
            captchaToken: hcaptchaToken,
            data: {
              username,
              avatar_url: avatarUrl,
              has_password:  true,
              ip_address_text: geo.ip,
              country:         geo.country,
              country_code:    geo.country_code,
              state:           geo.state,
              city:            geo.city,
              timezone:        geo.timezone
            }
          }
        });
        if (error) {
          const msg = (error.message || '').toLowerCase();
          // Captcha-specific error → friendly message + scroll to widget.
          if (msg.includes('captcha') || (error.code || '').includes('captcha')) {
            errEl.textContent = 'Captcha verification failed. Please solve it again.';
            document.getElementById('slideSignUp')?.querySelector('.cf-wrap')
              ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          }
          // Supabase may return "User already registered" error
          else if (msg.includes('already registered') || msg.includes('already been registered')) {
            errEl.textContent = 'This email address is already registered. Please sign in instead.';
          } else {
            errEl.textContent = error.message;
          }
          return;
        }

        // The handle_new_user trigger auto-creates the profile row.
        // We also persist the chosen avatar to the PERMANENT bucket so it
        // never expires (the on-screen URL might be from a private bucket
        // or an external source).
        if (data.user) {
          await persistAvatarPermanently(data.user.id, avatarUrl);
        }
        localStorage.setItem('aniumi_last_activity', Date.now().toString());
        closeModal();
        alert('Account created! Check your email to verify your account.');
      } catch { errEl.textContent = 'An error occurred. Try again.'; }
      finally {
        btn.disabled = false; btn.textContent = 'Create Account';
        const _hadErr = !!errEl.textContent;
        resetHCaptcha();
        if (_hadErr && errEl.textContent) {
          errEl.textContent += ' For security the captcha was reset — please verify it again below.';
        }
      }
    });

    document.getElementById('btnReset')?.addEventListener('click', async () => {
      const email = document.getElementById('resetEmail').value.trim();
      const errEl = document.getElementById('resetErr');
      errEl.textContent = '';
      document.getElementById('resetOk').style.display = 'none';
      if (!email) { errEl.textContent = 'Please enter your email.'; return; }
      if (!hcaptchaToken) {
        errEl.textContent = 'Please complete the captcha verification before resetting.';
        document.getElementById('slideForgot')?.querySelector('.cf-wrap')
          ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
        return;
      }

      const btn = document.getElementById('btnReset');
      btn.disabled = true; btn.textContent = 'Sending…';
      try {
        // t270: Supabase captcha protection covers the /recover endpoint
        // too — the solved-captcha token must be sent or the request is
        // rejected with captcha_failed (the form silently 400'd before).
        const { error } = await supabase.auth.resetPasswordForEmail(email, {
          redirectTo: `${window.location.origin}/update-password`,
          captchaToken: hcaptchaToken
        });
        if (error) {
          const msg = (error.message || '').toLowerCase();
          if (msg.includes('captcha') || (error.code || '').includes('captcha')) {
            errEl.textContent = 'Captcha verification failed. Please solve it again.';
            document.getElementById('slideForgot')?.querySelector('.cf-wrap')
              ?.scrollIntoView({ behavior: 'smooth', block: 'center' });
          } else {
            errEl.textContent = error.message;
          }
        } else {
          document.getElementById('resetOk').style.display = 'block';
        }
      } catch { errEl.textContent = 'An error occurred. Try again.'; }
      finally {
        btn.disabled = false; btn.textContent = 'Reset Password';
        const _hadErr = !!errEl.textContent;
        resetHCaptcha();
        // hCaptcha tokens are single-use: any failed submit consumed the
        // token and the widget was just reset — say so plainly.
        if (_hadErr && errEl.textContent) {
          errEl.textContent += ' For security the captcha was reset — please verify it again below.';
        }
      }
    });
  }

  function isStrongPwd(p) {
    return p.length >= 8 && /[A-Z]/.test(p) && /[a-z]/.test(p) && /[0-9]/.test(p) && /[^A-Za-z0-9]/.test(p);
  }

  function updatePwdStrength(p) {
    let score = 0;
    if (p.length >= 8) score++;
    if (/[A-Z]/.test(p)) score++;
    if (/[a-z]/.test(p)) score++;
    if (/[0-9]/.test(p)) score++;
    if (/[^A-Za-z0-9]/.test(p)) score++;
    const lvls = [
      {pct:0,  color:'',        label:''},
      {pct:20, color:'#ef4444', label:'Very weak'},
      {pct:40, color:'#f97316', label:'Weak'},
      {pct:60, color:'#eab308', label:'Fair'},
      {pct:80, color:'#22c55e', label:'Strong'},
      {pct:100,color:'#10b981', label:'Very strong'},
    ];
    const l = lvls[score] || lvls[0];
    const fill = document.getElementById('pwdFill');
    const lbl  = document.getElementById('pwdLabel');
    if (fill) { fill.style.width = l.pct+'%'; fill.style.background = l.color; }
    if (lbl)  { lbl.textContent = l.label; lbl.style.color = l.color; }
  }

  /* ═══════════════════════════════════════════════════════════
     AVATAR PICKER
  ═══════════════════════════════════════════════════════════ */
  let selectedAvatarUrl = DEFAULT_AVATAR;

  function initAvatarPicker() {
    document.getElementById('avatarFrame')?.addEventListener('click', async () => {
      document.getElementById('avatarPopupOverlay').classList.add('open');
      document.getElementById('avatarGrid').style.display = 'none'; // hidden until "Choose from" is clicked
      updateAvatarLamp();
    });
    document.getElementById('avatarPopupOverlay')?.addEventListener('click', e => {
      if (!e.target.closest('#avatarPopup')) {
        document.getElementById('avatarPopupOverlay').classList.remove('open');
      }
    });

    // "Choose from Collection" button — fetches from profile_ava folder
    document.getElementById('btnChooseFromBucket')?.addEventListener('click', async () => {
      const grid = document.getElementById('avatarGrid');
      grid.style.display = 'grid';
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--text-muted,#888);font-size:0.76rem;">Loading…</div>';
      await loadBucketAvatars();
    });

    // Upload from device — unique path per user, PERMANENT public URL.
    // t268: the upload goes through the qencode-cdn worker /upload (Qencode
    // credentials); the browser never touches storage keys directly.
    document.getElementById('avatarFileInput')?.addEventListener('change', async function () {
      const file = this.files[0];
      if (!file) return;
      const dataUrl = await resizeImage(file, 256, 256);
      const blob    = await (await fetch(dataUrl)).blob();
      const uid     = currentUser?.id || 'guest_' + Date.now();
      try {
        const resp = await fetch(AVATAR_UPLOAD_URL, {
          method: 'POST',
          headers: {
            'Content-Type': blob.type || 'image/jpeg',
            'X-Uid': uid,
            'X-Filename': file.name || 'avatar.jpg',
          },
          body: blob,
        });
        const j = await resp.json().catch(() => ({}));
        if (resp.ok && j.ok && j.url) {
          setAvatar(j.url);            // public CDN URL — never expires
        } else {
          console.warn('[avatar] upload endpoint failed:', resp.status, j.error || '');
          setAvatar(dataUrl);          // local preview fallback (pre-signup)
        }
      } catch (e) {
        console.warn('[avatar] upload error:', e);
        setAvatar(dataUrl);
      }
      document.getElementById('avatarPopupOverlay').classList.remove('open');
    });

    // t271: PC keyboard arrow-key scrolling for the collection grid.
    // Any arrow key moves one row (64px avatar + 8px gap), PageUp/PageDown two
    // rows, Home/End jump to top/bottom, Escape closes the popup. Document-level
    // listener gated on the open popup so keys work regardless of focus; form
    // fields are never hijacked.
    const scrollGridByRows = (grid, rows) => {
      const step = rows * 72;
      const max  = grid.scrollHeight - grid.clientHeight;
      grid.scrollTo({ top: Math.max(0, Math.min(max, grid.scrollTop + step)), behavior: 'smooth' });
    };
    document.getElementById('avatarGrid')?.addEventListener('scroll', updateAvatarLamp, { passive: true });
    document.addEventListener('keydown', e => {
      const overlay = document.getElementById('avatarPopupOverlay');
      if (!overlay || !overlay.classList.contains('open')) return;
      const t = e.target;
      if (t && t !== document.body && /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName)) return;
      // Escape closes the popup regardless of whether the collection grid is
      // currently shown (the popup may be in its two-button initial state).
      if (e.key === 'Escape') { e.preventDefault(); overlay.classList.remove('open'); return; }
      // Scroll keys only apply when the collection grid is visible.
      const grid = document.getElementById('avatarGrid');
      if (!grid || grid.style.display === 'none') return;
      const row = { ArrowUp: -1, ArrowDown: 1, ArrowLeft: -1, ArrowRight: 1 }[e.key];
      if (row !== undefined) { e.preventDefault(); scrollGridByRows(grid, row); return; }
      if (e.key === 'PageUp' || e.key === 'PageDown') { e.preventDefault(); scrollGridByRows(grid, e.key === 'PageUp' ? -2 : 2); return; }
      if (e.key === 'Home') { e.preventDefault(); grid.scrollTo({ top: 0, behavior: 'smooth' }); return; }
      if (e.key === 'End')  { e.preventDefault(); grid.scrollTo({ top: grid.scrollHeight - grid.clientHeight, behavior: 'smooth' }); return; }
    });
  }

  /* t271: sync the custom scrollbar lamp with the grid scroll state. Called
     on grid scroll (passive), after every collection render, and whenever the
     popup/grid visibility changes. The lamp shows only when content overflows. */
  function updateAvatarLamp() {
    const grid  = document.getElementById('avatarGrid');
    const wrap  = document.getElementById('avatarScrollWrap');
    const lamp  = document.getElementById('avatarLamp');
    const thumb = document.getElementById('avatarLampThumb');
    if (!grid || !wrap || !lamp || !thumb) return;
    const scrollable = grid.style.display !== 'none' && grid.scrollHeight > grid.clientHeight + 1;
    wrap.classList.toggle('has-scroll', scrollable);
    if (!scrollable) return;
    const trackH = lamp.clientHeight;
    if (trackH <= 0) return;
    const thumbH = Math.max(24, Math.round(trackH * grid.clientHeight / grid.scrollHeight));
    const maxTop = grid.scrollHeight - grid.clientHeight;
    const top    = maxTop > 0 ? (grid.scrollTop / maxTop) * (trackH - thumbH) : 0;
    thumb.style.height = thumbH + 'px';
    thumb.style.top    = Math.round(top) + 'px';
  }

  async function loadBucketAvatars() {
    const grid = document.getElementById('avatarGrid');
    grid.style.display = 'grid';
    grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--text-muted,#888);font-size:0.76rem;">Loading…</div>';
    // t268: collection images live on Qencode (Profile_Picture/ folder) and
    // are listed through /api/avatar-collection (edge-cached 10 min — rapid
    // opens of the picker never hammer the bucket). Image URLs point at the
    // qencode-cdn edge cache. Public URLs, never expire.
    let avatars = null;
    try {
      const resp = await fetch(AVATAR_LIST_URL, { cache: 'default' });
      const j = await resp.json().catch(() => ({}));
      if (resp.ok && j.ok && Array.isArray(j.avatars)) avatars = j.avatars;
    } catch (e) { console.warn('[avatar] collection list failed:', e); }
    if (!avatars) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--text-muted,#888);font-size:0.76rem;">No avatars found in collection.</div>';
      requestAnimationFrame(updateAvatarLamp);
      return;
    }
    // t271: include .jfif — the Qencode Profile_Picture folder mixes .jfif and
    // .jpeg uploads; the old regex silently hid every .jfif (13 of 19 files).
    const imgs = avatars.filter(f => /\.(jpe?g|jfif|png|webp|gif)$/i.test(f.name));
    if (!imgs.length) {
      grid.innerHTML = '<div style="grid-column:1/-1;text-align:center;padding:20px;color:var(--text-muted,#888);font-size:0.76rem;">No images in collection yet.</div>';
      requestAnimationFrame(updateAvatarLamp);
      return;
    }
    grid.innerHTML = imgs.map(f => {
      const url = f.url;
      return `<div class="avatar-opt${url===selectedAvatarUrl?' selected':''}" data-url="${url}">
        <img src="${url}" alt="${f.name}" loading="lazy">
      </div>`;
    }).join('');
    grid.querySelectorAll('.avatar-opt').forEach(opt => {
      opt.addEventListener('click', function () {
        grid.querySelectorAll('.avatar-opt').forEach(o => o.classList.remove('selected'));
        this.classList.add('selected');
        setAvatar(this.dataset.url);
        document.getElementById('avatarPopupOverlay').classList.remove('open');
      });
    });
    // t271: keyboard support — focus the grid on desktop so arrow keys work
    // immediately (mobile stays tap-only, no focus steal).
    grid.tabIndex = 0;
    grid.setAttribute('aria-label', 'Avatar collection, scroll with arrow keys');
    if (window.matchMedia && window.matchMedia('(hover: hover) and (pointer: fine)').matches) {
      try { grid.focus({ preventScroll: true }); } catch (_) { /* older engines */ }
    }
    requestAnimationFrame(updateAvatarLamp);
  }

  function setAvatar(url) {
    selectedAvatarUrl = url;
    document.getElementById('selectedAvatar').src = url;
  }

  function resizeImage(file, maxW, maxH) {
    return new Promise(resolve => {
      const img = new Image();
      const fr  = new FileReader();
      fr.onload  = e => { img.src = e.target.result; };
      img.onload = () => {
        let w = img.width, h = img.height;
        const scale = Math.min(maxW / w, maxH / h, 1);
        w = Math.round(w * scale); h = Math.round(h * scale);
        const c = document.createElement('canvas');
        c.width = w; c.height = h;
        c.getContext('2d').drawImage(img, 0, 0, w, h);
        resolve(c.toDataURL(file.type || 'image/jpeg', 0.85));
      };
      fr.readAsDataURL(file);
    });
  }

  /* ═══════════════════════════════════════════════════════════
     USER UI UPDATE
  ═══════════════════════════════════════════════════════════ */
  async function updateUserUI(authEvent) {
    const { data: { user } } = await supabase.auth.getUser();
    currentUser = user;

    const btnLogin      = document.getElementById('btnLogin');
    const deskAvatar    = document.getElementById('desktopAvatar');
    const mobProfileBtn = document.getElementById('mobProfileBtn');
    const mobAvatarWrap = document.getElementById('mobAvatarWrap');
    const mobAvatar     = document.getElementById('mobAvatar');

    if (user) {
      const { data: profile } = await supabase
        .from('profiles')
        .select('username,avatar_url,google_account_username,gmail_address,google_profile_image,first_login_date,last_login_date,login_count,ip_address_text,country,state,city')
        .eq('user_id', user.id)
        .maybeSingle();

      const username  = profile?.username  || user.user_metadata?.username  || user.email?.split('@')[0] || 'User';
      const avatarUrl = profile?.avatar_url || user.user_metadata?.avatar_url || DEFAULT_AVATAR;

      if (btnLogin)   btnLogin.style.display = 'none';
      if (deskAvatar) { deskAvatar.style.display = 'block'; deskAvatar.src = avatarUrl; }

      const ddAv  = document.getElementById('ddAvatarImg');
      const ddUn  = document.getElementById('ddUsername');
      if (ddAv) ddAv.src = avatarUrl;
      if (ddUn) ddUn.textContent = username;

      if (mobProfileBtn) mobProfileBtn.style.display = 'none';
      if (mobAvatarWrap) mobAvatarWrap.style.display = 'flex';
      if (mobAvatar)     mobAvatar.src = avatarUrl;

      const mobDdAv = document.getElementById('mobDdAvatarImg');
      const mobDdUn = document.getElementById('mobDdUsername');
      if (mobDdAv) mobDdAv.src = avatarUrl;
      if (mobDdUn) mobDdUn.textContent = username;

      // ─── OAuth redirect: pick up stashed geo & persist Google avatar ───
      await handleOAuthCallback(user, profile, authEvent);

      // t163: realtime subscriptions removed — the channels are no-ops now (see initRealtime below).

    } else {
      if (btnLogin)      btnLogin.style.display = '';
      if (deskAvatar)    deskAvatar.style.display = 'none';
      if (mobProfileBtn) mobProfileBtn.style.display = 'flex';
      if (mobAvatarWrap) mobAvatarWrap.style.display = 'none';
    }
  }

  /* ═══════════════════════════════════════════════════════════
     RECORD LOGIN  — updates last_login_date, login_count, IP/geo
     on every password sign-in.
  ═══════════════════════════════════════════════════════════ */
  async function recordLogin(userId) {
    // Uses an atomic Postgres RPC so login_count is never double-counted
    // even if the function is called twice (tab restore, strict-mode etc.).
    // t268: geo (IP/country/state/city) is now PASSED so logins refresh it —
    // the old code always sent NULLs, which is why profiles only ever had a
    // bare IP from the signup-time fallback. getUserGeo() caches per page
    // load and the ipapi-proxy worker caches per client IP for 1h, so this
    // adds at most one cheap worker call per login. COALESCE in the RPC
    // keeps existing values — a failed lookup never nulls stored geo.
    try {
      const now = new Date().toISOString();
      let geo = null;
      try { geo = await getUserGeo(); } catch (e) { geo = null; }
      // Atomic increment in one round-trip — no SELECT race.
      const { error } = await supabase.rpc('increment_login', {
        p_user_id:       userId,
        p_now:           now,
        p_ip:            geo?.ip            || null,
        p_country:       geo?.country       || null,
        p_country_code:  geo?.country_code  || null,
        p_state:         geo?.state         || null,
        p_city:          geo?.city          || null,
        p_local_tz:      geo?.local_timezone || null,
        p_utc_offset:    geo?.utc_offset    || null
      });
      if (error) {
        // RPC not deployed yet — fall back to safe client-side increment
        console.warn('[recordLogin] RPC failed, using fallback:', error.message);
        const { data: cur } = await supabase
          .from('profiles').select('login_count,first_login_date').eq('user_id', userId).maybeSingle();
        const patch = {
          last_login_date:  now,
          // COALESCE(login_count,0)+1 — never set to 1 if already > 0
          login_count:      (cur?.login_count != null ? cur.login_count + 1 : 1),
          first_login_date: cur?.first_login_date || now,
          updated_at:       now
        };
        await supabase.from('profiles').update(patch).eq('user_id', userId);
      }
    } catch (e) { console.warn('[recordLogin] failed:', e); }
  }

  /* ═══════════════════════════════════════════════════════════
     PERSIST AVATAR PERMANENTLY  — uploads chosen/Google avatar to
     Qencode media storage via /api/avatar-upload (server-side
     credentials). Objects are immutable and CDN-cached → URLs NEVER
     expire. Returns the new permanent URL.
  ═══════════════════════════════════════════════════════════ */
  async function persistAvatarPermanently(userId, sourceUrl) {
    if (!userId || !sourceUrl) return null;
    // Already on our CDN (device upload or collection pick)? Skip.
    if (sourceUrl.includes(AVATAR_CDN_HOST)) return sourceUrl;
    // Default avatar? Skip — defaults stay where they are (owner instruction).
    if (sourceUrl === DEFAULT_AVATAR) return sourceUrl;
    try {
      const resp = await fetch(sourceUrl, { mode: 'cors', credentials: 'omit' });
      if (!resp.ok) return sourceUrl;
      const blob = await resp.blob();
      const upload = await fetch(AVATAR_UPLOAD_URL, {
        method: 'POST',
        headers: {
          'Content-Type': blob.type || 'image/jpeg',
          'X-Uid': userId,
          'X-Filename': `avatar_${Date.now()}.jpg`,
        },
        body: blob,
      });
      const j = await upload.json().catch(() => ({}));
      if (!upload.ok || !j.ok || !j.url) {
        console.warn('[persistAvatar] upload failed:', upload.status, j.error || '');
        return sourceUrl;
      }
      const permanentUrl = j.url;
      // Update the profile row to use the permanent URL
      await supabase.from('profiles')
        .update({ avatar_url: permanentUrl, updated_at: new Date().toISOString() })
        .eq('user_id', userId);
      return permanentUrl;
    } catch (e) {
      console.warn('[persistAvatar] fetch failed (likely CORS):', e);
      return sourceUrl;
    }
  }

  /* ═══════════════════════════════════════════════════════════
     HANDLE OAUTH CALLBACK  — runs after Google OAuth redirect.
     • Grabs stashed geo from localStorage (set before the redirect).
     • Copies Google name/gmail/avatar_url into profile columns.
     • Downloads the Google avatar into our permanent bucket so
       it lives forever (Google's URL can disappear if the user
       changes their Google photo).
  ═══════════════════════════════════════════════════════════ */
  async function handleOAuthCallback(user, profile, authEvent) {
    if (!user) return;
    // Only run the login-count increment on a genuine new OAuth sign-in.
    // 'SIGNED_IN' fires on fresh login AND on page-load token refresh —
    // we distinguish them with a sessionStorage flag so refreshes don't
    // double-count. 'USER_UPDATED' and 'TOKEN_REFRESHED' are never logins.
    const isGenuineLogin = (authEvent === 'SIGNED_IN') &&
      !sessionStorage.getItem('aniumi_oauth_counted_' + user.id);
    if (isGenuineLogin) {
      sessionStorage.setItem('aniumi_oauth_counted_' + user.id, '1');
    }
    let geo = null;
    try { geo = JSON.parse(localStorage.getItem('aniumi_pending_geo') || 'null'); } catch(e){}
    try { localStorage.removeItem('aniumi_pending_geo'); } catch(e){}
    // Only fetch geo on sign-up (first login). If no stashed geo, skip it.
    // Login sessions don't need to re-collect geo data.
    const isFirstLogin = isGenuineLogin && (!profile?.login_count || profile.login_count === 0);
    if (!geo && isFirstLogin) {
      try { geo = await getUserGeo(); } catch(e) { geo = null; }
    } else if (!geo) {
      geo = null; // existing user login — skip geo fetch
    }

    const meta = user.user_metadata || {};
    const googleName  = meta.full_name || meta.name || null;
    const gmail       = meta.email || (user.email && user.email.endsWith('@gmail.com') ? user.email : null);
    const googleImg   = meta.avatar_url || meta.picture || null;
    const currentAvatar = profile?.avatar_url || googleImg || DEFAULT_AVATAR;

    const now = new Date().toISOString();
    /* t151 anti-feedback-loop gate — WHY THIS GUARD EXISTS:
       this function runs on EVERY updateUserUI(), including the realtime
       'profiles' callback (initRealtime) and every hourly TOKEN_REFRESHED.
       The patch below used to be UNCONDITIONAL (last_login_date/updated_at
       = now change every call), so: PATCH profiles -> realtime publishes the
       change -> initRealtime callback -> updateUserUI() -> handleOAuthCallback()
       -> another PATCH -> ... an infinite write loop while any signed-in tab
       is open. Live cost measured in pg_stat_statements (Oct 17-Nov 6):
       448,104 profiles UPDATEs + 448k GoTrue /user calls + 540k realtime
       messages -> Supabase Log Ingestion 347% and Egress 117% over quota.
       FIX: write ONLY on a genuine sign-in (counted once per tab via the
       sessionStorage flag above) or when a fill-if-missing Google field is
       actually still empty. Read-only paths (avatar render, realtime
       subscribe) are untouched. */
    const missingGoogleFields =
      (!profile?.google_account_username && googleName) ||
      (!profile?.gmail_address           && gmail)      ||
      (!profile?.google_profile_image    && googleImg);
    if (isGenuineLogin || missingGoogleFields) {
      const patch = {
        last_login_date:         now,
        google_account_username: profile?.google_account_username || googleName,
        gmail_address:           profile?.gmail_address           || gmail,
        google_profile_image:    profile?.google_profile_image    || googleImg,
        updated_at:              now
      };
      if (geo) {
        patch.ip_address_text = geo.ip             || null;
        patch.country         = geo.country        || null;
        patch.country_code    = geo.country_code   || null;
        patch.state           = geo.state          || null;
        patch.city            = geo.city           || null;
        patch.local_timezone  = geo.local_timezone || geo.timezone || null;
        patch.utc_offset      = geo.utc_offset     || null;
      }
      // Only increment login_count on a genuine new sign-in (not page refresh)
      if (isGenuineLogin) {
        if (profile?.login_count != null) {
          patch.login_count = profile.login_count + 1;
        } else {
          patch.login_count    = 1;
          patch.first_login_date = now;
          patch.account_created_at = now;
        }
      }
      try {
        await supabase.from('profiles').update(patch).eq('user_id', user.id);
      } catch (e) { console.warn('[handleOAuthCallback] update failed:', e); }
    }

    // Persist the Google avatar into the permanent bucket ONCE.
    const alreadyPermanent = currentAvatar && currentAvatar.includes(AVATAR_CDN_HOST);
    const isDefault        = currentAvatar === DEFAULT_AVATAR;
    if (!alreadyPermanent && !isDefault && googleImg) {
      // Use the original Google URL at higher resolution
      const hiRes = googleImg.replace(/=s\d+-c$/, '=s512-c');
      const permanentUrl = await persistAvatarPermanently(user.id, hiRes);
      // Live-update any visible avatar elements so the user immediately
      // sees the permanent copy.
      if (permanentUrl && permanentUrl !== currentAvatar) {
        ['desktopAvatar','mobAvatar','ddAvatarImg','mobDdAvatarImg','selectedAvatar'].forEach(id => {
          const el = document.getElementById(id);
          if (el) el.src = permanentUrl;
        });
      }
    }
  }

  /* ═══════════════════════════════════════════════════════════
     t163 — REALTIME SUBSCRIPTIONS REMOVED (kept as a no-op stub).
     WHY: every signed-in tab opened two postgres_changes channels
     ('profiles-realtime' + 'bookmarks-realtime'); each one makes the
     Supabase Realtime service poll realtime.list_changes against the
     DB continuously. Measured in pg_stat_statements (Oct 17-Nov 7):
     597,503 calls, 18.4 ms mean = 11,012 s (~3 h) of DB time, on a
     free-tier project that keeps IO-clamping into "Connection timed
     out" — this was one of the three standing drains (with the
     jikan-bulk cron and the ruri 5-min list rescans, both paused
     the same day).
     SAFETY: the callbacks only called updateUserUI() (which already
     runs on every page load, auth refresh and hourly TOKEN_REFRESHED)
     and dispatched 'aniumi:profile-changed' / 'aniumi:bookmark-'
     'changed' CustomEvents that had ZERO addEventListener consumers
     anywhere in the site. Nothing was rendered or written through
     these channels, so removing them cannot break any feature —
     profile + bookmarks still load fresh on every page via PostgREST.
     Server side, both tables were dropped from the supabase_realtime
     publication (reversible: ALTER PUBLICATION ... ADD TABLE).
  ═══════════════════════════════════════════════════════════ */
  function initRealtime(userId) {
    // intentional no-op since t163 — do not re-add realtime channels
    // without re-checking the Supabase IO budget first.
  }

  /* ═══════════════════════════════════════════════════════════
     hCAPTCHA RESET HELPER
  ═══════════════════════════════════════════════════════════ */
  function resetHCaptcha() {
    hcaptchaToken = '';
    try {
      // No-arg reset() resets ALL widgets — the only form that works reliably
      // across api.js versions. Passing DOM elements silently fails on some
      // builds: the checkbox keeps its green check while the token is already
      // consumed, so the next submit says "complete the captcha" even though
      // it still LOOKS verified (the stuck-state users had to reload to fix).
      if (window.hcaptcha) window.hcaptcha.reset();
    } catch(e) {
      // Fallback: legacy per-element reset
      try {
        document.querySelectorAll('.h-captcha').forEach(el => {
          try { window.hcaptcha.reset(el); } catch(e2) {}
        });
      } catch(e3) {}
    }
  }

  /* ═══════════════════════════════════════════════════════════
     DYNAMIC SEO METADATA SYSTEM (Hybrid Streaming Site)
     Professional SEO for Anime + Movies + TV Shows
     Inspired by: Mapplee, HydraHD, Cineby, ShuttleTV
     
     DUAL NICHE APPROACH:
     - Anime fans get anime-focused metadata
     - Movie/TV fans get movie/tv-focused metadata  
     - Home page targets BOTH audiences equally
  ═══════════════════════════════════════════════════════════ */
  
  const MetadataManager = {
    // Base configuration
    // t171 — brand unified to RuriStream everywhere (was Rowana/AniOcean mix)
    siteName: 'RuriStream',
    siteUrl: 'https://ruristream.vercel.app',
    logoUrl: 'https://i.postimg.cc/BvwTjXgv/image-359e594e.png',
    defaultImage: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
    twitterHandle: '',  // no verified handle — empty skips the twitter:site tag
    
    // ═══════════════════════════════════════════════════════
    // OG FLYER CARD IMAGES (Dynamic per page type)
    // Brand flyer used as the default OG image when a page has no art of its own
    // Size: 1200x630px (Facebook/Twitter standard OG image size)
    // ═══════════════════════════════════════════════════════
    flyerImages: {
      // MAIN FLYER - Your Canva design (used for most pages)
      // Design: Dark navy bg + anime posters left + "Rowana" cyan gradient + URL + pink buttons
      home: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
      
      // ANIME SECTION PAGES - Uses main brand flyer
      animeSection: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
      
      // MOVIES SECTION PAGES - Uses main brand flyer
      moviesSection: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
      
      // TV SHOWS SECTION PAGES - Uses main brand flyer
      tvSection: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
      
      // INFO/WATCH PAGES - NOT using flyer (will use dynamic poster detection or default)
      // TODO: User will design specific content page flyer later
      info: '',  // Empty = triggers detectPosterImage() or falls back to defaultImage
      
      // SEARCH RESULTS PAGE - Uses main brand flyer
      search: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg',
      
      // FALLBACK FLYER - For any unmatched/unknown pages
      fallback: 'https://i.postimg.cc/Fs8y8Wqh/Follow-Ani-Wind-Zone-x-profile-banner.jpg'
    },
    
    // Enable/disable dynamic poster detection for content pages
    // When true, tries to use actual anime/movie poster as OG image on info pages
    dynamicPosterDetection: true,
    
    // ═══════════════════════════════════════════════════════
    // CONTENT TYPE CONFIGURATIONS (Separate for each niche)
    // ═══════════════════════════════════════════════════════
    
    // ANIME-SPECIFIC METADATA (For anime niche users)
    animeMeta: {
      title: 'RuriStream · Watch Anime Online Free in HD · Sub & Dub',
      description: 'Watch anime online free in HD quality. Stream subbed and dubbed anime episodes with no ads and no signup required. From seasonal hits to classic series, movies & donghua — all in one place. The anime site that actually works.',
      keywords: 'watch anime online, free anime streaming, anime HD, dubbed anime, subbed anime, anime subtitles, anime episodes, no ads anime, anime movies, anime streaming site, watch anime free, anime online, english dub anime, japanese anime, korean anime, chinese anime, donghua, latest anime, seasonal anime, popular anime, anime recommendations, 1080p anime, anime streaming platform, best anime site',
      ogTitle: 'RuriStream · Watch Anime Online Free in HD · Sub & Dub',
      ogDescription: 'Stream subbed and dubbed anime in HD — no ads, no signup walls, no geo-blocks. Just pick a show and watch. Seasonal hits, classics, movies & dongua updated daily.',
      twitterTitle: 'RuriStream · Watch Anime Online Free in HD · Sub & Dub',
      twitterDescription: 'HD anime streaming that doesn\'t suck. No ad overload, no signup traps — just subbed & dubbed anime that plays when you click it.'
    },
    
    // MOVIE+TV SPECIFIC METADATA (For movie/tv niche users)
    movieTvMeta: {
      title: 'RuriStream · Watch Movies & TV Shows Online Free in HD',
      description: 'Watch movies and TV shows online free in HD quality. Stream the latest films, hit series, Netflix originals and blockbuster movies with no ads and no signup required. Your go-to destination for free movie streaming that actually works.',
      keywords: 'watch movies online, free movie streaming, movies HD, watch tv shows online, free tv series streaming, latest movies, new movies 2025 2026, netflix alternatives, free movies no signup, hd movies, tv shows streaming, binge watch, full movies online, movie streaming site, watch series free, cinema movies, action movies, comedy movies, drama series, best movie site',
      ogTitle: 'RuriStream · Watch Movies & TV Shows Online Free in HD',
      ogDescription: 'Stream movies and TV shows in HD — no ads, no signup walls, no geo-blocks. Latest releases, hit series, blockbusters updated daily. The streaming site that actually works.',
      twitterTitle: 'RuriStream · Watch Movies & TV Shows Online Free in HD',
      twitterDescription: 'Free movie & TV streaming that works. No ad overload, no signup traps — just movies and shows that play when you click them.'
    },
    
    // Page-specific metadata configurations
    pages: {
      // HOME PAGE (index.html) - HYBRID: Targets BOTH anime AND movie/TV audiences
      // t171 pattern: keyword-first (like MovieBox/AnimeSuge/Netnaija), ≤60 chars
      home: {
        title: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        description: 'Stream anime, movies and TV shows free in HD on RuriStream — sub & dub anime episodes, hit TV series and new movies in one place, no signup needed.',
        keywords: 'watch anime online, free anime streaming, watch movies online, free movie streaming, watch tv shows online, free tv series, anime HD, movies HD, dubbed anime, subbed anime, latest movies, new tv series, no ads streaming, anime movies, tv shows 2025 2026, netflix alternative, free streaming site, RuriStream, watch anime free, watch movies free, english dub anime, japanese anime, korean drama, chinese donghua, binge watch, 1080p streaming, hd movies online',
        ogTitle: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        ogDescription: 'Stream anime, movies and TV shows in HD — no ads, no signup walls. Sub & dub anime episodes, hit TV series, new movies. Updated daily.',
        twitterTitle: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        twitterDescription: 'The only streaming site you need. Anime (sub/dub), movies, TV shows — all free, all HD, no ads. Actually works.',
        type: 'website'
      },
      
      // ANIME SECTION PAGES (anime listings, genres, etc.)
      animeSection: {
        title: 'Anime · Watch Anime Online Free | RuriStream',
        description: 'Browse and watch thousands of anime series and movies online free in HD. Stream subbed and dubbed anime from Japan, Korea and China. Seasonal hits, classic series, and ongoing anime updated daily.',
        keywords: 'anime list, browse anime, anime genres, anime categories, subbed anime, dubbed anime, anime series, anime movies, japanese anime, korean anime, chinese anime donghua, seasonal anime, ongoing anime, completed anime, anime recommendations, watch anime free, anime streaming',
        ogTitle: 'Anime · Watch Anime Online Free in HD | RuriStream',
        ogDescription: 'Thousands of free anime to stream in HD. Subbed, dubbed, movies, series — from Japan, Korea & China. Updated daily.',
        twitterTitle: 'Free Anime Streaming · Sub & Dub HD | RuriStream',
        twitterDescription: 'Browse thousands of anime. Subbed, dubbed, movies, series. All free, all HD. Start watching now.',
        type: 'website'
      },
      
      // MOVIES SECTION PAGES (movie listings, genres, etc.)
      moviesSection: {
        title: 'Movies · Watch Movies Online Free | RuriStream',
        description: 'Watch movies online free in HD. Stream the latest Hollywood blockbusters, action films, comedies, dramas, horror movies and international cinema. New releases added daily with no ads and no signup required.',
        keywords: 'watch movies online, free movies, latest movies, new movies 2025 2026, hollywood movies, action movies, comedy movies, drama movies, horror movies, thriller movies, romance movies, sci-fi movies, netflix movies, disney movies, marvel movies, dc movies, anime movies, animated movies, hd movies, cinema movies, full movies online',
        ogTitle: 'Movies · Watch Movies Online Free in HD | RuriStream',
        ogDescription: 'Stream thousands of movies free in HD. New releases, blockbusters, classics, international films. No ads, no signup.',
        twitterTitle: 'Free Movie Streaming · HD Movies Online | RuriStream',
        twitterDescription: 'Latest movies, blockbusters, classics — all free in HD. No ads, no signup. Start watching now.',
        type: 'website'
      },
      
      // TV SHOWS SECTION PAGES
      tvSection: {
        title: 'TV Shows · Watch Series Online Free | RuriStream',
        description: 'Watch TV shows and series online free in HD. Binge-watch the latest hit series, Netflix originals, HBO shows, crime dramas, sitcoms and reality TV. Full seasons with no ads and no signup required.',
        keywords: 'watch tv shows online, free tv series, tv shows streaming, binge watch, latest tv series, netflix shows, hbo series, crime dramas, sitcoms, reality tv, documentary series, anime series, korean drama, full seasons, tv episodes, watch series free, television shows, popular tv shows, new series 2025 2026',
        ogTitle: 'TV Shows · Watch Series Online Free in HD | RuriStream',
        ogDescription: 'Binge-watch hit TV series free in HD. Latest shows, full seasons, no ads, no signup. Start watching now.',
        twitterTitle: 'Free TV Show Streaming · Binge Watch Series | RuriStream',
        twitterDescription: 'Hit series, full seasons, latest episodes — all free in HD. Perfect for binge-watching.',
        type: 'website'
      },
      
      // BROWSE PAGE (browse.html — serves /browse, /genre/*, /country/*, /type/*,
      // /status/*, /latest-updates; t171)
      browse: {
        title: 'Browse Anime, Movies & TV Shows in HD - RuriStream',
        description: 'Browse and filter every anime, TV show and movie on RuriStream by genre, season, year, studio, status and more. Free HD streaming, no signup.',
        keywords: 'browse anime, browse movies, browse tv shows, anime list, movie catalog, tv series list, filter anime by genre, anime by year, watch anime free, RuriStream catalog',
        ogTitle: 'Browse Anime, Movies & TV Shows in HD - RuriStream',
        ogDescription: 'Every anime, TV show and movie on RuriStream — filter by genre, season, year, studio and status. Free in HD.',
        twitterTitle: 'Browse Anime, Movies & TV Shows in HD - RuriStream',
        twitterDescription: 'Filter the full RuriStream catalog — anime, TV shows and movies, free in HD.',
        type: 'website'
      },
      
      // SCHEDULE PAGE (schedule.html — /schedule; t171)
      schedule: {
        title: 'Airing Schedule - RuriStream',
        description: 'Weekly anime airing schedule with exact broadcast times in your local timezone — filter by format, browse day by day, never miss an episode.',
        keywords: 'anime schedule, anime airing schedule, anime calendar, today anime episodes, weekly anime schedule, new anime episodes, RuriStream schedule',
        ogTitle: 'Airing Schedule - RuriStream',
        ogDescription: 'What airs today and this week — the full anime airing schedule with countdowns, free in HD on RuriStream.',
        twitterTitle: 'Airing Schedule - RuriStream',
        twitterDescription: 'The full anime airing schedule — today and this week, free in HD on RuriStream.',
        type: 'website'
      },
      
      // LATEST UPDATES (direct latest-updates.html file; the /latest-updates
      // route serves browse.html with view=latest-updates; t171)
      latest: {
        title: 'Latest Anime Updates - RuriStream',
        description: 'Newly added anime, movies and TV shows on RuriStream — the newest episodes and releases, updated continuously. Watch free in HD.',
        keywords: 'latest anime updates, new anime episodes, recently added anime, new releases, latest episodes, anime new season, RuriStream latest',
        ogTitle: 'Latest Anime Updates - RuriStream',
        ogDescription: 'The newest episodes and releases on RuriStream — updated continuously. Watch free in HD.',
        twitterTitle: 'Latest Anime Updates - RuriStream',
        twitterDescription: 'Newly added anime, movies and TV shows — updated continuously, free in HD.',
        type: 'website'
      },
      
      // INFO PAGE (info.html) - INTERIM metadata from the URL slug while the
      // show payload loads; applyInfoMeta() in info.html writes the final
      // metadata (real title, year, season, Anime/TV/Movie wording, real
      // overview sentence, real art) once data is in. t171.
      // t172 — info pages must NOT say "Watch": a watch page does not exist
      // yet and users/search engines must not be told this is one
      // (tsukuyomi/mkissa reference pattern: "<title> - Anime Details").
      info: {
        titleTemplate: '{title} - {type} Details & Cast - RuriStream',
        descriptionTemplate: '{title} — {type} details, cast and characters on RuriStream.',
        keywordsTemplate: '{title}, {title} details, {title} cast, {title} characters, {title} episodes, {type} details, RuriStream',
        ogTitleTemplate: '{title} - {type} Details & Cast - RuriStream',
        ogDescriptionTemplate: '{title} — {type} details, cast and characters on RuriStream.',
        twitterTitleTemplate: '{title} - {type} Details & Cast - RuriStream',
        twitterDescriptionTemplate: '{title} — {type} details, cast and characters on RuriStream.',
        type: 'video.other' // interim; applyInfoMeta refines to video.movie / video.tv_show
      },
      
      // SEARCH RESULTS PAGE (browse.html at /search?q=…)
      search: {
        titleTemplate: 'Search Results for "{query}" - RuriStream',
        descriptionTemplate: 'Search results for "{query}" on RuriStream. Find and watch anime, movies and TV shows matching your search. Free HD streaming with no ads.',
        keywordsTemplate: '{query}, watch {query} online, {query} streaming, {query} free, search anime, search movies, search tv shows, RuriStream search',
        ogTitleTemplate: '"{query}" - Search Results | RuriStream',
        ogDescriptionTemplate: 'Find "{query}" and stream free on RuriStream. Anime, movies, TV shows — all in HD.',
        twitterTitleTemplate: 'Search: "{query}" | RuriStream',
        twitterDescriptionTemplate: 'Search results for "{query}" on RuriStream. Watch free in HD.',
        type: 'website'
      },
      
      // GENERIC FALLBACK
      fallback: {
        title: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        description: 'Stream anime, movies and TV shows free in HD on RuriStream — no ads, no signup required.',
        keywords: 'streaming, watch online, free movies, free anime, free tv shows, HD streaming, RuriStream, no ads streaming',
        ogTitle: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        ogDescription: 'Your streaming destination. Anime, movies, TV shows in HD. No ads, no signup.',
        twitterTitle: 'Watch Free Anime, Movies & TV Shows in HD - RuriStream',
        twitterDescription: 'Stream anime, movies and TV shows free on RuriStream. HD quality, no ads.',
        type: 'website'
      }
    },
    
    // Detect current page type from URL - Enhanced for hybrid content
    detectPageType: function() {
      const path = window.location.pathname.toLowerCase();
      const url = window.location.href.toLowerCase();
      
      // Home page
      if (path === '/' || path === '/index.html' || path.endsWith('/') || path.includes('index')) {
        return 'home';
      }
      
      // Search results page
      if (path.includes('search') || url.includes('?q=') || url.includes('?s=')) {
        return 'search';
      }
      
      // Individual content pages (info/watch)
      if (path.includes('info') || path.includes('watch') || path.includes('play')) {
        return 'info';
      }
      
      // t171 — Browse page (also /genre/*, /country/*, /type/*, /status/*,
      // /latest-updates; /search was matched above)
      if (path.includes('browse')) {
        return 'browse';
      }
      
      // t171 — schedule + latest-updates pages (no longer falling through to
      // the generic fallback title that masked them as the home page)
      if (path.includes('schedule')) {
        return 'schedule';
      }
      if (path.includes('latest')) {
        return 'latest';
      }
      
      // Anime section pages
      if (path.includes('/anime') || path.includes('animelist') || path.includes('anime-list')) {
        return 'animeSection';
      }
      
      // Movies section pages
      if (path.includes('/movie') || path.includes('/movies') || path.includes('film') || path.includes('cinema')) {
        return 'moviesSection';
      }
      
      // TV shows section pages
      if (path.includes('/tv') || path.includes('/show') || path.includes('/series') || path.includes('television')) {
        return 'tvSection';
      }
      
      return 'fallback';
    },
    
    // Extract show info from URL for dynamic pages - Enhanced for hybrid content
    extractShowInfo: function() {
      const url = window.location.href.toLowerCase();
      const urlParams = new URLSearchParams(window.location.search);
      const pathParts = window.location.pathname.split('/').filter(p => p);
      
      // Try to get title from URL
      let title = '';
      let type = 'Show';  // Default generic
      
      // Determine content type from URL path
      const pathStr = window.location.pathname.toLowerCase();
      if (pathStr.includes('/movie') || pathStr.includes('/film') || pathStr.includes('/cinema')) {
        type = 'Movie';
      } else if (pathStr.includes('/tv') || pathStr.includes('/show') || pathStr.includes('/series')) {
        type = 'TV Series';
      } else if (pathStr.includes('/anime') || url.includes('anime') || url.includes('donghua')) {
        type = 'Anime';
      }
      
      // From URL slug (e.g., /info/anime/jikan-12345/my-hero-academia)
      // t172 — capitalize at word starts only, so slug words like
      // "journey-s-end" never render as "Journey'S End"
      if (pathParts.length > 0) {
        const lastPart = pathParts[pathParts.length - 1];
        if (lastPart && !lastPart.match(/^[0-9]+$/) && !lastPart.endsWith('.html')) {
          title = lastPart.replace(/-/g, ' ').replace(/(^|[\s])(\S)/g, (m, p, c) => p + c.toUpperCase());
        }
      }
      
      // Try to get from query params
      if (!title) {
        title = urlParams.get('title') || urlParams.get('name') || urlParams.get('q') || '';
      }
      
      // Fallback: try to get from page title element or h1
      if (!title) {
        // Try document title first — but never when it is a site-branded shell
        // ("Loading... | RuriStream") or a final metadata title; the slug/h1
        // below is the useful source then (t171)
        if (document.title && !document.title.includes('RuriStream') && !document.title.includes('Loading')) {
          title = document.title.trim();
        }
        // Try h1 element
        if (!title) {
          const h1 = document.querySelector('h1');
          if (h1) title = h1.textContent.trim();
        }
      }
      
      // Generate contextual meta description based on type
      let meta = '';
      if (title) {
        switch(type) {
          case 'Movie':
            meta = `${title} movie details, cast and synopsis on RuriStream.`;
            break;
          case 'TV Series':
            meta = `${title} TV series details, cast and episode guide on RuriStream.`;
            break;
          case 'Anime':
            meta = `${title} anime details, cast and characters on RuriStream.`;
            break;
          default:
            meta = `Title details, cast and characters on RuriStream.`;
        }
      }
      
      return {
        title: title || 'This Content',
        type: type,
        meta: meta
      };
    },
    
    // ═══════════════════════════════════════════════════════
    // DYNAMIC OG IMAGE SELECTION (Flyer Card System)
    // Automatically selects the best OG image for each page type
    // Priority: Page-specific flyer > Dynamic poster > Default
    // ═══════════════════════════════════════════════════════
    getOgImage: function() {
      const pageType = this.detectPageType();
      
      // 1. Try to get page-specific flyer image first
      const flyerUrl = this.flyerImages[pageType] || this.flyerImages.fallback;
      
      // 2. For info/content pages, try to detect actual poster image
      if (pageType === 'info' && this.dynamicPosterDetection) {
        const posterImage = this.detectPosterImage();
        if (posterImage) {
          console.log('[MetadataManager] 🖼️ Using dynamic poster for OG:', posterImage);
          return posterImage;
        }
      }
      
      // 3. If flyer URL is placeholder (not uploaded yet), fall back to default
      if (flyerUrl && !flyerUrl.includes('YOUR_')) {
        console.log('[MetadataManager] 📄 Using flyer image for', pageType, ':', flyerUrl);
        return flyerUrl;
      }
      
      // 4. Final fallback to default image
      console.log('[MetadataManager] 🖼️ Using default OG image');
      return this.defaultImage;
    },
    
    // Detect poster/image from current page for content pages
    // Looks for: og:image already set, poster img, hero background, etc.
    detectPosterImage: function() {
      // Method 1: Check for existing og:image (set by server or earlier script)
      const existingOg = document.querySelector('meta[property="og:image"]');
      if (existingOg && existingOg.content && !existingOg.content.includes('postimg.cc/BvwTjXgv')) {
        return existingOg.content;
      }
      
      // Method 2: Look for poster image element (common patterns)
      const posterSelectors = [
        'img.poster-img',
        'img.content-poster',
        'img.show-poster',
        '.poster-image img',
        '.show-poster img',
        '[data-poster]',
        '.hero-slider .slide[style*="background"]',
        '#bannerImg',
        '.info-banner img',
        '.content-banner img'
      ];
      
      for (const selector of posterSelectors) {
        const el = document.querySelector(selector);
        if (el) {
          // Handle background images
          if (el.style && el.style.backgroundImage) {
            const match = el.style.backgroundImage.match(/url\(["']?(.*?)["']?\)/);
            if (match && match[1]) return match[1];
          }
          // Handle img src
          if (el.src && el.src.startsWith('http') && !el.src.includes('avatar') && !el.src.includes('icon')) {
            return el.src;
          }
          // Handle data attribute
          if (el.dataset && el.dataset.poster) {
            return el.dataset.poster;
          }
        }
      }
      
      // Method 3: Try to get from Open Graph data in page (if any)
      const jsonLd = document.querySelector('script[type="application/ld+json"]');
      if (jsonLd) {
        try {
          const data = JSON.parse(jsonLd.textContent);
          if (data.thumbnailUrl) return data.thumbnailUrl;
          if (data.image) return data.image;
          if (Array.isArray(data)) {
            for (const item of data) {
              if (item.thumbnailUrl) return item.thumbnailUrl;
              if (item.image) return item.image;
            }
          }
        } catch (e) { /* ignore parse errors */ }
      }
      
      // Method 4: Get largest image on page (heuristic)
      const images = Array.from(document.querySelectorAll('img[src*="tmdb"], img[src*="anilist"], img[src*="fanart"], img[src*="poster"]'));
      if (images.length > 0) {
        // Return the largest image by area (best candidate for poster)
        images.sort((a, b) => (b.naturalWidth * b.naturalHeight) - (a.naturalWidth * a.naturalHeight));
        return images[0].src;
      }
      
      return null; // No poster detected
    },
    
    // Template helper - replace {var} with actual values
    applyTemplate: function(template, data) {
      if (!template) return '';
      return template.replace(/\{(\w+)\}/g, (match, key) => {
        return data[key] !== undefined ? data[key] : match;
      });
    },
    
    // Get metadata for current page - Enhanced for hybrid + search
    getMetadata: function() {
      const pageType = this.detectPageType();
      let config = this.pages[pageType] || this.pages.fallback;
      
      // Dynamic metadata for info/show pages
      if (pageType === 'info') {
        const showInfo = this.extractShowInfo();
        return {
          title: this.applyTemplate(config.titleTemplate, showInfo),
          description: this.applyTemplate(config.descriptionTemplate, showInfo),
          keywords: this.applyTemplate(config.keywordsTemplate, showInfo),
          ogTitle: this.applyTemplate(config.ogTitleTemplate, showInfo),
          ogDescription: this.applyTemplate(config.ogDescriptionTemplate, showInfo),
          twitterTitle: this.applyTemplate(config.twitterTitleTemplate, showInfo),
          twitterDescription: this.applyTemplate(config.twitterDescriptionTemplate, showInfo),
          type: config.type,
          image: this.getOgImage(),  // Dynamic: poster or flyer
          url: window.location.href
        };
      }
      
      // Dynamic metadata for search pages
      if (pageType === 'search') {
        const query = new URLSearchParams(window.location.search).get('q') || 
                     new URLSearchParams(window.location.search).get('s') || 
                     'content';
        const searchData = { query: query };
        return {
          title: this.applyTemplate(config.titleTemplate, searchData),
          description: this.applyTemplate(config.descriptionTemplate, searchData),
          keywords: this.applyTemplate(config.keywordsTemplate, searchData),
          ogTitle: this.applyTemplate(config.ogTitleTemplate, searchData),
          ogDescription: this.applyTemplate(config.ogDescriptionTemplate, searchData),
          twitterTitle: this.applyTemplate(config.twitterTitleTemplate, searchData),
          twitterDescription: this.applyTemplate(config.twitterDescriptionTemplate, searchData),
          type: config.type,
          image: this.getOgImage(),  // Dynamic: search flyer or default
          url: window.location.href
        };
      }
      
      // Static metadata for section/fallback pages
      return {
        title: config.title,
        description: config.description,
        keywords: config.keywords,
        ogTitle: config.ogTitle,
        ogDescription: config.ogDescription,
        twitterTitle: config.twitterTitle,
        twitterDescription: config.twitterDescription,
        type: config.type,
        image: this.getOgImage(),  // Dynamic: page-specific flyer or default
        url: this.siteUrl
      };
    },
    
    // Create JSON-LD structured data - Enhanced for hybrid streaming site
    createJsonLd: function(meta) {
      const pageType = this.detectPageType();
      
      // For individual content pages (movies, anime, tv shows)
      if (pageType === 'info') {
        const showInfo = this.extractShowInfo();
        const schemaType = showInfo.type === 'Movie' ? 'Movie' : 
                          showInfo.type === 'TV Series' ? 'TVSeries' : 
                          showInfo.type === 'Anime' ? 'TVSeries' : 'VideoObject';
        
        return [{
          '@context': 'https://schema.org',
          '@type': schemaType,
          name: meta.title.replace(/\s*[-|].*$/, '').trim(),
          description: meta.description,
          thumbnailUrl: meta.image,
          url: meta.url,
          publisher: {
            '@type': 'Organization',
            name: this.siteName,
            logo: {
              '@type': 'ImageObject',
              url: this.logoUrl
            }
          },
          ...(schemaType === 'Movie' ? {
            dateCreated: new Date().toISOString(),
            genre: 'Streaming'
          } : {}),
          ...(schemaType === 'TVSeries' ? {
            numberOfEpisodes: 1,
            containsSeason: {
              '@type': 'CreativeWorkSeason',
              seasonNumber: 1
            }
          } : {})
        }];
      }
      
      // For home page - WebSite + Organization schemas (Miruro-style + HydraHD benefits)
      // Pattern: Comprehensive structured data like Cineby/Mapplee
      return [
        {
          '@context': 'https://schema.org',
          '@type': 'WebSite',
          name: this.siteName,
          alternateName: ['RuriStream', 'Ruristream'],
          url: this.siteUrl,
          description: meta.description,
          inLanguage: ['en-US', 'ja', 'ko'],  // Multi-language support like Cineby
          potentialAction: {
            '@type': 'SearchAction',
            target: {
              '@type': 'EntryPoint',
              urlTemplate: this.siteUrl + '/?q={search_term_string}'
            },
            'query-input': 'required name=search_term_string'
          }
        },
        {
          '@context': 'https://schema.org',
          '@type': 'Organization',
          name: this.siteName,
          url: this.siteUrl,
          logo: {
            '@type': 'ImageObject',
            url: this.logoUrl,
            width: 1024,
            height: 1024
          },
          description: 'Free HD streaming platform for anime, movies and TV shows. Subbed & dubbed content, no ads, no signup required.',
          sameAs: [],
          knowsAbout: ['Anime Streaming', 'Movie Streaming', 'TV Show Streaming', 'Japanese Animation', 'Korean Drama', 'Hollywood Movies']
        },
        {
          '@context': 'https://schema.org',
          '@type': 'WebApplication',
          name: this.siteName,
          url: this.siteUrl,
          applicationCategory: 'Multimedia Application',
          operatingSystem: 'Any',
          offers: {
            '@type': 'Offer',
            price: '0',
            priceCurrency: 'USD'
          }
          // t171 — fabricated aggregateRating (4.8/15000) removed: self-serving
          // review markup without real, user-visible reviews violates Google's
          // structured-data guidelines and risks a manual action
        }
      ];
    },
    
    // Inject/update a meta tag
    setMetaTag: function(name, value, attribute = 'name') {
      if (!value) return;
      
      let tag = document.querySelector(`meta[${attribute}="${name}"]`);
      if (!tag) {
        tag = document.createElement('meta');
        tag.setAttribute(attribute, name);
        document.head.appendChild(tag);
      }
      tag.setAttribute('content', value);
    },
    
    // Inject/update Open Graph tag
    setOgTag: function(property, value) {
      if (!value) return;
      
      let tag = document.querySelector(`meta[property="${property}"]`);
      if (!tag) {
        tag = document.createElement('meta');
        tag.setAttribute('property', property);
        document.head.appendChild(tag);
      }
      tag.setAttribute('content', value);
    },
    
    // Main injection function
    inject: function() {
      // t273 — legal.html owns its final metadata (per-document title for
      // /terms-&-Condition and /privacy-policy, written by its own render
      // code and refreshed on every tab switch). It stamps
      // dataset.legalMeta='1' in <head> BEFORE shared.js executes, so both
      // the initial injection below and the pushState re-injection skip it
      // entirely instead of clobbering the doc title with the fallback.
      if (document.documentElement.dataset && document.documentElement.dataset.legalMeta === '1') return;
      // t171 — pages that own their final metadata must not be clobbered by a
      // late re-inject: info.html stamps dataset.infoMeta once applyInfoMeta()
      // has written the per-show metadata; browse.html stamps dataset.browseTitle
      // in updateHeading(). For those, only the title assignment is skipped —
      // description/OG stay safe to refresh since browse/info keep them static.
      const infoFinal = document.documentElement.dataset && document.documentElement.dataset.infoMeta === '1';
      const browseFinal = document.documentElement.dataset && document.documentElement.dataset.browseTitle === '1';
      const pt = this.detectPageType();
      // browse.html owns the tab title on ALL its routes (/browse, /search,
      // /latest-updates, /genre/* …) once updateHeading() has run
      const skipTitle = (pt === 'info' && infoFinal) ||
                        (browseFinal && (pt === 'browse' || pt === 'search' || pt === 'latest'));
      const meta = this.getMetadata();
      
      // Basic meta tags
      if (!skipTitle) document.title = meta.title;
      this.setMetaTag('description', meta.description);
      this.setMetaTag('keywords', meta.keywords);
      this.setMetaTag('author', this.siteName);
      this.setMetaTag('robots', 'index, follow, max-image-preview:large, max-snippet:-1, max-video-preview:-1');
      
      // Theme colors
      this.setMetaTag('theme-color', '#0B0E19');
      this.setMetaTag('msapplication-TileColor', '#0B0E19');
      this.setMetaTag('color-scheme', 'dark light');
      
      // Mobile web app
      this.setMetaTag('mobile-web-app-capable', 'yes');
      this.setMetaTag('apple-mobile-web-app-capable', 'yes');
      this.setMetaTag('apple-mobile-web-app-status-bar-style', 'black-translucent');
      this.setMetaTag('apple-mobile-web-app-title', this.siteName);
      
      // Canonical URL
      let canonical = document.querySelector('link[rel="canonical"]');
      if (!canonical) {
        canonical = document.createElement('link');
        canonical.rel = 'canonical';
        document.head.appendChild(canonical);
      }
      canonical.href = meta.url;
      
      // Open Graph tags (Miruro-style complete)
      this.setOgTag('og:type', meta.type);
      this.setOgTag('og:url', meta.url);
      this.setOgTag('og:title', meta.ogTitle);
      this.setOgTag('og:description', meta.ogDescription);
      this.setOgTag('og:image', meta.image);
      this.setOgTag('og:image:width', '1200');
      this.setOgTag('og:image:height', '630');
      this.setOgTag('og:site_name', this.siteName);
      this.setOgTag('og:locale', 'en_US');
      
      // Twitter Card tags (Complete)
      this.setMetaTag('twitter:card', 'summary_large_image', 'name');
      this.setMetaTag('twitter:url', meta.url, 'name');
      this.setMetaTag('twitter:title', meta.twitterTitle, 'name');
      this.setMetaTag('twitter:description', meta.twitterDescription, 'name');
      this.setMetaTag('twitter:image', meta.image, 'name');
      if (this.twitterHandle) {
        this.setMetaTag('twitter:site', this.twitterHandle, 'name');
      }
      
      // JSON-LD Structured Data
      let jsonLd = document.querySelector('script[type="application/ld+json"]');
      if (!jsonLd) {
        jsonLd = document.createElement('script');
        jsonLd.type = 'application/ld+json';
        document.head.appendChild(jsonLd);
      }
      jsonLd.textContent = JSON.stringify(this.createJsonLd(meta));
      
      console.log('[MetadataManager] ✓ Injected SEO metadata for page:', this.detectPageType());
    }
  };

  // Auto-inject metadata on DOM ready
  MetadataManager.inject();
  
  // Also re-inject on SPA-style navigation, but never clobber a page that
  // already wrote its own final metadata (t171 — browse pushes state on every
  // filter/pagination change and then sets its own heading title)
  const originalPushState = history.pushState;
  history.pushState = function() {
    originalPushState.apply(this, arguments);
    setTimeout(() => {
      const infoFinal = document.documentElement.dataset && document.documentElement.dataset.infoMeta === '1';
      if (infoFinal) return;
      MetadataManager.inject();
    }, 100);
  };

  /* ═══════════════════════════════════════════════════════════
     ADAPTIVE COLOR ENGINE (Text Glow Effect)
     Canvas-based color sampling for hero slider titles
     Samples dominant colors and applies intelligent text glow
  ═══════════════════════════════════════════════════════════ */
  
  const AdaptiveColorEngine = {
    canvas: null,
    ctx: null,
    cache: new Map(), // Cache sampled colors to avoid re-processing
    
    init: function() {
      // Create canvas element if it doesn't exist
      this.canvas = document.getElementById('adaptiveColorCanvas');
      if (!this.canvas) {
        this.canvas = document.createElement('canvas');
        this.canvas.id = 'adaptiveColorCanvas';
        this.canvas.style.display = 'none';
        document.body.appendChild(this.canvas);
      }
      this.ctx = this.canvas.getContext('2d', { willReadFrequently: true });
    },

    /**
     * Sample colors from image area behind title position
     * @param {string} imageUrl - Background image URL
     * @param {object} options - Sampling config
     * @returns {Promise<object>} Color analysis results
     */
    sampleImage: async function(imageUrl, options = {}) {
      const {
        sampleRegion = 'bottomLeft',
        sampleSize = 120,
        downsample = 4
      } = options;

      // Check cache first
      const cacheKey = `${imageUrl}_${sampleRegion}_${sampleSize}`;
      if (this.cache.has(cacheKey)) {
        return this.cache.get(cacheKey);
      }

      // Ensure initialized
      if (!this.ctx) this.init();

      return new Promise((resolve, reject) => {
        const img = new Image();
        img.crossOrigin = 'anonymous';
        
        img.onload = () => {
          try {
            // Set canvas size (downsampled for performance)
            const w = Math.floor(img.width / downsample);
            const h = Math.floor(img.height / downsample);
            this.canvas.width = w;
            this.canvas.height = h;
            
            // Draw image to canvas
            this.ctx.drawImage(img, 0, 0, w, h);
            
            // Determine sample region coordinates (bottom-left where title sits)
            let sx, sy, sw, sh;
            
            switch(sampleRegion) {
              case 'bottomLeft':
                sw = Math.min(sampleSize, w * 0.5);
                sh = Math.min(sampleSize, h * 0.35);
                sx = w * 0.05;
                sy = h - sh - h * 0.05;
                break;
              case 'center':
              default:
                sw = Math.min(sampleSize, w * 0.4);
                sh = Math.min(sampleSize, h * 0.4);
                sx = (w - sw) / 2;
                sy = (h - sh) / 2;
            }

            // Get pixel data
            const imageData = this.ctx.getImageData(sx, sy, sw, sh);
            const analysis = this.analyzePixels(imageData.data);
            
            // Cache result
            this.cache.set(cacheKey, analysis);
            resolve(analysis);
          } catch (e) {
            reject(e);
          }
        };
        
        img.onerror = () => {
          // Return fallback on error
          resolve({
            average: { r: 100, g: 130, b: 170 },
            dominant: { r: 100, g: 130, b: 170 },
            dominantHue: 210,
            luminance: 0.4,
            saturation: 0.5,
            error: true
          });
        };
        
        img.src = imageUrl;
      });
    },

    /**
     * Analyze pixel data to extract color information
     */
    analyzePixels: function(pixels) {
      const totalPixels = pixels.length / 4;
      
      let rTotal = 0, gTotal = 0, bTotal = 0;
      let maxSaturation = 0;
      let brightestPixel = { r: 0, g: 0, b: 0, brightness: 0 };
      let darkestPixel = { r: 255, g: 255, b: 255, brightness: Infinity };
      
      // Color histogram for finding dominant hue
      const hueBuckets = {};
      
      for (let i = 0; i < pixels.length; i += 4) {
        const r = pixels[i];
        const g = pixels[i + 1];
        const b = pixels[i + 2];
        
        // Skip very transparent or very dark/bright pixels
        if (pixels[i + 3] < 128) continue;
        
        rTotal += r;
        gTotal += g;
        bTotal += b;
        
        // Convert to HSL
        const hsl = this.rgbToHsl(r, g, b);
        
        // Track saturation (excluding extreme lightness)
        if (hsl.s > maxSaturation && hsl.l > 0.1 && hsl.l < 0.9) {
          maxSaturation = hsl.s;
        }
        
        // Track brightest and darkest
        if (hsl.l > brightestPixel.brightness) {
          brightestPixel = { r, g, b, brightness: hsl.l };
        }
        if (hsl.l < darkestPixel.brightness) {
          darkestPixel = { r, g, b, brightness: hsl.l };
        }
        
        // Bucket by hue (quantized to 30-degree segments)
        const hueBucket = Math.floor(hsl.h / 30) * 30;
        if (!hueBuckets[hueBucket]) {
          hueBuckets[hueBucket] = { count: 0, r: 0, g: 0, b: 0 };
        }
        hueBuckets[hueBucket].count++;
        hueBuckets[hueBucket].r += r;
        hueBuckets[hueBucket].g += g;
        hueBuckets[hueBucket].b += b;
      }
      
      // Calculate averages
      const avgR = Math.round(rTotal / totalPixels);
      const avgG = Math.round(gTotal / totalPixels);
      const avgB = Math.round(bTotal / totalPixels);
      
      // Find dominant hue bucket
      let dominantHue = 0;
      let dominantHueCount = 0;
      let dominantColor = { r: avgR, g: avgG, b: avgB };
      
      for (const [hue, data] of Object.entries(hueBuckets)) {
        if (data.count > dominantHueCount) {
          dominantHueCount = data.count;
          dominantHue = parseInt(hue);
          dominantColor = {
            r: Math.round(data.r / data.count),
            g: Math.round(data.g / data.count),
            b: Math.round(data.b / data.count)
          };
        }
      }
      
      // Calculate luminance
      const luminance = this.calculateLuminance(avgR, avgG, avgB);
      
      return {
        average: { r: avgR, g: avgG, b: avgB },
        dominant: dominantColor,
        dominantHue: dominantHue,
        brightest: brightestPixel,
        darkest: darkestPixel,
        luminance: luminance,
        saturation: maxSaturation,
        pixelCount: totalPixels
      };
    },

    /**
     * RGB to HSL conversion
     */
    rgbToHsl: function(r, g, b) {
      r /= 255; g /= 255; b /= 255;
      const max = Math.max(r, g, b), min = Math.min(r, g, b);
      let h, s, l = (max + min) / 2;

      if (max === min) {
        h = s = 0;
      } else {
        const d = max - min;
        s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
        switch (max) {
          case r: h = ((g - b) / d + (g < b ? 6 : 0)) / 6; break;
          case g: h = ((b - r) / d + 2) / 6; break;
          case b: h = ((r - g) / d + 4) / 6; break;
        }
      }
      return { h: h * 360, s, l };
    },

    /**
     * HSL to RGB conversion
     */
    hslToRgb: function(h, s, l) {
      h /= 360;
      let r, g, b;

      if (s === 0) {
        r = g = b = l;
      } else {
        const hue2rgb = (p, q, t) => {
          if (t < 0) t += 1;
          if (t > 1) t -= 1;
          if (t < 1/6) return p + (q - p) * 6 * t;
          if (t < 1/2) return q;
          if (t < 2/3) return p + (q - p) * (2/3 - t) * 6;
          return p;
        };
        const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
        const p = 2 * l - q;
        r = hue2rgb(p, q, h + 1/3);
        g = hue2rgb(p, q, h);
        b = hue2rgb(p, q, h - 1/3);
      }

      return {
        r: Math.round(r * 255),
        g: Math.round(g * 255),
        b: Math.round(b * 255)
      };
    },

    /**
     * Calculate perceived luminance (0-1)
     */
    calculateLuminance: function(r, g, b) {
      return (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    },

    /**
     * Generate text glow color based on image analysis
     * Returns CSS rgba string for text-shadow
     */
    getGlowColor: function(analysis) {
      if (analysis.error) {
        // Fallback glow for errors
        return 'rgba(66, 153, 225, 0.7)'; // Blue glow
      }

      const { dominant, dominantHue, saturation, luminance } = analysis;
      const hsl = this.rgbToHsl(dominant.r, dominant.g, dominant.b);
      
      // Determine glow characteristics based on image properties
      let glowHue, glowSat, glowAlpha;
      
      // Adjust based on dominant hue range
      if (dominantHue >= 0 && dominantHue <= 60 || dominantHue >= 300) {
        // Warm images (red/orange/yellow) → Use complementary cool glow
        glowHue = 200 + Math.random() * 40; // Cyan-blue range
        glowSat = 0.85;
        glowAlpha = 0.75;
      } else if (dominantHue >= 180 && dominantHue <= 260) {
        // Cool blue images → Use warm golden glow
        glowHue = 35 + Math.random() * 20; // Gold-amber range
        glowSat = 0.9;
        glowAlpha = 0.8;
      } else if (dominantHue >= 90 && dominantHue <= 160) {
        // Green images → Use magenta/pink glow
        glowHue = 290 + Math.random() * 20;
        glowSat = 0.8;
        glowAlpha = 0.7;
      } else {
        // Neutral/purple images → Use warm accent glow
        glowHue = 25 + Math.random() * 30; // Orange-gold range
        glowSat = 0.85;
        glowAlpha = 0.72;
      }
      
      // Boost saturation for more vibrant glow
      glowSat = Math.min(glowSat + 0.15, 1);
      
      // Create glow color
      const glow = this.hslToRgb(glowHue, glowSat, 0.58);
      return `rgba(${glow.r}, ${glow.g}, ${glow.b}, ${glowAlpha})`;
    },

    /**
     * Generate secondary (softer) glow layer
     */
    getSoftGlowColor: function(analysis) {
      if (analysis.error) {
        return 'rgba(66, 153, 225, 0.3)';
      }
      
      const primaryGlow = this.getGlowColor(analysis);
      // Reduce alpha for softer secondary glow
      return primaryGlow.replace(/[\d.]+\)$/, '0.3)');
    },

    /**
     * Apply adaptive text glow to a title element
     * @param {HTMLElement} titleElement - The .slide-title element
     * @param {string} imageUrl - The background image URL
     */
    applyGlowToElement: async function(titleElement, imageUrl) {
      if (!titleElement || !imageUrl) return;
      
      try {
        const analysis = await this.sampleImage(imageUrl);
        const primaryGlow = this.getGlowColor(analysis);
        const softGlow = this.getSoftGlowColor(analysis);
        
        // Apply multi-layered text shadow for professional glow effect
        titleElement.style.textShadow = `
          0 0 20px ${primaryGlow},
          0 0 45px ${primaryGlow},
          0 0 80px ${softGlow},
          2px 2px 8px rgba(0, 0, 0, 0.5)
        `;
        
        // Keep text white for readability
        titleElement.style.color = '#ffffff';
        
        console.log('[AdaptiveColorEngine] ✓ Glow applied:', primaryGlow.substring(0, 50));
      } catch (error) {
        console.warn('[AdaptiveColorEngine] Failed to apply glow:', error.message);
        // Fallback: subtle white glow
        titleElement.style.textShadow = `
          0 0 20px rgba(255, 255, 255, 0.5),
          0 0 45px rgba(200, 220, 255, 0.3),
          2px 2px 8px rgba(0, 0, 0, 0.5)
        `;
        titleElement.style.color = '#ffffff';
      }
    },

    /**
     * Clear cache (useful when slides change)
     */
    clearCache: function() {
      this.cache.clear();
    }
  };

  /* ═══════════════════════════════════════════════════════════
     t296: GOOGLE OAUTH RETURN TARGET
  ═══════════════════════════════════════════════════════════ */
  /* After Google signs the user in, Supabase sends them back to redirectTo.
     All three sign-in entry points (btnGoogleLogin, btnGoogleSignUp and
     window.signInWithGoogle) used to pass window.location.origin — the SITE
     BASE URL — so users always landed on the homepage instead of the page
     they opened the auth pop-up on. This helper returns the CURRENT page
     address (origin + path + ?query, e.g. /watch?id=..&type=..) with any
     stale auth params from a previous attempt stripped, so a repeat
     sign-in never accumulates ?code=..&error=.. fragments in the URL:
       - Built ONLY from window.location → same-origin by construction;
         no open-redirect surface. Supabase additionally validates
         redirect_to against its allow-list (ruristream/**, kazeno/**).
       - supabase-js v2 defaults apply: PKCE flow + detectSessionInUrl —
         the code exchange runs in this same page's JS. Purely client-side:
         zero extra Vercel function invocations, no /auth/callback route. */
  function oauthReturnUrl() {
    try {
      const u = new URL(window.location.href);
      ['code', 'error', 'error_description', 'error_code'].forEach(k => u.searchParams.delete(k));
      const q = u.searchParams.toString();
      return u.origin + u.pathname + (q ? '?' + q : '');
    } catch (e) {
      return window.location.origin + window.location.pathname + window.location.search;
    }
  }

  /* ═══════════════════════════════════════════════════════════
     GLOBAL EXPORTS
  ═══════════════════════════════════════════════════════════ */
  window.supabaseClient   = supabase;
  window.openLoginModal   = () => openModal(0);
  window.signInWithGoogle = () => supabase.auth.signInWithOAuth({ provider:'google', options:{ redirectTo: oauthReturnUrl() } });
  window.recordLogin      = recordLogin;
  window.persistAvatar    = persistAvatarPermanently;
  window.getUserGeo       = getUserGeo;
  window.AVATAR_CDN_HOST  = AVATAR_CDN_HOST;
  window.AdaptiveColorEngine = AdaptiveColorEngine;

})();
