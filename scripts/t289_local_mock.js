// t289_local_mock.js — local smoke test server for watch.html.
// Serves the site files from aniwind/ and mocks /api/tumi/* + /api/watch/*
// with REAL payloads fetched once from the live relay (no creds needed —
// /api/tumi is public server-side). This lets the page boot end-to-end
// offline while testing real rendering logic.
const http = require('http');
const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..') + '/';
const PORT = 8899;

const MIME = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.png': 'image/png', '.json': 'application/json', '.svg': 'image/svg+xml' };

const TV_ID = 82873, MOVIE_ID = 1423191;

async function fetchLive(p) {
  const r = await fetch('https://ruristream.vercel.app/api/' + p, { headers: { Accept: 'application/json' } });
  if (!r.ok) throw new Error('live ' + p + ' HTTP ' + r.status);
  return r.json();
}

const cache = {};
async function getLive(p) {
  if (!cache[p]) cache[p] = await fetchLive(p);
  return cache[p];
}

const server = http.createServer(async (req, res) => {
  const u = new URL(req.url, 'http://localhost');
  const cors = {
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization',
  };
  if (req.method === 'OPTIONS') { res.writeHead(204, cors); return res.end(); }

  try {
    // ── supabase config (anon client boot) ──
    if (u.pathname === '/api/supabase-config') {
      const live = await fetch('https://ruristream.vercel.app/api/supabase-config').then(r => r.json());
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      return res.end(JSON.stringify({ url: 'https://egschnqjjujcbxeuniop.supabase.co', anonKey: 'sb_publishable_lTVG-pZziF8uF-pA2BoYhQ_S4fM3z2H' }));
    }
    // ── t-umi mock (real payloads) ──
    if (u.pathname.startsWith('/api/tumi/')) {
      const p = u.pathname.replace('/api/tumi/', '');
      let data;
      if (p === `tv/${TV_ID}`) {
        data = await getLive(`tumi/tv/${TV_ID}?append_to_response=credits,videos,external_ids,images,content_ratings,release_dates,recommendations,similar&include_image_language=en,null`);
      } else if (p === `tv/${TV_ID}/season/1`) {
        data = await getLive(`tumi/tv/${TV_ID}/season/1`);
      } else if (p === `movie/${MOVIE_ID}`) {
        data = await getLive(`tumi/movie/${MOVIE_ID}?append_to_response=credits,videos,external_ids,images,content_ratings,release_dates,recommendations,similar&include_image_language=en,null`);
      } else if (p.startsWith('tv/popular') || p === 'tv/popular') {
        data = await getLive('tumi/tv/popular?language=en-US&page=1');
      } else if (p.startsWith('movie/popular')) {
        data = await getLive('tumi/movie/popular?language=en-US&page=1');
      } else if (p.startsWith('discover/')) {
        const kind = p.split('/')[1];
        data = await getLive(`tumi/discover/${kind}?with_genres=18&sort_by=popularity.desc&include_adult=false&language=en-US&page=1`);
      } else {
        data = { error: 'not mocked: ' + p };
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      return res.end(JSON.stringify(data));
    }
    // ── ruri-watch mock (deterministic in-memory) ──
    if (u.pathname.startsWith('/api/watch/')) {
      const p = u.pathname.replace('/api/watch/', '').replace(/^\/+/, '') || '/';
      if (p === 'comments' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
        return res.end(JSON.stringify({
          ok: true, total: 2,
          items: [
            { id: 'c1', media_key: 'tv-82873', season_ep: '1-1', user_id: 'u1', username: 'StreamFan', avatar_url: null,
              content: 'This show is **great** @0:12 the opening slaps. ||secret twist here||', has_spoiler: 0, gif: null,
              likes: 4, dislikes: 1, replies: 1, created_at: Date.now() - 3600e3, updated_at: Date.now() },
            { id: 'c2', media_key: 'tv-82873', season_ep: '1-2', user_id: 'u2', username: 'MovieBuff', avatar_url: null,
              content: 'Episode 2 was wild [gif]https://media.tenor.com/x/test.gif[/gif]', has_spoiler: 0, gif: null,
              likes: 2, dislikes: 0, replies: 0, created_at: Date.now() - 7200e3, updated_at: Date.now() },
          ],
          next_cursor: null,
        }));
      }
      if (p === 'replies' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
        return res.end(JSON.stringify({ ok: true, items: [
          { id: 'r1', parent_id: 'c1', user_id: 'u3', username: 'ReplyGuy', avatar_url: null,
            content: 'Agreed!', has_spoiler: 0, gif: null, likes: 1, dislikes: 0, created_at: Date.now() - 3000e3 },
        ] }));
      }
      if (p === 'rating' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
        return res.end(JSON.stringify({ ok: true, count: 128, avg10: 8.4, mine: null }));
      }
      if (req.method === 'POST') {
        let body = '';
        req.on('data', c => body += c);
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
          res.end(JSON.stringify({ ok: true }));
        });
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', ...cors });
      return res.end(JSON.stringify({ ok: true }));
    }

    // ── static files (watch routes rewrite like vercel.json) ──
    let file = u.pathname;
    if (file === '/') file = '/index.html';
    if (/^\/watch\/(tv|movie)\//.test(file)) file = '/watch.html';
    if (/^\/(info|browse|watch)$/.test(file)) file = '/' + file + '.html';
    const fp = path.join(ROOT, file);
    if (!fp.startsWith(ROOT)) { res.writeHead(403); return res.end(); }
    if (fs.existsSync(fp) && fs.statSync(fp).isFile()) {
      const ext = path.extname(fp);
      res.writeHead(200, { 'Content-Type': MIME[ext] || 'application/octet-stream' });
      return res.end(fs.readFileSync(fp));
    }
    res.writeHead(404, { 'Content-Type': 'text/plain' });
    res.end('not found: ' + file);
  } catch (e) {
    res.writeHead(500, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ error: String(e.message) }));
  }
});

server.listen(PORT, () => console.log('mock server on :' + PORT));
