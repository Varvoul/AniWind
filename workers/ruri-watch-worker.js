// ruri-watch worker — RuriStream TMDB watch page backend (t289)
// Cloudflare account: bionmovies47 (free plan). Storage: SQLite Durable Object.
//
// AUTH GATE (same scheme as every authed worker on this account):
//   1. URL path MUST start with /p/<URL_PATH_SECRET>/  (secret var)
//   2. X-Proxy-Key header MUST equal WATCH_PROXY_KEY    (secret var)
//   The Vercel relay (/api/watch/:path* -> api/tmdb-proxy watch_path dispatch)
//   attaches both server-side; the browser never sees them.
//
// USER AUTH: Supabase project 'Shin' JWTs (ES256 / EC P-256) verified against
//   the project JWKS. Only comment/rating/report WRITES need a token; list
//   reads are public. RLS-independent ownership is enforced here (the client
//   never talks to this storage directly).
//
// ENDPOINTS (all after the gate):
//   GET  /health
//   GET  /channels                          (ops: text channel names+ids)
//   GET  /comments?media=<tv-82873|movie-1423191>&sep=<s-e|all>&limit=&cursor=
//   GET  /replies?parent=<id>
//   POST /comments   {media, sep, parent?, content, spoiler, gif}      [auth]
//   POST /react      {comment_id, reaction: 1|-1|0}                    [auth]
//   POST /rate       {media, stars: 0.5..5}                            [auth]
//   GET  /rating?media=<key>            -> {count, avg, mine?}
//   GET  /rating?media=<key>&mine=1     [auth] adds {mine}
//   POST /report-comment {comment_id, kind, comment_user, comment_text}  [auth]
//   POST /report-issue  {email, issues[], details, meta{}}               [auth|open]
//
// DISCORD: comment reports + issue reports are posted as embeds to the
//   admins-only channel (REPORT_CHANNEL_ID var) via the Navi bot token.
//
// Free-plan hygiene: NO Cache API (no-op on workers.dev) — instead a small
// in-isolate TTL cache for /rating and /comments list pages; keyset
// pagination only (never OFFSET); counts come from a per-media counter row
// maintained transactionally on write (no COUNT(*) on list paths).

export const VERSION = '1.1.0';

// ─────────────────────────────────────────────────────────────────────────────
// Durable Object (SQLite storage, free plan)
// ─────────────────────────────────────────────────────────────────────────────
export class WatchStore {
  constructor(state, env) {
    this.state = state;
    this.sql = state.storage.sql;
    this._initialized = false;
  }

  _init() {
    if (this._initialized) return;
    this.sql.exec(`
      create table if not exists comments (
        id          text primary key,
        media_key   text not null,
        season_ep   text not null default '0-0',
        parent_id   text,
        user_id     text not null,
        username    text not null,
        avatar_url  text,
        content     text not null,
        has_spoiler integer not null default 0,
        gif         text,
        likes       integer not null default 0,
        dislikes    integer not null default 0,
        replies     integer not null default 0,
        is_deleted  integer not null default 0,
        created_at  integer not null,
        updated_at  integer not null
      );
      create index if not exists idx_comments_media
        on comments(media_key, parent_id, is_deleted, created_at desc, id desc);
      create index if not exists idx_comments_parent
        on comments(parent_id, is_deleted, created_at asc);
      create table if not exists reactions (
        comment_id text not null,
        user_id    text not null,
        reaction   integer not null,
        updated_at integer not null,
        primary key (comment_id, user_id)
      );
      create table if not exists ratings (
        media_key  text not null,
        user_id    text not null,
        stars      real not null,
        updated_at integer not null,
        primary key (media_key, user_id)
      );
      create table if not exists counters (
        k text primary key,
        n integer not null default 0
      );
      create table if not exists reports (
        id         text primary key,
        kind       text not null,
        payload    text not null,
        created_at integer not null
      );
      create table if not exists rate_limit (
        user_key     text not null,
        window_start integer not null,
        n            integer not null,
        primary key (user_key)
      );
    `);
    this._initialized = true;
  }

  _bump(delta, key) {
    // counter upsert, single statement
    this.sql.exec(
      `insert into counters (k, n) values (?1, ?2)
       on conflict (k) do update set n = counters.n + ?2`,
      key, delta
    );
  }

  _rlCheck(key, limit, windowMs) {
    const now = Date.now();
    const rows = [...this.sql.exec(`select window_start, n from rate_limit where user_key = ?1`, key)];
    if (rows.length && now - rows[0].window_start < windowMs) {
      if (rows[0].n >= limit) return false;
      this.sql.exec(`update rate_limit set n = n + 1 where user_key = ?1`, key);
      return true;
    }
    this.sql.exec(
      `insert into rate_limit (user_key, window_start, n) values (?1, ?2, 1)
       on conflict (user_key) do update set window_start = ?2, n = 1`,
      key, now
    );
    return true;
  }

  async fetch(request) {
    this._init();
    const url = new URL(request.url);
    const action = url.searchParams.get('action');
    try {
      const body = request.method === 'POST' ? await request.json() : null;
      return this._handle(action, url, body, request);
    } catch (e) {
      return Response.json({ ok: false, error: String(e && e.message || e) }, { status: 500 });
    }
  }

  _handle(action, url, body, request) {
    const q = url.searchParams;

    switch (action) {
      // ── health ──────────────────────────────────────────────────────────
      case 'ping':
        return Response.json({ ok: true, sqlite: true, time: Date.now() });

      // ── comments list (keyset pagination, newest first) ─────────────────
      case 'commentsList': {
        const media = q.get('media') || '';
        const sep = q.get('sep') || 'all';
        const limit = Math.min(parseInt(q.get('limit') || '15', 10) || 15, 50);
        const cursor = q.get('cursor'); // '<created_at>:<id>' of last item
        if (!media) return Response.json({ ok: false, error: 'media required' }, { status: 400 });
        const total = (() => {
          const r = [...this.sql.exec(`select n from counters where k = ?1`, 'cm:' + media)];
          return r.length ? r[0].n : 0;
        })();
        let rows;
        if (cursor) {
          const [ts, id] = cursor.split(':');
          rows = [...this.sql.exec(
            `select * from comments
              where media_key = ?1 and parent_id is null and is_deleted = 0
                and (created_at < ?2 or (created_at = ?2 and id < ?3))
              order by created_at desc, id desc limit ?4`,
            media, parseInt(ts, 10), id, limit + 1
          )];
        } else {
          rows = [...this.sql.exec(
            `select * from comments
              where media_key = ?1 and parent_id is null and is_deleted = 0
              order by created_at desc, id desc limit ?2`,
            media, limit + 1
          )];
        }
        // episode filter is applied on the already-fetched page (top-level
        // comments per episode are small); keeps one index instead of two.
        let items = rows.map(r => Object.fromEntries(Object.entries(r)));
        if (sep !== 'all') items = items.filter(c => c.season_ep === sep);
        const hasMore = items.length > limit;
        items = items.slice(0, limit).map(c => ({
          id: c.id, media_key: c.media_key, season_ep: c.season_ep,
          parent_id: null, user_id: c.user_id, username: c.username,
          avatar_url: c.avatar_url, content: c.content,
          has_spoiler: !!c.has_spoiler, gif: c.gif,
          likes: c.likes, dislikes: c.dislikes, replies: c.replies,
          created_at: c.created_at, updated_at: c.updated_at,
        }));
        const last = items[items.length - 1];
        return Response.json({
          ok: true, total, items,
          next_cursor: hasMore && last ? `${last.created_at}:${last.id}` : null,
        });
      }

      // ── replies for one comment (oldest first, capped) ──────────────────
      case 'repliesList': {
        const parent = q.get('parent') || '';
        if (!parent) return Response.json({ ok: false, error: 'parent required' }, { status: 400 });
        const rows = [...this.sql.exec(
          `select * from comments where parent_id = ?1 and is_deleted = 0
            order by created_at asc limit 60`, parent
        )];
        return Response.json({
          ok: true,
          items: rows.map(r => {
            const c = Object.fromEntries(Object.entries(r));
            return {
              id: c.id, parent_id: c.parent_id, user_id: c.user_id,
              username: c.username, avatar_url: c.avatar_url, content: c.content,
              has_spoiler: !!c.has_spoiler, gif: c.gif, likes: c.likes,
              dislikes: c.dislikes, created_at: c.created_at,
            };
          }),
        });
      }

      // ── post comment / reply ────────────────────────────────────────────
      case 'commentPost': {
        const { media, sep, parent, content, spoiler, gif, user } = body || {};
        if (!media || !user || !user.id) {
          return Response.json({ ok: false, error: 'media and auth required' }, { status: 400 });
        }
        const text = String(content || '').trim();
        if (!text && !gif) {
          return Response.json({ ok: false, error: 'empty comment' }, { status: 400 });
        }
        if (text.length > 2000) {
          return Response.json({ ok: false, error: 'comment too long (max 2000)' }, { status: 400 });
        }
        if (!this._rlCheck('cm:' + user.id, 10, 60_000)) {
          return Response.json({ ok: false, error: 'slow down — try again in a minute' }, { status: 429 });
        }
        const now = Date.now();
        const id = 'c' + now.toString(36) + Math.random().toString(36).slice(2, 8);
        if (parent) {
          const prow = [...this.sql.exec(`select id, media_key from comments where id = ?1 and is_deleted = 0`, parent)];
          if (!prow.length || prow[0].media_key !== media) {
            return Response.json({ ok: false, error: 'parent not found' }, { status: 404 });
          }
          this.sql.exec(
            `insert into comments (id, media_key, season_ep, parent_id, user_id, username, avatar_url,
               content, has_spoiler, gif, created_at, updated_at)
             values (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?11)`,
            id, media, String(sep || '0-0'), parent, user.id, String(user.username || 'user'),
            user.avatar_url || null, text, spoiler ? 1 : 0, gif || null, now
          );
          this.sql.exec(`update comments set replies = replies + 1 where id = ?1`, parent);
        } else {
          this.sql.exec(
            `insert into comments (id, media_key, season_ep, parent_id, user_id, username, avatar_url,
               content, has_spoiler, gif, created_at, updated_at)
             values (?1, ?2, ?3, null, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?10)`,
            id, media, String(sep || '0-0'), user.id, String(user.username || 'user'),
            user.avatar_url || null, text, spoiler ? 1 : 0, gif || null, now
          );
          this._bump(1, 'cm:' + media);
        }
        return Response.json({ ok: true, id, created_at: now });
      }

      // ── like / dislike toggle (1 / -1 / 0 = clear) ──────────────────────
      case 'react': {
        const { comment_id, reaction, user } = body || {};
        if (!comment_id || !user || !user.id || ![1, -1, 0].includes(reaction)) {
          return Response.json({ ok: false, error: 'bad request' }, { status: 400 });
        }
        const crows = [...this.sql.exec(`select id from comments where id = ?1 and is_deleted = 0`, comment_id)];
        if (!crows.length) return Response.json({ ok: false, error: 'comment not found' }, { status: 404 });
        const prev = [...this.sql.exec(`select reaction from reactions where comment_id = ?1 and user_id = ?2`, comment_id, user.id)];
        if (reaction === 0) {
          this.sql.exec(`delete from reactions where comment_id = ?1 and user_id = ?2`, comment_id, user.id);
        } else {
          this.sql.exec(
            `insert into reactions (comment_id, user_id, reaction, updated_at) values (?1, ?2, ?3, ?4)
             on conflict (comment_id, user_id) do update set reaction = ?3, updated_at = ?4`,
            comment_id, user.id, reaction, Date.now()
          );
        }
        // recompute counters from the authoritative reactions table
        const agg = [...this.sql.exec(
          `select
             sum(case when reaction = 1 then 1 else 0 end) as likes,
             sum(case when reaction = -1 then 1 else 0 end) as dislikes
           from reactions where comment_id = ?1`, comment_id
        )][0];
        this.sql.exec(`update comments set likes = ?1, dislikes = ?2 where id = ?3`,
          agg.likes || 0, agg.dislikes || 0, comment_id);
        // my current reaction after the change
        const mine = [...this.sql.exec(`select reaction from reactions where comment_id = ?1 and user_id = ?2`, comment_id, user.id)];
        return Response.json({
          ok: true, likes: agg.likes || 0, dislikes: agg.dislikes || 0,
          my_reaction: mine.length ? mine[0].reaction : 0,
        });
      }

      // ── rating upsert ───────────────────────────────────────────────────
      case 'rate': {
        const { media, stars, user } = body || {};
        if (!media || !user || !user.id) {
          return Response.json({ ok: false, error: 'media and auth required' }, { status: 400 });
        }
        const s = Number(stars);
        if (!(s >= 0.5 && s <= 5 && Math.abs((s * 2) % 1) < 1e-9)) {
          return Response.json({ ok: false, error: 'stars must be 0.5..5 in half steps' }, { status: 400 });
        }
        this.sql.exec(
          `insert into ratings (media_key, user_id, stars, updated_at) values (?1, ?2, ?3, ?4)
           on conflict (media_key, user_id) do update set stars = ?3, updated_at = ?4`,
          media, user.id, s, Date.now()
        );
        return Response.json({ ok: true });
      }

      // ── ops: remove one rating (gate-protected; test/ops cleanup) ──────
      case 'ratingDelete': {
        const media = url.searchParams.get('media') || '';
        const uid = url.searchParams.get('uid') || '';
        if (!media || !uid) return Response.json({ ok: false, error: 'media and uid required' }, { status: 400 });
        this.sql.exec(`delete from ratings where media_key = ?1 and user_id = ?2`, media, uid);
        return Response.json({ ok: true });
      }

      // ── rating aggregate (+ mine when a token is supplied) ──────────────
      case 'ratingGet': {
        const media = q.get('media') || '';
        const mine = q.get('mine') === '1' ? (q.get('uid') || '') : '';
        if (!media) return Response.json({ ok: false, error: 'media required' }, { status: 400 });
        const agg = [...this.sql.exec(
          `select count(*) as n, round(avg(stars) * 2.0, 1) as tmdb10 from ratings where media_key = ?1`, media
        )][0];
        let myStars = null;
        if (mine) {
          const m = [...this.sql.exec(`select stars from ratings where media_key = ?1 and user_id = ?2`, media, mine)];
          if (m.length) myStars = m[0].stars;
        }
        return Response.json({
          ok: true, count: agg.n || 0,
          avg10: agg.tmdb10 === null ? null : agg.tmdb10,
          mine: myStars,
        });
      }

      // ── edit own comment (owner-only; author check enforced) ────────────
      case 'commentEdit': {
        const { comment_id, content, user } = body || {};
        if (!comment_id || !user || !user.id) {
          return Response.json({ ok: false, error: 'comment and auth required' }, { status: 400 });
        }
        const text = String(content || '').trim();
        if (!text) return Response.json({ ok: false, error: 'empty comment' }, { status: 400 });
        if (text.length > 2000) {
          return Response.json({ ok: false, error: 'comment too long (max 2000)' }, { status: 400 });
        }
        const rows = [...this.sql.exec(`select user_id, has_spoiler from comments where id = ?1 and is_deleted = 0`, comment_id)];
        if (!rows.length) return Response.json({ ok: false, error: 'comment not found' }, { status: 404 });
        const c = Object.fromEntries(Object.entries(rows[0]));
        if (c.user_id !== user.id) {
          return Response.json({ ok: false, error: 'only the author can edit this comment' }, { status: 403 });
        }
        this.sql.exec(`update comments set content = ?1, updated_at = ?2 where id = ?3`, text, Date.now(), comment_id);
        return Response.json({ ok: true, content: text, updated_at: Date.now() });
      }

      // ── delete own comment (owner-only; soft delete + counter fix) ─────
      case 'commentDelete': {
        const { comment_id, user } = body || {};
        if (!comment_id || !user || !user.id) {
          return Response.json({ ok: false, error: 'comment and auth required' }, { status: 400 });
        }
        const rows = [...this.sql.exec(`select media_key, parent_id, user_id from comments where id = ?1 and is_deleted = 0`, comment_id)];
        if (!rows.length) return Response.json({ ok: false, error: 'comment not found' }, { status: 404 });
        const c = Object.fromEntries(Object.entries(rows[0]));
        if (c.user_id !== user.id) {
          return Response.json({ ok: false, error: 'only the author can delete this comment' }, { status: 403 });
        }
        this.sql.exec(`update comments set is_deleted = 1, updated_at = ?1 where id = ?2`, Date.now(), comment_id);
        if (c.parent_id) {
          this.sql.exec(`update comments set replies = max(replies - 1, 0) where id = ?1`, c.parent_id);
        } else {
          this.sql.exec(`update counters set n = max(n - 1, 0) where k = ?1`, 'cm:' + c.media_key);
        }
        return Response.json({ ok: true });
      }

      // ── report a comment (spam / spoil / abuse) ─────────────────────────
      case 'reportComment': {
        const { comment_id, kind, note, user } = body || {};
        if (!comment_id || !user || !user.id) {
          return Response.json({ ok: false, error: 'comment and auth required' }, { status: 400 });
        }
        if (!['spam', 'spoil', 'abuse'].includes(kind)) {
          return Response.json({ ok: false, error: 'kind must be spam|spoil|abuse' }, { status: 400 });
        }
        if (!this._rlCheck('rc:' + user.id, 5, 3600_000)) {
          return Response.json({ ok: false, error: 'report limit reached, try later' }, { status: 429 });
        }
        const rows = [...this.sql.exec(`select media_key, user_id, username, content from comments where id = ?1`, comment_id)];
        if (!rows.length) return Response.json({ ok: false, error: 'comment not found' }, { status: 404 });
        const c = Object.fromEntries(Object.entries(rows[0]));
        const now = Date.now();
        const id = 'r' + now.toString(36) + Math.random().toString(36).slice(2, 8);
        this.sql.exec(
          `insert into reports (id, kind, payload, created_at) values (?1, ?2, ?3, ?4)`,
          id, 'comment:' + kind,
          JSON.stringify({
            comment_id, reported_user: c.username, reported_user_id: c.user_id,
            reported_by: user.username, reported_by_id: user.id,
            media_key: c.media_key, comment_text: String(c.content || '').slice(0, 800),
            note: String(note || '').slice(0, 500), at: now,
          }), now
        );
        return Response.json({ ok: true, report: { comment: c, reporter: user.username, kind } });
      }

      // ── watch-page issue report (from the report modal) ─────────────────
      case 'reportIssue': {
        const body2 = body || {};
        const { email, issues, details, meta, user } = body2;
        const key = user && user.id ? 'ri:' + user.id : 'ri:' + String(email || 'anon').toLowerCase();
        if (!this._rlCheck(key, 5, 3600_000)) {
          return Response.json({ ok: false, error: 'report limit reached, try later' }, { status: 429 });
        }
        if (!Array.isArray(issues) || !issues.length) {
          return Response.json({ ok: false, error: 'select at least one issue' }, { status: 400 });
        }
        const now = Date.now();
        const id = 'ri' + now.toString(36) + Math.random().toString(36).slice(2, 8);
        this.sql.exec(
          `insert into reports (id, kind, payload, created_at) values (?1, 'issue', ?2, ?3)`,
          id, JSON.stringify({ email, issues, details: String(details || '').slice(0, 1000), meta, user: user ? user.username : null, at: now }), now
        );
        return Response.json({ ok: true, id });
      }

      // ── gif search (rate-limited proxy — key stays server-side) ────────
      case 'gifSearch': {
        // handled in the main worker (needs upstream fetch); passthrough
        return Response.json({ ok: false, error: 'handled upstream' }, { status: 500 });
      }

      // ── rate-limit check (used by the gif-search proxy) ──────────────
      case 'rlCheck': {
        const key = q.get('key') || '';
        const limit = parseInt(q.get('limit') || '30', 10) || 30;
        const windowMs = parseInt(q.get('window') || '600000', 10) || 600000;
        if (!key) return Response.json({ ok: false, error: 'key required' }, { status: 400 });
        const allowed = this._rlCheck(key, limit, windowMs);
        return Response.json({ ok: allowed });
      }

      default:
        return Response.json({ ok: false, error: 'unknown action' }, { status: 404 });
    }
  }
}

// ─────────────────────────────────────────────────────────────────────────────
// Main worker
// ─────────────────────────────────────────────────────────────────────────────
const SB_URL = 'https://egschnqjjujcbxeuniop.supabase.co';
const JWKS_URL = SB_URL + '/auth/v1/.well-known/jwks.json';

let _jwks = null, _jwksAt = 0, _jwksKey = null;
async function jwksKey() {
  const now = Date.now();
  if (_jwksKey && now - _jwksAt < 3600_000) return _jwksKey;
  const r = await fetch(JWKS_URL, { signal: AbortSignal.timeout(8000) });
  if (!r.ok) throw new Error('jwks fetch failed');
  const j = await r.json();
  const k = (j.keys || []).find(k => k.kty === 'EC' && k.alg === 'ES256');
  if (!k) throw new Error('no ES256 key in JWKS');
  const jwk = { kty: k.kty, crv: k.crv, x: k.x, y: k.y, d: k.d };
  _jwksKey = await crypto.subtle.importKey(
    'jwk', jwk, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']);
  _jwksAt = now;
  return _jwksKey;
}

function b64urlToBuf(s) {
  const pad = s.length % 4 ? '='.repeat(4 - (s.length % 4)) : '';
  const b64 = s.replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

async function verifyJwt(token, env, dbg) {
  const fail = r => { if (dbg) dbg.push(r); return null; };
  if (!token || typeof token !== 'string') return fail('no token');
  const parts = token.split('.');
  if (parts.length !== 3) return fail('bad parts');
  let header, payload;
  try {
    header = JSON.parse(new TextDecoder().decode(b64urlToBuf(parts[0])));
    payload = JSON.parse(new TextDecoder().decode(b64urlToBuf(parts[1])));
  } catch (e) { return fail('parse: ' + e.message); }
  if (header.alg !== 'ES256') return fail('alg ' + header.alg);
  const now = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < now) return fail('exp ' + payload.exp + ' vs ' + now);
  // Supabase issues iss as the project root (some configs append /auth/v1)
  if (payload.iss && !(payload.iss === SB_URL || payload.iss === SB_URL + '/auth/v1')) return fail('iss ' + payload.iss);
  const sig = b64urlToBuf(parts[2]);
  const data = new TextEncoder().encode(parts[0] + '.' + parts[1]);
  try {
    const key = await jwksKey();
    const ok = await crypto.subtle.verify(
      { name: 'ECDSA', namedCurve: 'P-256', hash: { name: 'SHA-256' } }, key, sig, data);
    if (!ok) return fail('signature invalid');
  } catch (e) { return fail('crypto: ' + (e && e.message)); }
  return payload;
}

// Fetch the author's profile snapshot (username + avatar) USING THE AUTHOR'S
// OWN TOKEN — RLS lets each user read only their own profile row, so this
// cannot be abused and cannot leak other users' data.
async function profileSnapshot(token, uid) {
  try {
    const pub = globalThis.__SB_PUBLISHABLE_KEY || '';
    const r = await fetch(
      `${SB_URL}/rest/v1/profiles?user_id=eq.${encodeURIComponent(uid)}&select=username,avatar_url&limit=1`,
      { headers: { apikey: pub, Authorization: 'Bearer ' + token }, signal: AbortSignal.timeout(8000) });
    if (!r.ok) return null;
    const j = await r.json();
    return Array.isArray(j) && j.length ? j[0] : null;
  } catch { return null; }
}

// ── in-isolate TTL cache (rating aggregates + comment pages) ────────────────
const memCache = new Map();
function cacheGet(k) {
  const e = memCache.get(k);
  if (!e) return undefined;
  if (Date.now() > e.exp) { memCache.delete(k); return undefined; }
  return e.v;
}
function cacheSet(k, v, ttlMs) {
  if (memCache.size > 400) memCache.clear();
  memCache.set(k, { v, exp: Date.now() + ttlMs });
}

// ── GIF search proxy (t290) ────────────────────────────────────────────────
// The GIF API key lives ONLY in worker env (GIF_API_KEY / GIF_PROVIDER).
// Supported providers: giphy (api.giphy.com), tenor (tenor.googleapis.com).
// Server-side rate limit: 30 searches / 10 min per user (JWT) or per IP
// bucket for guests — in addition to the client-side throttle. Responses
// carry ONLY public gif URLs (never the key).
function clientKey(request, user) {
  if (user && user.id) return 'gif:u:' + user.id;
  const ip = (request.headers.get('CF-Connecting-IP') || 'anon').split('.').slice(0, 2).join('.');
  return 'gif:i:' + ip;
}
async function gifSearch(env, q, limit) {
  const provider = (env.GIF_PROVIDER || 'giphy').toLowerCase();
  const key = (env.GIF_API_KEY || '').trim();
  if (!key) return { ok: false, error: 'gif source not configured' };
  try {
    if (provider === 'tenor') {
      const u = `https://tenor.googleapis.com/v2/search?q=${encodeURIComponent(q)}&key=${encodeURIComponent(key)}&limit=${limit}&media_filter=gif,tinygif&client_key=ruristream_watch`;
      const r = await fetch(u, { signal: AbortSignal.timeout(8000) });
      if (!r.ok) return { ok: false, error: 'gif upstream ' + r.status };
      const j = await r.json();
      const items = (j.results || []).map(g => {
        const full = (g.media_formats || {}).gif || (g.media_formats || {}).tinygif || {};
        const tiny = (g.media_formats || {}).tinygif || full;
        return { url: full.url, preview: tiny.url };
      }).filter(g => g.url);
      return { ok: true, items };
    }
    // default: giphy
    const endpoint = /^trending$/i.test(q)
      ? `https://api.giphy.com/v1/gifs/trending?api_key=${encodeURIComponent(key)}&limit=${limit}&rating=pg`
      : `https://api.giphy.com/v1/gifs/search?api_key=${encodeURIComponent(key)}&q=${encodeURIComponent(q)}&limit=${limit}&rating=pg`;
    const r = await fetch(endpoint, { signal: AbortSignal.timeout(8000) });
    if (!r.ok) return { ok: false, error: 'gif upstream ' + r.status };
    const j = await r.json();
    const items = (j.data || []).map(g => ({
      url: (g.images || {}).original && g.images.original.url,
      preview: (g.images || {}).fixed_height_small && g.images.fixed_height_small.url,
    })).filter(g => g.url);
    return { ok: true, items };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ── Discord post (Navi bot token, admins-only channel) ──────────────────────
async function postToDiscord(env, embed) {
  const ch = (env.REPORT_CHANNEL_ID || '').trim();
  const tok = (env.DISCORD_BOT_TOKEN || '').trim();
  if (!ch || !tok) return { ok: false, error: 'discord not configured' };
  try {
    const r = await fetch(`https://discord.com/api/v10/channels/${ch}/messages`, {
      method: 'POST',
      headers: { Authorization: 'Bot ' + tok, 'Content-Type': 'application/json' },
      body: JSON.stringify({ embeds: [embed] }),
      signal: AbortSignal.timeout(10_000),
    });
    return { ok: r.status === 200 || r.status === 204, status: r.status };
  } catch (e) {
    return { ok: false, error: String(e && e.message || e) };
  }
}

// ── CORS ─────────────────────────────────────────────────────────────────────
const ALLOWED_ORIGINS = [
  'https://ruristream.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
  'null',
];
function corsHeaders(origin) {
  const ok = ALLOWED_ORIGINS.includes(origin) || /^https:\/\/ruristream-[a-z0-9]+\.vercel\.app$/.test(origin || '');
  return {
    'Access-Control-Allow-Origin': ok ? (origin || '*') : 'https://ruristream.vercel.app',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, X-Proxy-Key',
    'Access-Control-Max-Age': '86400',
    'Vary': 'Origin',
  };
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);
    const origin = request.headers.get('Origin') || '';
    const cors = corsHeaders(origin);
    globalThis.__SB_PUBLISHABLE_KEY = env.SB_PUBLISHABLE_KEY || '';

    if (request.method === 'OPTIONS') {
      return new Response(null, { status: 204, headers: cors });
    }

    // ── auth gate: /p/<URL_PATH_SECRET>/ + X-Proxy-Key ────────────────────
    const gateOk =
      (env.URL_PATH_SECRET && url.pathname.startsWith('/p/' + env.URL_PATH_SECRET + '/')) &&
      request.headers.get('X-Proxy-Key') === env.WATCH_PROXY_KEY;
    if (!gateOk) {
      return Response.json({ Response: 'False', Error: 'Unauthorized' }, { status: 401, headers: cors });
    }
    const path = url.pathname.replace(/^\/p\/[^/]+\//, '/').replace(/\/+$/, '') || '/';
    const inner = new URL(path + url.search, url.origin);

    // ── health ────────────────────────────────────────────────────────────
    if (inner.pathname === '/health') {
      let doOk = false;
      try {
        const ns = env.WATCHSTORE;
        const stub = ns.get(ns.idFromName('global'));
        const r = await stub.fetch(new Request('https://do/?action=ping'));
        doOk = r.ok;
      } catch { doOk = false; }
      return Response.json({ ok: true, version: VERSION, do_sqlite: doOk, discord: !!(env.DISCORD_BOT_TOKEN && env.REPORT_CHANNEL_ID) }, { headers: cors });
    }

    // ── ops: channel discovery (behind the gate) ─────────────────────────
    if (inner.pathname === '/channels') {
      const tok = (env.DISCORD_BOT_TOKEN || '').trim();
      const gid = (env.GUILD_ID || '').trim();
      if (!tok || !gid) return Response.json({ ok: false, error: 'not configured' }, { status: 400, headers: cors });
      const r = await fetch(`https://discord.com/api/v10/guilds/${gid}/channels`, {
        headers: { Authorization: 'Bot ' + tok }, signal: AbortSignal.timeout(10_000) });
      const j = await r.json().catch(() => null);
      if (!Array.isArray(j)) return Response.json({ ok: false, status: r.status }, { status: 502, headers: cors });
      return Response.json({ ok: true, channels: j.filter(c => c.type === 0).map(c => ({ name: c.name, id: c.id, parent: c.parent_id })) }, { headers: cors });
    }

    // ── resolve user (JWT) for authed endpoints ──────────────────────────
    async function currentUser() {
      const auth = request.headers.get('Authorization') || '';
      const token = auth.startsWith('Bearer ') ? auth.slice(7) : '';
      const payload = await verifyJwt(token, env);
      if (!payload || !payload.sub) return null;
      const prof = await profileSnapshot(token, payload.sub);
      return {
        id: payload.sub,
        email: payload.email || null,
        username: (prof && prof.username) || (payload.email ? payload.email.split('@')[0] : 'user'),
        avatar_url: (prof && prof.avatar_url) || null,
      };
    }

    // ── comments list (public read) ──────────────────────────────────────
    if (inner.pathname === '/comments' && request.method === 'GET') {
      const media = inner.searchParams.get('media') || '';
      const sep = inner.searchParams.get('sep') || 'all';
      const ck = `cl:${media}:${sep}:${inner.searchParams.get('cursor') || ''}:${inner.searchParams.get('limit') || '15'}`;
      const hit = cacheGet(ck);
      if (hit) return Response.json(hit, { headers: { ...cors, 'Cache-Control': 'no-store' } });
      const ns = env.WATCHSTORE;
      const stub = ns.get(ns.idFromName('global'));
      const u = new URL('https://do/?action=commentsList');
      for (const [k, v] of inner.searchParams) u.searchParams.set(k, v);
      const r = await stub.fetch(new Request(u));
      const j = await r.json();
      if (j.ok) cacheSet(ck, j, 30_000); // 30s isolate cache; cleared by writes below via version bump
      return Response.json(j, { headers: { ...cors, 'Cache-Control': 'no-store' } });
    }

    // ── gif search (rate-limited proxy; key never leaves the worker) ────
    if (inner.pathname === '/gif-search' && request.method === 'GET') {
      const q = (inner.searchParams.get('q') || 'trending').trim().slice(0, 60);
      const limit = Math.min(parseInt(inner.searchParams.get('limit') || '12', 10) || 12, 20);
      const user = await currentUser();
      const rlKey = clientKey(request, user);
      // 30 searches / 10 min per user or IP bucket
      const allowed = await new Promise((resolve) => {
        const ns = env.WATCHSTORE;
        const stub = ns.get(ns.idFromName('global'));
        stub.fetch(new Request('https://do/?action=rlCheck&key=' + encodeURIComponent(rlKey) + '&limit=30&window=' + (10 * 60_000), {
          method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}',
        }))
          .then(r => r.json()).then(j => resolve(!!j.ok)).catch(() => resolve(true));
      });
      if (!allowed) {
        return Response.json({ ok: false, error: 'gif search rate limit reached — try again in a few minutes' }, { status: 429, headers: cors });
      }
      const ck = `gif:${q.toLowerCase()}:${limit}`;
      const hit = cacheGet(ck);
      if (hit) return Response.json(hit, { headers: cors });
      const res = await gifSearch(env, q, limit);
      if (res.ok && res.items && res.items.length) cacheSet(ck, res, 10 * 60_000);
      return Response.json(res, { headers: cors });
    }

    if (inner.pathname === '/replies' && request.method === 'GET') {
      const ns = env.WATCHSTORE;
      const stub = ns.get(ns.idFromName('global'));
      const u = new URL('https://do/?action=repliesList');
      u.searchParams.set('parent', inner.searchParams.get('parent') || '');
      const r = await stub.fetch(new Request(u));
      return Response.json(await r.json(), { headers: cors });
    }

    // ── writes (POST = create/react/report, PATCH = edit own comment) ────
    if (request.method === 'POST' || request.method === 'PATCH') {
      const user = await currentUser();
      const needAuth = inner.pathname !== '/report-issue';
      if (needAuth && !user) {
        return Response.json({ ok: false, error: 'authentication required' }, { status: 401, headers: cors });
      }
      let body = {};
      try { body = await request.json(); } catch (e) { body = { __json_err: String(e && e.message) }; }

      const ns = env.WATCHSTORE;
      const stub = ns.get(ns.idFromName('global'));
      async function doAction(action, payload) {
        const r = await stub.fetch(new Request('https://do/?action=' + action, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ ...payload, user: payload.user !== undefined ? payload.user : user }),
        }));
        return r.json();
      }

      if (inner.pathname === '/comments') {
        if (request.method === 'PATCH') {
          const res = await doAction('commentEdit', { comment_id: body.comment_id, content: body.content });
          if (res.ok) memCache.clear();
          return Response.json(res, { status: res.ok ? 200 : (res.error && res.error.includes('only the author') ? 403 : 400), headers: cors });
        }
        const res = await doAction('commentPost', {
          media: body.media, sep: body.sep, parent: body.parent || null,
          content: body.content, spoiler: !!body.spoiler, gif: body.gif || null,
        });
        if (res.ok) memCache.clear(); // writes invalidate the isolate cache
        return Response.json(res, { status: res.ok ? 200 : (res.error && res.error.includes('slow') ? 429 : 400), headers: cors });
      }
      if (inner.pathname === '/react') {
        const res = await doAction('react', { comment_id: body.comment_id, reaction: body.reaction });
        return Response.json(res, { headers: cors });
      }
      if (inner.pathname === '/rate') {
        const res = await doAction('rate', { media: body.media, stars: body.stars });
        if (res.ok) cacheDeletePrefix('rt:' + body.media);
        return Response.json(res, { headers: cors });
      }
      if (inner.pathname === '/report-comment') {
        const res = await doAction('reportComment', { comment_id: body.comment_id, kind: body.kind, note: body.note });
        let discord = null;
        if (res.ok) {
          const c = res.report.comment || {};
          const KIND = {
            spam: { title: 'Comment reported — Spam', color: 0xE67E22, icon: '🚫' },
            spoil: { title: 'Comment reported — Spoiler', color: 0x9B59B6, icon: '⚠️' },
            abuse: { title: 'Comment reported — Abuse / Harassment', color: 0xE74C3C, icon: '🛡️' },
          }[body.kind] || { title: 'Comment reported', color: 0x95A5A6 };
          discord = await postToDiscord(env, {
            title: `${KIND.icon} ${KIND.title}`,
            color: KIND.color,
            fields: [
              { name: 'Reported comment by', value: `${c.username || 'unknown'} (id \`${c.user_id || '?'}\`)`, inline: false },
              { name: 'Reported by', value: `${user.username} (id \`${user.id}\`)`, inline: false },
              { name: 'Media', value: `\`${c.media_key || body.media || '?'}\``, inline: true },
              { name: 'Comment id', value: `\`${body.comment_id}\``, inline: true },
              { name: 'Comment text', value: ('' + (c.content || '')).slice(0, 300) || '—', inline: false },
              { name: 'Reporter note', value: (body.note || '—').slice(0, 300), inline: false },
            ],
            timestamp: new Date().toISOString(),
          });
        }
        return Response.json({ ...res, discord }, { headers: cors });
      }
      if (inner.pathname === '/report-issue') {
        // logged-in users pass their JWT; anonymous users may submit only with
        // a verified email flag produced by the OTP flow (verifiedEmail bool).
        if (!user && !body.verified_email) {
          return Response.json({ ok: false, error: 'email verification required' }, { status: 401, headers: cors });
        }
        const res = await doAction('reportIssue', {
          user: user || null,
          email: body.email || (user && user.email) || null,
          issues: Array.isArray(body.issues) ? body.issues.slice(0, 10) : [],
          details: body.details || '',
          meta: body.meta || {},
          verified_email: !!(user || body.verified_email),
        });
        let discord = null;
        if (res.ok) {
          const title = user
            ? `🐞 Watch page issue report (logged-in: ${user.username})`
            : `🐞 Watch page issue report (verified: ${body.email || 'unknown'})`;
          discord = await postToDiscord(env, {
            title,
            color: 0x3498DB,
            fields: [
              { name: 'Email', value: (body.email || (user && user.email) || '—').slice(0, 120), inline: true },
              { name: 'Issues', value: (body.issues || []).join(', ').slice(0, 500) || '—', inline: false },
              { name: 'Watching', value: `${(body.meta && body.meta.title) || '—'} — ${(body.meta && body.meta.media_key) || ''} s${(body.meta && body.meta.season) ?? '-'}e${(body.meta && body.meta.episode) ?? '-'} gate:${(body.meta && body.meta.gate) || '—'}`, inline: false },
              { name: 'Details', value: (body.details || '—').slice(0, 900) || '—', inline: false },
            ],
            timestamp: new Date().toISOString(),
          });
        }
        return Response.json({ ...res, discord }, { status: res.ok ? 200 : 400, headers: cors });
      }
      return Response.json({ ok: false, error: 'unknown POST route' }, { status: 404, headers: cors });
    }

    // ── delete own comment (JWT author check inside the DO) ──────────────
    if (inner.pathname === '/comments' && request.method === 'DELETE') {
      const user = await currentUser();
      if (!user) return Response.json({ ok: false, error: 'authentication required' }, { status: 401, headers: cors });
      const id = inner.searchParams.get('id') || '';
      const ns = env.WATCHSTORE;
      const stub = ns.get(ns.idFromName('global'));
      const r = await stub.fetch(new Request('https://do/?action=commentDelete', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ comment_id: id, user }),
      }));
      const j = await r.json();
      if (j.ok) memCache.clear();
      return Response.json(j, { status: j.ok ? 200 : (r.status === 404 ? 404 : 400), headers: cors });
    }

    // ── ops rating cleanup (gate-only; NOT reachable without the proxy key) ──
    if (inner.pathname === '/rating' && request.method === 'DELETE') {
      const media = inner.searchParams.get('media') || '';
      const uid = inner.searchParams.get('uid') || '';
      const ns = env.WATCHSTORE;
      const stub = ns.get(ns.idFromName('global'));
      const r = await stub.fetch(new Request(`https://do/?action=ratingDelete&media=${encodeURIComponent(media)}&uid=${encodeURIComponent(uid)}`));
      cacheDeletePrefix('rt:' + media);
      return Response.json(await r.json(), { headers: cors });
    }

    // ── rating aggregate ──────────────────────────────────────────────────
    if (inner.pathname === '/rating' && request.method === 'GET') {
      const media = inner.searchParams.get('media') || '';
      if (!media) return Response.json({ ok: false, error: 'media required' }, { status: 400, headers: cors });
      const wantMine = inner.searchParams.get('mine') === '1';
      const ck = 'rt:' + media;
      const agg = cacheGet(ck);
      let payload = { ok: true, ...(agg || { count: 0, avg10: null }) };
      if (wantMine) {
        const user = await currentUser();
        payload.mine = null;
        if (user) {
          const ns = env.WATCHSTORE;
          const stub = ns.get(ns.idFromName('global'));
          const r = await stub.fetch(new Request(`https://do/?action=ratingGet&media=${encodeURIComponent(media)}&mine=1&uid=${encodeURIComponent(user.id)}`));
          const j = await r.json();
          payload.mine = j.mine ?? null;
        }
        return Response.json(payload, { headers: cors });
      }
      if (!agg) {
        const ns = env.WATCHSTORE;
        const stub = ns.get(ns.idFromName('global'));
        const r = await stub.fetch(new Request(`https://do/?action=ratingGet&media=${encodeURIComponent(media)}`));
        const j = await r.json();
        // t290: 8s TTL (was 60s) — the 15s client poll now delivers a
        // genuinely near-real-time count while still shielding the DO
        if (j.ok) { cacheSet(ck, { count: j.count, avg10: j.avg10 }, 8_000); payload = { ok: true, count: j.count, avg10: j.avg10 }; }
      }
      return Response.json(payload, { headers: cors });
    }

    return Response.json({ ok: false, error: 'not found', path: inner.pathname }, { status: 404, headers: cors });
  },
};

function cacheDeletePrefix(prefix) {
  for (const k of [...memCache.keys()]) if (k.startsWith(prefix)) memCache.delete(k);
}
