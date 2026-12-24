// Vercel Serverless Function: avatar-upload (t268)
// POST /api/avatar-upload
//
// Receives the (already client-resized) avatar image as the RAW request body
// and uploads it to the private Qencode "aniwindy" bucket under
// Device_Upload_Profile_pictures/<uid>/<timestamp>.<ext>, then returns the
// public CDN URL (qencode-cdn Cloudflare worker, edge-cached).
//
// SECURITY:
//   - Qencode credentials live in Vercel env vars only (QENCODE_S3_*), never
//     in any client-side file.
//   - Same-origin gate: browsers always send Origin/Referer on POST fetches;
//     requests without one are rejected (blocks direct scripted abuse).
//   - Content-Type must be image/*, body capped at 3 MB (client pre-resizes
//     to 256x256 JPEG), per-IP in-memory rate limit (30/hour).
//
// Request headers:
//   Content-Type: image/jpeg|image/png|image/webp
//   X-Uid: <user uuid or guest id>       (sanitized, used as folder name)
//   X-Filename: original name            (extension only is used)
//
// Response: { ok: true, url: "https://qencode-cdn.../Device_Upload_Profile_pictures/..." }

const MAX_BYTES = 3 * 1024 * 1024;
const ALLOWED_CT = /^image\/(jpeg|jpg|png|webp)$/i;
const ORIGIN_ALLOW = [
  'https://ruristream.vercel.app',
  'https://rowana.vercel.app',
  'https://aniwind-quanzhis-projects.vercel.app',
  'https://aniwind-git-main-quanzhis-projects.vercel.app',
  'http://localhost:3000',
  'http://127.0.0.1:3000',
];
// per-instance rate limiting (Vercel functions are short-lived; this is a
// backstop against bursts, not a full WAF)
const rlMap = new Map();
const RL_LIMIT = 30;
const RL_WINDOW_MS = 60 * 60 * 1000;

function json(res, status, body) {
  res.status(status).setHeader('Content-Type', 'application/json');
  res.setHeader('Cache-Control', 'no-store');
  return res.status(status).json(body);
}

export default async function handler(req, res) {
  if (req.method !== 'POST') return json(res, 405, { ok: false, error: 'POST only' });

  const origin = req.headers.origin || '';
  const referer = req.headers.referer || '';
  const srcOk = (origin && ORIGIN_ALLOW.some(o => origin.startsWith(o))) ||
                (!origin && referer && ORIGIN_ALLOW.some(o => referer.startsWith(o)));
  if (!srcOk) return json(res, 403, { ok: false, error: 'Forbidden origin' });

  const ip = req.headers['x-forwarded-for']?.split(',')[0]?.trim() || 'unknown';
  const now = Date.now();
  let rec = rlMap.get(ip);
  if (!rec || rec.windowEnd < now) { rec = { count: 0, windowEnd: now + RL_WINDOW_MS }; rlMap.set(ip, rec); }
  rec.count++;
  if (rec.count > RL_LIMIT) return json(res, 429, { ok: false, error: 'Too many uploads, try again later' });

  const ctype = String(req.headers['content-type'] || '').split(';')[0].trim();
  if (!ALLOWED_CT.test(ctype)) return json(res, 415, { ok: false, error: 'Only image uploads allowed' });

  const uidRaw = String(req.headers['x-uid'] || 'guest');
  const uid = uidRaw.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 64) || 'guest';
  const extRaw = String(req.headers['x-filename'] || '').split('.').pop() || 'jpg';
  const ext = /^[a-zA-Z0-9]{2,5}$/.test(extRaw) ? extRaw.toLowerCase() : 'jpg';

  // collect raw body
  const chunks = [];
  let size = 0;
  let tooLarge = false;
  await new Promise((resolve) => {
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BYTES) { tooLarge = true; req.destroy(); resolve(); return; }
      chunks.push(c);
    });
    req.on('end', resolve);
    req.on('error', resolve);
  });
  if (tooLarge) return json(res, 413, { ok: false, error: 'Image too large (max 3 MB)' });
  const body = Buffer.concat(chunks);
  if (!body.length) return json(res, 400, { ok: false, error: 'Empty body' });

  // sniff magic bytes — trust nothing from the client
  const isJpg = body[0] === 0xFF && body[1] === 0xD8;
  const isPng = body[0] === 0x89 && body[1] === 0x50 && body[2] === 0x4E && body[3] === 0x47;
  const isWebp = body.slice(0, 4).toString('ascii') === 'RIFF' && body.slice(8, 12).toString('ascii') === 'WEBP';
  if (!isJpg && !isPng && !isWebp) return json(res, 415, { ok: false, error: 'Not a valid image' });

  const { signedPut, QENCODE_PUBLIC_CDN_BASE } = await import('../_lib/qencode.js');
  const path = `Device_Upload_Profile_pictures/${uid}/${Date.now()}.${ext}`;
  const { url: putUrl, headers: putHeaders } = signedPut(path, {
    contentType: ctype,
    cacheControl: 'public, max-age=31536000, immutable',
  });
  try {
    const upstream = await fetch(putUrl, { method: 'PUT', headers: putHeaders, body });
    if (!upstream.ok) {
      const detail = (await upstream.text()).slice(0, 200);
      console.error('[avatar-upload] put failed:', upstream.status, detail);
      return json(res, 502, { ok: false, error: 'Storage upload failed' });
    }
  } catch (e) {
    console.error('[avatar-upload] put error:', e.message);
    return json(res, 502, { ok: false, error: 'Storage upload failed' });
  }

  const publicUrl = `${QENCODE_PUBLIC_CDN_BASE}/${path}`;
  return json(res, 200, { ok: true, url: publicUrl });
}
