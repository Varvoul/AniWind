// Vercel Serverless Function: avatar-collection (t268)
// GET /api/avatar-collection
//
// Lists the "Choose from Collection" avatar images (Qencode
// Profile_Picture/ folder) and returns name + public CDN URL pairs for the
// sign-up avatar picker. Replaces the old direct
// supabase.storage.from('Aniumi').list('profile_ava') call so the browser
// never talks to storage credentials.
//
// Caching: response is marked s-maxage=600 + stale-while-revalidate so Vercel
// edge caches it; a warm instance also keeps an in-memory copy. Qencode is
// therefore hit at most once per 10 minutes — rapid requests can never
// exhaust or rate-limit the bucket.
//
// Response: { ok: true, avatars: [{ name, url }], ts }

import { presignedUrl, QENCODE_PUBLIC_CDN_BASE } from '../_lib/qencode.js';

const MEM_TTL_MS = 10 * 60 * 1000;
let memCache = { ts: 0, avatars: null };

function json(res, status, body, cacheable = false) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', cacheable
    ? 'public, s-maxage=600, stale-while-revalidate=86400'
    : 'no-store');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method !== 'GET') return json(res, 405, { ok: false, error: 'GET only' });

  if (memCache.avatars && Date.now() - memCache.ts < MEM_TTL_MS) {
    return json(res, 200, { ok: true, avatars: memCache.avatars, ts: memCache.ts, src: 'memory' }, true);
  }

  try {
    const listUrl = presignedUrl('GET', '', {
      'list-type': '2',
      'prefix': 'Profile_Picture/',
      'max-keys': '60',
    });
    const upstream = await fetch(listUrl, { signal: AbortSignal.timeout(10000) });
    if (!upstream.ok) {
      console.error('[avatar-collection] list failed:', upstream.status, (await upstream.text()).slice(0, 200));
      return json(res, 502, { ok: false, error: 'Collection unavailable' });
    }
    const xml = await upstream.text();
    const keys = [...xml.matchAll(/<Key>([^<]+)<\/Key>/g)].map(m => m[1]);
    const avatars = keys
      .filter(k => k.startsWith('Profile_Picture/') && !k.endsWith('/') && /\.(jpe?g|png|webp|gif)$/i.test(k))
      .map(k => ({
        name: k.slice('Profile_Picture/'.length),
        url: `${QENCODE_PUBLIC_CDN_BASE}/${k.split('/').map(s => encodeURIComponent(s)).join('/')}`,
      }));

    memCache = { ts: Date.now(), avatars };
    return json(res, 200, { ok: true, avatars, ts: memCache.ts, src: 'origin' }, true);
  } catch (e) {
    console.error('[avatar-collection] error:', e.message);
    // serve stale memory cache if we have one
    if (memCache.avatars) {
      return json(res, 200, { ok: true, avatars: memCache.avatars, ts: memCache.ts, src: 'stale-memory' }, true);
    }
    return json(res, 502, { ok: false, error: 'Collection unavailable' });
  }
}
