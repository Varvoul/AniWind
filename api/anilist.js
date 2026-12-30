// ─────────────────────────────────────────────────────────────────────────
// /api/anilist — server-side AniList GraphQL POST passthrough.
//
// HISTORY: browser pages used to POST AniList queries to graphql.anilist.co
// directly; this function keeps that contract (POST { query, variables } ->
// raw GraphQL JSON) while hiding the network hop from the client.
//
// t295 USAGE-SAFETY + RESILIENCE (2026-12-30):
//   1. Warm-instance response memoize — identical (query + variables) bodies
//      are served from process memory for 10 minutes. Hot pages re-send the
//      same GraphQL documents on every visit; under the December traffic
//      surge that meant a fresh upstream round-trip (and full invocation)
//      for every repeat query. A memo hit costs ~1ms of CPU.
//   2. Fallback leg — when graphql.anilist.co fails/rate-limits, the same
//      POST is retried against the owner's anilist-koto-graphql chain (the
//      -ver deployment on the 2nd account first, the 1st-account project as
//      the automatic lower leg; see cf-worker-auth.js WORKER_CHAINS). Same
//      passthrough contract, same response shape.
//   3. lastGood — the most recent successful payload is kept for 15 minutes
//      and served (with X-Data-Source: last-good) if both upstream legs die,
//      so info/watch pages keep rendering instead of erroring.
//
// POST responses are never edge-cached by Vercel (GET/HEAD only), so the
// memoize layer is what keeps repeat invocations cheap here.
// ─────────────────────────────────────────────────────────────────────────

import { cfWorkerFetch } from './_lib/cf-worker-auth.js';
import { createHash } from 'node:crypto';

const MEMO_TTL_MS = 10 * 60 * 1000;      // identical-body response memo
const LASTGOOD_TTL_MS = 15 * 60 * 1000;  // emergency stale serve
const MEMO_MAX_ENTRIES = 500;            // tiny cap — hot queries only

const memoStore = new Map();     // key -> { data, expiresAt }
const lastGoodStore = new Map(); // key -> { data, savedAt }

function bodyKey(query, variables) {
  return createHash('sha256').update(JSON.stringify([query || '', variables || null])).digest('hex').slice(0, 32);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    return res.status(405).json({ error: 'Method not allowed, use POST' });
  }
  res.setHeader('Cache-Control', 'no-store');

  try {
    // Read the raw request stream ourselves — Vercel's automatic body
    // parser can come back empty for requests sent without Content-Length
    // (e.g. from Cloudflare Workers' fetch(), which streams chunked).
    const chunks = [];
    for await (const chunk of req) {
      chunks.push(chunk);
    }
    const rawBody = Buffer.concat(chunks).toString('utf-8');

    let parsed;
    try {
      parsed = rawBody ? JSON.parse(rawBody) : null;
    } catch (e) {
      return res.status(400).json({ error: 'Invalid JSON body', rawPreview: rawBody.slice(0, 200) });
    }

    const { query, variables } = parsed || {};

    if (!query) {
      return res.status(400).json({ error: 'Missing query in request body', receivedKeys: parsed ? Object.keys(parsed) : null });
    }

    const key = bodyKey(query, variables);
    const now = Date.now();

    // 1. Warm-instance memo hit — identical query already answered recently.
    const hit = memoStore.get(key);
    if (hit && hit.expiresAt > now) {
      res.setHeader('X-Data-Source', 'memo-hit');
      return res.status(200).json(hit.data);
    }

    // 2. Primary leg — AniList GraphQL API directly.
    try {
      const anilistRes = await fetch('https://graphql.anilist.co', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'Accept': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(12000),
      });
      const data = await anilistRes.json().catch(() => null);
      if (anilistRes.ok && data && data.data !== undefined) {
        // Cache the success (bounded store — drop the oldest entry when full).
        if (memoStore.size >= MEMO_MAX_ENTRIES) {
          const oldest = memoStore.keys().next().value;
          if (oldest !== undefined) memoStore.delete(oldest);
        }
        memoStore.set(key, { data, expiresAt: now + MEMO_TTL_MS });
        lastGoodStore.set(key, { data, savedAt: now });
        res.setHeader('X-Data-Source', 'anilist-direct');
        return res.status(anilistRes.status).json(data);
      }
      // Non-OK (rate limit / AniList outage) → fall through to leg 2.
      console.warn(`[api/anilist] primary leg HTTP ${anilistRes.status} — trying koto chain`);
    } catch (err) {
      console.warn('[api/anilist] primary leg failed:', err.message);
    }

    // 3. Fallback leg — owner koto-graphql chain (koto-ver → koto 1st acct).
    // The chain helper resolves the -ver deployment first and the paused
    // 1st-account project second, transparently.
    try {
      const kotoRes = await cfWorkerFetch('anilist-koto-graphql', '/api/anilist', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ query, variables }),
        signal: AbortSignal.timeout(15000),
      });
      const data = await kotoRes.json().catch(() => null);
      if (kotoRes.ok && data && data.data !== undefined) {
        memoStore.set(key, { data, expiresAt: now + MEMO_TTL_MS });
        lastGoodStore.set(key, { data, savedAt: now });
        res.setHeader('X-Data-Source', 'koto-graphql');
        return res.status(200).json(data);
      }
      console.warn(`[api/anilist] koto chain leg HTTP ${kotoRes.status}`);
    } catch (err) {
      console.warn('[api/anilist] koto chain leg failed:', err.message);
    }

    // 4. lastGood — recent successful copy of the SAME query, if any.
    const good = lastGoodStore.get(key);
    if (good && (now - good.savedAt) < LASTGOOD_TTL_MS) {
      res.setHeader('X-Data-Source', 'last-good');
      return res.status(200).json(good.data);
    }

    return res.status(502).json({ error: 'AniList GraphQL unavailable upstream', detail: 'all legs failed' });
  } catch (err) {
    return res.status(500).json({ error: 'Proxy error', message: err.message });
  }
}
