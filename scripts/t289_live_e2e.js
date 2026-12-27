// t289_live_e2e.js — LIVE battery 1 for the TMDB watch page on production.
// UI/structure/link/data checks against https://ruristream.vercel.app.
// Authed write flows are battery 2 (t289_live_authed.js).
const { chromium } = require('playwright');
const BASE = 'https://ruristream.vercel.app';
let pass = 0, fail = 0;
function check(name, cond, detail) {
  if (cond) { pass++; console.log('PASS', name, detail !== undefined ? '(' + detail + ')' : ''); }
  else { fail++; console.log('FAIL', name, detail !== undefined ? '(' + detail + ')' : ''); }
}

(async () => {
  const browser = await chromium.launch({ args: ['--disable-dev-shm-usage', '--no-sandbox', '--disable-gpu'] });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });

  const mkPage = async () => {
    const p = await ctx.newPage();
    const errors = [];
    // sandbox-only guard: some real embeds crash THIS sandbox's chromium
    // (verified: page JS never crashes — only the embed document does).
    // iframe src correctness is asserted separately.
    await p.route('**/*', route => {
      const u = route.request().url();
      if (/vidlink\.pro|vidnest\.fun|vidfast\.vc|play\.xpass\.top|vidly\.pro|vidup\.to/.test(u)) {
        return route.fulfill({ status: 204, body: '' });
      }
      return route.continue();
    });
    p.on('pageerror', e => errors.push('pageerror: ' + e.message));
    p.on('console', m => {
      if (m.type() === 'error' && !/net::|Failed to load resource|supabase|auth|cross-origin|localhost/i.test(m.text())) {
        errors.push('console: ' + m.text());
      }
    });
    p._errors = errors;
    return p;
  };

  /* ═══ TV page ═══ */
  let page = await mkPage();
  const tvUrl = BASE + '/watch/tv/tmdb-tv-82873/the-kelly-clarkson-show/season/1/episode/1';
  let r = await page.goto(tvUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  check('tv URL HTTP 200', r.status() === 200, 'HTTP ' + r.status());
  await page.waitForTimeout(7000);

  check('tv tab title pattern', /Watch .+ Season 1 Free Online in HD - RuriStream|Watch .+ \(\d{4}\) Season 1/.test(await page.title()), await page.title());
  check('tv title brand last', (await page.title()).includes('RuriStream'));
  check('header rendered (shared.js)', await page.$('#siteHeader') !== null);
  check('breadcrumbs: type = TV Show', (await page.textContent('#typeName')).trim() === 'TV Show');
  check('breadcrumbs: title filled', (await page.textContent('#breadcrumbTitle')).trim().length > 2);
  check('typeLink targets browse', (await page.getAttribute('#typeLink', 'href') || '').includes('/browse'));
  const gateSrc = await page.getAttribute('#playerFrame', 'src');
  check('tv iframe on a gate', /vidlink\.pro\/tv\/82873\/1\/1|vidnest\.fun|vidfast\.vc|play\.xpass\.top|vidly\.pro|vidup\.to/.test(gateSrc || ''), gateSrc);
  check('tv gate src season1 ep1', /\/1\/1(\?|$)/.test(gateSrc || ''), gateSrc);
  check('6 gates rendered', await page.$$eval('.gate-btn', els => els.length) === 6);
  check('episodes rendered from live TMDB', await page.$$eval('#epBody .ep-item', els => els.length) > 0,
        String(await page.$$eval('#epBody .ep-item', els => els.length)));
  check('current ep highlighted', await page.$eval('#epBody .ep-item.current', el => el.dataset.ep) === '1');
  check('now watching row', (await page.textContent('#nmEpisode')).startsWith('Episode 01'));
  check('details card title', (await page.textContent('#detailsCard .dc-title')).trim().length > 2, await page.textContent('#detailsCard .dc-title'));
  check('details grid rich (≥10 rows)', await page.$$eval('#detailsCard .dc-grid .row', els => els.length) >= 10,
        String(await page.$$eval('#detailsCard .dc-grid .row', els => els.length)));
  check('genre pills → /tv/genre/', await page.$eval('#detailsCard .genre-tag', el => el.getAttribute('href').startsWith('/tv/genre/')));
  check('rating card visible', await page.$eval('#ratingCard', el => el.style.display === 'block'));
  check('rating TMDB score shown', /\d/.test(await page.textContent('#rtTmdb')));
  check('rating question (tv)', (await page.textContent('#rtQuestion')).includes('show'));
  check('5 stars', await page.$$eval('#rtStars .rt-star', els => els.length) === 5);
  check('ranking 10 rows', await page.$$eval('#rankList .rank-card', els => els.length) === 10,
        String(await page.$$eval('#rankList .rank-card', els => els.length)));
  check('ranking top3 gold', await page.$$eval('#rankList .rank-num.top3', els => els.length) === 3);
  check('ranking → info pages', await page.$eval('#rankList .rank-card', el => el.getAttribute('href').includes('/info/tv/')));
  check('more like this grid filled', await page.$$eval('#mltGrid .mlt-card', els => els.length) >= 8,
        String(await page.$$eval('#mltGrid .mlt-card', els => els.length)));
  check('mlt → info pages', await page.$eval('#mltGrid .mlt-card', el => el.getAttribute('href').includes('/info/tv/')));
  check('mlt heading style consistent', await page.$eval('#mltMain .mlt-heading', el => getComputedStyle(el).fontFamily.includes('Archivo')));
  check('comments heading present', (await page.textContent('#commentsMain .comments-heading')).trim() === 'Comments');
  check('comment count node', /\d+/.test(await page.textContent('#commentCount')));
  check('comment editor present', await page.$('#commentInput') !== null);
  check('comment rules note', (await page.textContent('.cnote')).includes('comment rules'));
  check('seasons section (tv)', await page.$eval('#seasonsSection', el => el.classList.contains('show')));
  check('season cards → watch urls', await page.$eval('#seasonsScroll .season-card', el => el.getAttribute('href').includes('/watch/tv/tmdb-tv-82873')));
  check('bookmark button', (await page.textContent('#dropdownText')).trim() === 'Add to List');
  check('report button', (await page.textContent('#reportBtn')).includes('Report'));
  check('switch side-bars button', (await page.textContent('#switchBarsBtn')).includes('Switch side-bars'));
  check('no page errors (tv)', page._errors.length === 0, JSON.stringify(page._errors.slice(0, 4)));

  // episode click → in-place navigation
  const ep2 = await page.$('#epBody .ep-item[data-ep="2"]');
  if (ep2) {
    await ep2.click();
    await page.waitForTimeout(2500);
    check('episode click navigates in place', /episode\/2$/.test(page.url()), page.url());
    check('iframe now ep2', /\/1\/2(\?|$)/.test(await page.getAttribute('#playerFrame', 'src') || ''), await page.getAttribute('#playerFrame', 'src'));
    check('title still Season 1', /Season 1/.test(await page.title()));
  } else {
    check('episode 2 exists', false, 'missing');
  }

  /* gate switch */
  await page.click('.gate-btn[data-idx="2"]');
  await page.waitForTimeout(1200);
  check('gate-03 switch works', (await page.getAttribute('#playerFrame', 'src') || '').includes('vidfast.vc'), await page.getAttribute('#playerFrame', 'src'));
  await page.click('.gate-btn[data-idx="0"]');
  await page.waitForTimeout(800);

  /* sidebars switch + expand */
  await page.click('#switchBarsBtn');
  await page.waitForTimeout(400);
  check('sidebars swapped live', await page.$eval('#watchGrid', el => el.classList.contains('swapped')));
  await page.click('#switchBarsBtn');
  await page.waitForTimeout(300);
  await page.click('#tgExpand');
  await page.waitForTimeout(300);
  check('expand hides details', await page.$eval('.detail-side', el => getComputedStyle(el).display === 'none'));
  await page.click('#tgExpand');
  await page.waitForTimeout(300);

  /* report modal (guest → verify step) */
  await page.click('#reportBtn');
  await page.waitForTimeout(500);
  check('report modal opens (guest verify step)', await page.$eval('#reportOverlay', el => el.classList.contains('show')));
  check('verify step visible for guest', await page.$eval('#verifyStep', el => el.style.display !== 'none'));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(300);

  await page.close();

  /* ═══ MOVIE page ═══ */
  page = await mkPage();
  r = await page.goto(BASE + '/watch/movie/tmdb-movie-1423191/resident-evil', { waitUntil: 'domcontentloaded', timeout: 45000 });
  check('movie URL HTTP 200', r.status() === 200, 'HTTP ' + r.status());
  await page.waitForTimeout(7000);
  check('movie tab title pattern', /Watch .+ \(\d{4}\) Free Online in HD - RuriStream|Watch .+ Free Online in HD - RuriStream/.test(await page.title()), await page.title());
  check('movie title no Season word', !/Season/.test(await page.title()), await page.title());
  const mSrc = await page.getAttribute('#playerFrame', 'src');
  check('movie iframe movie path', /\/movie\/1423191/.test(mSrc || ''), mSrc);
  check('movie single episode row', await page.$$eval('#epBody .ep-item', els => els.length) === 1);
  check('movie ep label "Episode 01 - {title}"', (await page.textContent('#epBody .ep-item .ep-txt')).includes('Episode 01 - '));
  check('movie no seasons', await page.$eval('#seasonsSection', el => !el.classList.contains('show')));
  check('movie rating question', (await page.textContent('#rtQuestion')).trim() === 'How was the movie?');
  check('movie ranking = movies', await page.$eval('#rankList .rank-card', el => el.getAttribute('href').includes('/info/movie/')));
  check('no page errors (movie)', page._errors.length === 0, JSON.stringify(page._errors.slice(0, 4)));

  /* ═══ Mobile serialization ═══ */
  const mp = await ctx.newPage();
  await mp.setViewportSize({ width: 390, height: 844 });
  await mp.goto(tvUrl, { waitUntil: 'domcontentloaded', timeout: 45000 });
  await mp.waitForTimeout(7000);
  const mOrders = await mp.$$eval('#watchGrid > *', els => els.map(el => ({
    cls: el.className.split(' ')[0], order: getComputedStyle(el).order, disp: getComputedStyle(el).display,
  })));
  const vis = mOrders.filter(o => o.disp !== 'none').sort((a, b) => a.order - b.order);
  check('mobile: main→ep→details order', vis[0].cls === 'main-col' && vis[1].cls === 'ep-side' && vis[2].cls === 'detail-side', JSON.stringify(vis));
  const overflow = await mp.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('mobile: no horizontal overflow', overflow <= 0, String(overflow));
  const rankMobileVisible = await mp.$eval('#rankMobileBand', el => getComputedStyle(el).display !== 'none');
  check('mobile: Top Ranking serialized after MLT', rankMobileVisible);
  check('mobile: rating card visible', await mp.$eval('#ratingCard', el => el.style.display === 'block'));

  console.log('\nRESULT:', pass, 'PASS /', fail, 'FAIL');
  await browser.close();
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS FAIL', e); process.exit(2); });
