// t289_local_e2e.js — Playwright smoke battery for watch.html (local mock).
const { chromium } = require('playwright');
const BASE = 'http://localhost:8899';
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS', name, detail !== undefined ? '(' + detail + ')' : ''); }
  else { fail++; console.log('FAIL', name, detail !== undefined ? '(' + detail + ')' : ''); }
}

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  let page = await ctx.newPage();
  const errors = [];
  // Sandbox-only guard: real embed pages (vidlink etc.) crash THIS sandbox's
  // headless renderer (verified by isolation — page JS is fine). Gate URL
  // correctness is still asserted via the iframe src attribute; real embed
  // liveness is checked in the live battery.
  const _blockThirdParty = async p0 => {
    await p0.route('**/*', route => {
      const u = route.request().url();
      if (u.startsWith('http://localhost:8899') || u.startsWith('https://fonts.googleapis.com') ||
          u.startsWith('https://cdnjs.cloudflare.com') || u.startsWith('https://cdn.jsdelivr.net') ||
          u.startsWith('https://fonts.gstatic.com') || u.startsWith('https://i.postimg.cc') ||
          u.startsWith('https://ruristream.vercel.app') || u.startsWith('https://image.tmdb.org') ||
          u.startsWith('https://api.giphy.com')) return route.continue();
      return route.abort();
    });
  };
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/net::|Failed to load resource|supabase-config|auth/i.test(m.text())) errors.push('console: ' + m.text()); });

  /* ═══ TV page ═══ */
  await page.goto(BASE + '/watch.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE + '/watch/tv/tmdb-tv-82873/the-kelly-clarkson-show/season/1/episode/1', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4500);

  check('tv title meta', (await page.title()).includes('Watch The Kelly Clarkson Show'), await page.title());
  check('tv title has Season 1', /Season 1/.test(await page.title()), await page.title());
  check('tv title brand-last', (await page.title()).includes('- RuriStream'));
  check('header injected (shared.js)', await page.$('#site-header, header, .site-header') !== null || await page.$eval('body', b => b.children.length > 2));
  check('iframe src gate-01 vidlink', (await page.getAttribute('#playerFrame', 'src') || '').includes('vidlink.pro/tv/82873/1/1'), await page.getAttribute('#playerFrame', 'src'));
  check('episodes panel renders', await page.$$eval('#epBody .ep-item', els => els.length) > 0);
  check('ep list first text', (await page.textContent('#epBody .ep-item .ep-txt')).includes('Episode 01'), await page.textContent('#epBody .ep-item .ep-txt'));
  check('current episode highlighted', await page.$eval('#epBody .ep-item.current', el => el.dataset.ep) === '1');
  check('play icon fa-sharp circle-play', await page.$eval('#epBody .ep-item.current .ep-icon i', el => el.className.includes('fa-sharp') && el.className.includes('fa-circle-pause')));
  check('now watching row', (await page.textContent('#nmEpisode')).startsWith('Episode 01'), await page.textContent('#nmEpisode'));
  check('6 gates rendered', await page.$$eval('.gate-btn', els => els.length) === 6);
  check('gate-01 active', await page.$eval('.gate-btn.active', el => el.textContent.includes('Gate 01')));
  check('seasons section visible (tv)', await page.$eval('#seasonsSection', el => el.classList.contains('show')));
  check('season cards present', await page.$$eval('#seasonsScroll .season-card', els => els.length) > 0);
  check('details card title', (await page.textContent('#detailsCard .dc-title')).length > 2);
  check('details grid rows', await page.$$eval('#detailsCard .dc-grid .row', els => els.length) >= 10);
  check('genre pills link to browse', await page.$eval('#detailsCard .genre-tag', el => el.getAttribute('href').startsWith('/tv/genre/')));
  check('rating card visible', await page.$eval('#ratingCard', el => el.style.display === 'block'));
  check('rating tmdb score', /\d/.test(await page.textContent('#rtTmdb')));
  check('5 stars rendered', await page.$$eval('#rtStars .rt-star', els => els.length) === 5);
  check('rating count text', (await page.textContent('#rtCount')).includes('128'), await page.textContent('#rtCount'));
  check('ranking 10 rows', await page.$$eval('#rankList .rank-card', els => els.length) === 10);
  check('ranking top3 highlighted', await page.$$eval('#rankList .rank-num.top3', els => els.length) === 3);
  check('ranking links to info page', await page.$eval('#rankList .rank-card', el => el.getAttribute('href').includes('/info/tv/tmdb-tv-')));
  check('comment count', (await page.textContent('#commentCount')) === '2');
  check('comment cards 2', await page.$$eval('#commentList .comment-card', els => els.length) === 2);
  check('comment bold parsed', await page.$eval('#commentList .comment-card .cc-body', el => !!el.querySelector('.cf-bold')));
  check('spoiler pill rendered', await page.$eval('#commentList .comment-card .cc-body', el => !!el.querySelector('.spoiler-pill')));
  check('timestamp pill parsed', await page.$eval('#commentList .comment-card .cc-body', el => !!el.querySelector('.cf-time')));
  check('more menu items (2 cards x 3)', await page.$$eval('.cc-menu .cc-menu-item', els => els.length) === 6, String(await page.$$eval('.cc-menu .cc-menu-item', els => els.length)));
  check('comment as guest hint', (await page.textContent('#casLine')).includes('guest'));

  /* interactions: view toggle */
  await page.click('#epViewToggle button[data-view="grid"]');
  await page.waitForTimeout(400);
  check('grid mode shows numbers', await page.$eval('#epBody.grid-view .ep-item .ep-txt', el => el.textContent.trim() === '01'));
  await page.click('#epViewToggle button[data-view="list"]');
  await page.waitForTimeout(300);

  /* search */
  await page.fill('#epSearch', '2');
  await page.waitForTimeout(500);
  check('search finds ep2', await page.$eval('#epBody .ep-item.search-hit', el => el.dataset.ep) === '2');
  check('search hit styling', await page.$$eval('#epBody .ep-item.search-hit', els => els.length) >= 1);
  await page.click('#epClear');
  await page.waitForTimeout(300);
  check('clear restores list', await page.$$eval('#epBody .ep-item', els => els.length) > 1);

  /* toggle switches */
  await page.click('#tgAutoNext');
  await page.waitForTimeout(200);
  check('autoNext toggle turns on', await page.$eval('#tgAutoNext', el => el.classList.contains('on')));
  check('tick mark visible when on', await page.$eval('#tgAutoNext .tg-switch', el => getComputedStyle(el, '::before').content.includes('\u2713') || getComputedStyle(el, '::before').content !== 'none'));
  await page.click('#tgPrev');
  await page.waitForTimeout(200);
  check('prev action button appears', await page.$eval('#btnPrevEp', el => el.classList.contains('show')));
  await page.click('#tgNext');
  await page.waitForTimeout(200);
  check('next action button appears', await page.$eval('#btnNextEp', el => el.classList.contains('show')));
  await page.click('#btnNextEp');
  await page.waitForTimeout(2500);
  check('next episode navigates in place', /episode\/2$/.test(page.url()), page.url());
  check('tab title updated to ep2 — still season 1', /Season 1/.test(await page.title()));
  check('iframe reloaded for ep2', (await page.getAttribute('#playerFrame', 'src') || '').includes('/1/2'), await page.getAttribute('#playerFrame', 'src'));
  check('current highlight moved to 2', await page.$eval('#epBody .ep-item.current', el => el.dataset.ep) === '2');
  check('now watching row2 updated', (await page.textContent('#nmEpisode')).startsWith('Episode 02'));

  /* gate switch */
  await page.click('.gate-btn[data-idx="1"]');
  await page.waitForTimeout(300);
  check('gate-02 selected', (await page.getAttribute('#playerFrame', 'src')).includes('vidnest.fun'), await page.getAttribute('#playerFrame', 'src'));
  check('gate-02 button active', await page.$eval('.gate-btn.active', el => el.textContent.includes('Gate 02')));

  /* sidebar switch */
  const beforeOrder = await page.$eval('.ep-side', el => getComputedStyle(el).order);
  await page.click('#switchBarsBtn');
  await page.waitForTimeout(500);
  const afterOrder = await page.$eval('.ep-side', el => getComputedStyle(el).order);
  const detOrder = await page.$eval('.detail-side', el => getComputedStyle(el).order);
  check('sidebars swapped', parseInt(beforeOrder) < parseInt(afterOrder) && parseInt(detOrder) < parseInt(afterOrder), `ep:${beforeOrder}->${afterOrder} det:${detOrder}`);
  await page.click('#switchBarsBtn');

  /* expand toggle */
  await page.click('#tgExpand');
  await page.waitForTimeout(200);
  check('expand hides details sidebar', await page.$eval('.detail-side', el => getComputedStyle(el).display === 'none'));
  await page.click('#tgExpand');

  /* report modal */
  await page.click('#reportBtn');
  await page.waitForTimeout(300);
  check('report modal opens at verify step', await page.$eval('#reportOverlay', el => el.classList.contains('show')));
  check('verify fields present', await page.$('#rfEmail') !== null && await page.$('#rfCode') !== null);
  await page.click('#reportClose');

  /* rules modal */
  await page.click('#rulesBtn');
  await page.waitForTimeout(300);
  check('rules modal opens', await page.$eval('#rulesOverlay', el => el.classList.contains('show')));
  check('rules list filled', await page.$$eval('#rulesList li', els => els.length) >= 6);
  await page.click('#rulesAccept');
  await page.click('#rulesDone');
  await page.waitForTimeout(200);
  check('rules modal closes on accept', await page.$eval('#rulesOverlay', el => !el.classList.contains('show')));

  /* spoiler reveal */
  await page.click('#commentList .spoiler-pill');
  await page.waitForTimeout(300);
  check('spoiler reveals on click', await page.$eval('#commentList .spoiler-pill', el => el.classList.contains('revealed')));

  /* ═══ MOVIE page (fresh page — the TV renderer is heavy) ═══ */
  await page.close();
  page = await ctx.newPage();
  await _blockThirdParty(page);
  page.on('pageerror', e => errors.push('pageerror: ' + e.message));
  page.on('console', m => { if (m.type() === 'error' && !/net::|Failed to load resource|supabase-config|auth/i.test(m.text())) errors.push('console: ' + m.text()); });
  await page.goto(BASE + '/watch.html', { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => localStorage.clear());
  await page.goto(BASE + '/watch/movie/tmdb-movie-1423191/resident-evil', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(4000);
  check('movie title meta', /Watch Resident Evil/.test(await page.title()), await page.title());
  check('movie title has year + no season', /Free Online in HD/.test(await page.title()) && !/Season/.test(await page.title()), await page.title());
  check('movie iframe gate-01', (await page.getAttribute('#playerFrame', 'src') || '').includes('vidlink.pro/movie/1423191'), await page.getAttribute('#playerFrame', 'src'));
  check('movie ep list single row', await page.$$eval('#epBody .ep-item', els => els.length) === 1);
  check('movie ep label', (await page.textContent('#epBody .ep-item .ep-txt')).includes('Episode 01 -'), await page.textContent('#epBody .ep-item .ep-txt'));
  check('movie no seasons section', await page.$eval('#seasonsSection', el => !el.classList.contains('show')));
  check('movie question text', (await page.textContent('#rtQuestion')) === 'How was the movie?', await page.textContent('#rtQuestion'));
  check('movie batch select', (await page.textContent('#epBatch option')).includes('Movie'));
  // Auto Next on movie → toast
  await page.click('#tgAutoNext', { force: true });
  await page.waitForTimeout(300);
  check('autoNext toast on movie', await page.$eval('#autoNextToast', el => el.classList.contains('show')));
  check('prev/next disabled on movie', await page.$eval('#tgPrev', el => el.classList.contains('disabled')));
  // rating click without login → toast + no crash
  await page.click('#rtStars .rt-star[data-n="4"]');
  await page.waitForTimeout(400);
  check('rating without login → toast shown', await page.$('#t289-toast-container') !== null);

  /* mobile viewport */
  const mp = await ctx.newPage();
  await _blockThirdParty(mp);
  await mp.setViewportSize({ width: 390, height: 844 });
  await mp.goto(BASE + '/watch.html', { waitUntil: 'domcontentloaded' });
  await mp.evaluate(() => localStorage.clear());
  await mp.goto(BASE + '/watch/tv/tmdb-tv-82873/the-kelly-clarkson-show/season/1/episode/1', { waitUntil: 'domcontentloaded' });
  await mp.waitForTimeout(3500);
  const mOrders = await mp.$$eval('#watchGrid > *', els => els.map(el => ({
    cls: el.className.split(' ')[0], order: getComputedStyle(el).order, disp: getComputedStyle(el).display,
  })));
  const vis = mOrders.filter(o => o.disp !== 'none').sort((a, b) => a.order - b.order);
  check('mobile: single column order main->ep->details',
    vis[0].cls === 'main-col' && vis[1].cls === 'ep-side' && vis[2].cls === 'detail-side', JSON.stringify(vis));
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('mobile: no horizontal overflow', overflow <= 0, String(overflow));
  check('mobile: rating card visible', await mp.$eval('#ratingCard', el => el.style.display === 'block' || el.style.display === ''));

  console.log('\nERRORS (non-network):', errors.length ? errors.slice(0, 10) : 'none');
  console.log(`\nRESULT: ${pass} PASS / ${fail} FAIL`);
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS FAIL', e); process.exit(2); });
