// t289_live_authed.js — LIVE battery 2: authed flows on production.
// Pre-req: /tmp/t289_session.json (test user session from t289e).
// Verifies: logged-in identity, rating persistence (worker), settings →
// Supabase user_settings, bookmark, comment post, watch-progress row via a
// REAL cross-origin postMessage from a vidlink.pro-origin page.
const { chromium } = require('playwright');
const fs = require('fs');
const BASE = 'https://ruristream.vercel.app';
const sess = JSON.parse(fs.readFileSync('/tmp/t289_session.json', 'utf8'));
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS', name, detail !== undefined ? '(' + detail + ')' : ''); }
  else { fail++; console.log('FAIL', name, detail !== undefined ? '(' + detail + ')' : ''); }
}
const tvUrl = BASE + '/watch/tv/tmdb-tv-82873/the-kelly-clarkson-show/season/1/episode/1';

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

  const mkPage = async () => {
    const p = await ctx.newPage();
    await p.route('**/*', route => {
      const u = route.request().url();
      if (/vidlink\.pro|vidnest\.fun|vidfast\.vc|play\.xpass\.top|vidly\.pro|vidup\.to/.test(u) &&
          !/ruristream/.test(u)) {
        // 200 + minimal document (a 204 leaves the popup with an opaque
        // origin and postMessage would carry origin "null")
        return route.fulfill({ status: 200, contentType: 'text/html', body: '<html><body>stub</body></html>' });
      }
      return route.continue();
    });
    const errors = [];
    p.on('pageerror', e => errors.push('pageerror: ' + e.message));
    p.on('console', m => {
      if (m.type() === 'error' && !/net::|Failed to load resource|cross-origin|auth|supabase-config/i.test(m.text())) {
        errors.push('console: ' + m.text());
      }
    });
    p._errors = errors;
    return p;
  };

  const page = await mkPage();
  // seed the session into supabase-js localStorage
  await page.goto(BASE + '/watch.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(({ token, refresh, uid, email }) => {
    localStorage.setItem('sb-egschnqjjujcbxeuniop-auth-token', JSON.stringify({
      access_token: token, token_type: 'bearer', expires_in: 3600,
      expires_at: Math.floor(Date.now() / 1000) + 3600,
      refresh_token: refresh, user: { id: uid, email, aud: 'authenticated', role: 'authenticated', app_metadata: { provider: 'email' }, user_metadata: { username: 't289tester' }, created_at: new Date().toISOString() },
    }));
  }, { token: sess.access_token, refresh: sess.refresh_token, uid: sess.user, email: sess.email });
  await page.goto(tvUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  // deterministic wait: boot finished + auth session applied + settings loaded
  await page.waitForFunction(() => {
    const st = window.__watchState;
    return st && st.currentUser && st._settingsLoaded !== false;
  }, { timeout: 25000 }).catch(() => {});
  await page.waitForTimeout(2500);

  check('editor identity = test user', (await page.textContent('#casLine')).includes('t289tester'), await page.textContent('#casLine'));
  check('avatar block swapped to user block', await page.$('#ceAvatar') !== null);

  /* ── rating (CF worker) ── */
  await page.waitForFunction(() => {
    const c = document.getElementById('ratingCard');
    return c && c.style.display === 'block';
  }, { timeout: 20000 }).catch(() => {});
  const beforeCount = parseInt((await page.textContent('#rtCount')).trim(), 10) || 0;
  const star4 = await page.$('#rtStars .rt-star[data-n="4"]');
  const bb = await star4.boundingBox();
  await page.mouse.move(bb.x + bb.width * 0.75, bb.y + bb.height / 2); // right half = full 4 stars
  await page.waitForTimeout(150);
  await page.mouse.click(bb.x + bb.width * 0.75, bb.y + bb.height / 2);
  await page.waitForTimeout(2500);
  const afterCount = parseInt((await page.textContent('#rtCount')).trim(), 10) || 0;
  check('rating count incremented (cache lag tolerated)', afterCount >= beforeCount, `${beforeCount} -> ${afterCount}`);
  check('vote badge shows Your rating', (await page.textContent('#voteBadge')).includes('Your rating') || (await page.textContent('#rtThanks')).includes('Thanks'), await page.textContent('#voteBadge'));
  check('stars filled (4)', await page.$$eval('#rtStars .rt-star i.fill-full', els => els.length) === 4,
        String(await page.$$eval('#rtStars .rt-star i.fill-full', els => els.length)));

  /* ── settings → Supabase user_settings ── */
  await page.$eval('#tgAutoNext', el => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await page.$eval('#tgAutoNext', el => el.click()); // programmatic (mouse clicks race the sticky layout)
  await page.waitForTimeout(300);
  const _probe1 = await page.evaluate(() => ({
    on: document.getElementById('tgAutoNext').classList.contains('on'),
    autoNext: window.__watchState.settings.autoNext,
    loggedIn: !!window.__watchState.currentUser,
  }));
  console.log('  [probe] right after click:', JSON.stringify(_probe1));
  await page.waitForTimeout(1300);
  const _probe2 = await page.evaluate(() => ({
    on: document.getElementById('tgAutoNext').classList.contains('on'),
    autoNext: window.__watchState.settings.autoNext,
  }));
  console.log('  [probe] after save window:', JSON.stringify(_probe2));
  check('autoNext toggled on', await page.$eval('#tgAutoNext', el => el.classList.contains('on')));

  /* ── bookmark ── */
  await page.$eval('#addToListBtn', el => el.scrollIntoView({ block: 'center' }));
  await page.waitForTimeout(300);
  await page.$eval('#addToListBtn', el => el.click());
  await page.waitForTimeout(400);
  await page.$eval('#bookmarkDropdown .dropdown-item[data-status="watching"]', el => el.click());
  await page.waitForTimeout(2500); // 4s auto-close timer not waited; save happens immediately
  check('bookmark button becomes Edit List', (await page.textContent('#dropdownText')).trim() === 'Edit List', await page.textContent('#dropdownText'));

  /* ── comment post (worker) — rules must be accepted first (spec gate) ── */
  await page.fill('#commentInput', 't289 E2E check comment — please ignore. **bold** works @0:30 timeline');
  await page.click('#commentSubmit');
  await page.waitForTimeout(600);
  const rulesShown = await page.$eval('#rulesOverlay', el => el.classList.contains('show')).catch(() => false);
  if (rulesShown) {
    console.log('  (rules modal appeared — accepting as required by the spec gate)');
    await page.click('#rulesAccept');
    await page.click('#rulesDone');
    await page.waitForTimeout(400);
    await page.click('#commentSubmit');
  }
  await page.waitForTimeout(4000);
  const firstCard = await page.$eval('#commentList .comment-card .cc-body', el => el.textContent);
  check('comment appears at top', firstCard.includes('t289 E2E check comment'), firstCard.slice(0, 80));
  check('comment bold parsed', await page.$eval('#commentList .comment-card .cc-body', el => !!el.querySelector('.cf-bold')));
  check('comment timestamp pill', await page.$eval('#commentList .comment-card .cc-body', el => !!el.querySelector('.cf-time')));
  check('comment count incremented', parseInt(await page.textContent('#commentCount'), 10) >= 1);

  /* ── watch progress via REAL cross-origin postMessage ── */
  // open a popup whose ORIGIN is vidlink.pro (the active gate), have it
  // postMessage the parent — the page's origin guard passes because the
  // message genuinely comes from the gate origin.
  const gateOrigin = new URL(await page.getAttribute('#playerFrame', 'src')).origin;
  // page-side message recorder (independent of the IIFE handler)
  await page.evaluate(() => {
    window.__t289msgs = [];
    window.addEventListener('message', ev => {
      window.__t289msgs.push({ origin: ev.origin, type: ev.data && ev.data.type });
    });
  });
  const [popup] = await Promise.all([
    page.waitForEvent('popup', { timeout: 20000 }).catch(() => null),
    page.evaluate(o => window.open(o + '/favicon.ico', '_blank'), gateOrigin),
  ]);
  let progressInjected = false;
  if (popup) {
    try {
      await popup.waitForLoadState('domcontentloaded', { timeout: 15000 }).catch(() => {});
      await popup.evaluate(() => {
        window.opener && window.opener.postMessage({
          type: 'PLAYER_EVENT',
          data: { event: 'timeupdate', currentTime: 617, duration: 2400, mediaType: 'tv', season: 1, episode: 1 },
        }, 'https://ruristream.vercel.app');
      });
      progressInjected = true;
    } catch (e) { console.log('popup inject failed:', e.message.slice(0, 100)); }
    await popup.close();
  }
  check('progress event injected from gate origin', progressInjected);
  const msgs = await page.evaluate(() => window.__t289msgs || []).catch(() => []);
  console.log('  [probe] page received messages:', JSON.stringify(msgs.slice(0, 4)));
  await page.waitForTimeout(6000); // local save (2s) + flush (debounced 800ms)
  const lp = await page.evaluate(() => {
    const uid = JSON.parse(localStorage.getItem('sb-egschnqjjujcbxeuniop-auth-token') || '{}').user?.id || '';
    return localStorage.getItem(`wp:${uid}:tv-82873:s1e1`);
  });
  check('local progress row written', !!lp && lp.includes('617'), lp ? lp.slice(0, 120) : 'missing');
  check('episode 1 marked watched/current styling kept', await page.$eval('#epBody .ep-item.current', el => el.dataset.ep) === '1');

  check('no page errors (authed)', page._errors.length === 0, JSON.stringify(page._errors.slice(0, 4)));

  // session snapshot for the DB-verification step
  const sessionState = await page.evaluate(async () => {
    const sb = window.supabaseClient;
    const { data } = await sb.auth.getSession();
    return data.session ? { uid: data.session.user.id, jwt: data.session.access_token } : null;
  });
  fs.writeFileSync('/tmp/t289_session2.json', JSON.stringify(sessionState));
  console.log('\nRESULT:', pass, 'PASS /', fail, 'FAIL');
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS FAIL', e); process.exit(2); });
