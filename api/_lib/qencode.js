// api/_lib/qencode.js — server-side Qencode S3 helper (t268).
// Node implementation of AWS SigV4 for:
//   - presigned GET/HEAD URLs (used by the CDN worker; here for LIST)
//   - header-signed PUT (object upload with Cache-Control + Content-Type)
// Credentials come from Vercel env vars ONLY — never shipped client-side.
import crypto from 'crypto';

const ENDPOINT = process.env.QENCODE_S3_ENDPOINT || 'https://eu-central.s3.qencode.com';
const BUCKET   = process.env.QENCODE_BUCKET || 'aniwindy';
const REGION   = 'eu-central-1';

function amzDate(d = new Date()) {
  const p = n => String(n).padStart(2, '0');
  return `${d.getUTCFullYear()}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}T${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`;
}

function encodeS3Key(key) {
  return key.split('/').map(seg =>
    encodeURIComponent(seg).replace(/[!'()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0'))
  ).join('/');
}

function hmacBuf(key, data) {
  return crypto.createHmac('sha256', key).update(data, 'utf8').digest();
}

function creds() {
  const ak = process.env.QENCODE_S3_ACCESS_KEY;
  const sk = process.env.QENCODE_S3_SECRET_KEY;
  if (!ak || !sk) throw new Error('Qencode credentials not configured (QENCODE_S3_ACCESS_KEY/QENCODE_S3_SECRET_KEY)');
  return { ak, sk };
}

/**
 * Presigned GET/LIST URL (query auth) — works everywhere, no headers needed.
 * query: extra query params, e.g. { 'list-type': '2', prefix: 'Profile_Picture/' }
 */
export function presignedUrl(method, path, query = {}, expires = 900) {
  const { ak, sk } = creds();
  const now = amzDate();
  const dateStamp = now.slice(0, 8);
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;
  const canonicalUri = `/${BUCKET}/${encodeS3Key(path)}`;
  const host = new URL(ENDPOINT).host;
  const q = {
    'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
    'X-Amz-Credential': `${ak}/${scope}`,
    'X-Amz-Date': now,
    'X-Amz-Expires': String(expires),
    'X-Amz-SignedHeaders': 'host',
    ...query,
  };
  const sortedQ = Object.keys(q).sort().map(k => `${k}=${encodeURIComponent(q[k])}`).join('&');
  const canonicalRequest = [method.toUpperCase(), canonicalUri, sortedQ, `host:${host}\n`, 'host', 'UNSIGNED-PAYLOAD'].join('\n');
  const stringToSign = ['AWS4-HMAC-SHA256', now, scope, crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  let k = hmacBuf(`AWS4${sk}`, dateStamp);
  k = hmacBuf(k, REGION); k = hmacBuf(k, 's3'); k = hmacBuf(k, 'aws4_request');
  const signature = crypto.createHmac('sha256', k).update(stringToSign).digest('hex');
  return `${ENDPOINT}${canonicalUri}?${sortedQ}&X-Amz-Signature=${signature}`;
}

/**
 * Header-signed PUT with content-type + cache-control in the signature.
 * Returns { url, headers } for fetch().
 */
export function signedPut(path, { contentType, cacheControl }) {
  const { ak, sk } = creds();
  const now = amzDate();
  const dateStamp = now.slice(0, 8);
  const payloadHash = 'UNSIGNED-PAYLOAD';
  const canonicalUri = `/${BUCKET}/${encodeS3Key(path)}`;
  const host = new URL(ENDPOINT).host;
  const headers = {
    'host': host,
    'x-amz-content-sha256': payloadHash,
    'x-amz-date': now,
    ...(cacheControl ? { 'cache-control': cacheControl } : {}),
    ...(contentType ? { 'content-type': contentType } : {}),
  };
  const names = Object.keys(headers).sort();
  const canonicalHeaders = names.map(k => `${k}:${headers[k]}\n`).join('');
  const canonicalRequest = ['PUT', canonicalUri, '', canonicalHeaders, names.join(';'), payloadHash].join('\n');
  const scope = `${dateStamp}/${REGION}/s3/aws4_request`;
  const stringToSign = ['AWS4-HMAC-SHA256', now, scope, crypto.createHash('sha256').update(canonicalRequest).digest('hex')].join('\n');
  let k = hmacBuf(`AWS4${sk}`, dateStamp);
  k = hmacBuf(k, REGION); k = hmacBuf(k, 's3'); k = hmacBuf(k, 'aws4_request');
  const signature = crypto.createHmac('sha256', k).update(stringToSign).digest('hex');
  const auth = `AWS4-HMAC-SHA256 Credential=${ak}/${scope}, SignedHeaders=${names.join(';')}, Signature=${signature}`;
  return { url: `${ENDPOINT}${canonicalUri}`, headers: { ...headers, 'Authorization': auth } };
}

export const QENCODE_PUBLIC_CDN_BASE = process.env.QENCODE_PUBLIC_CDN_BASE || 'https://qencode-cdn.bionmovies47.workers.dev';
