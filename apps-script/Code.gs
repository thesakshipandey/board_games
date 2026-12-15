/**
 * The Game Shelf: server jobs (Google Apps Script)
 * ------------------------------------------------
 * The website now reads and writes a Supabase database directly. This script is the part
 * that has to run on a server:
 *   - every 15 minutes: India prices from BGFinder (every listing; changes are recorded and pushed to open pages)
 *   - every 6 hours: prices abroad from the BoardGamePrices.co.uk API (by BGG id, in rupees)
 *   - nightly: BGG data (with the app token), BGG ranks, card sleeves, counterfeit prices,
 *              and a copy of the database back into the Google Sheet (so SUMMARY / BUY LIST keep working)
 *   - welcome email: Supabase calls this after someone signs up; it is sent from your Gmail
 *   - owner tools: BoardGameGeek search for the "Add a game" page (the BGG token stays here)
 *   - members: add any BoardGameGeek game, import a BGG collection
 *
 * Deploy:  Deploy > Manage deployments > Edit > New version   (Execute as: Me, Who has access: Anyone)
 * Script properties (Project Settings > Script properties):
 *   BGG_TOKEN             BoardGameGeek XML API token
 *   SUPABASE_URL          https://<project-ref>.supabase.co
 *   SUPABASE_SERVICE_KEY  service_role / secret key (server only: never on the website)
 *   WELCOME_SECRET        same value as private.settings.welcome_secret in the database
 * Then run setup() once from the editor (it schedules all the jobs).
 */

const SHEET_ID = '1bVzKKQcmN8jfEko9kLpyU68IGIFu5IYuD-vKCl3TtDc';
const SITE = 'https://thesakshipandey.github.io/boardgame/';
const WELCOME_TEMPLATE = 'https://raw.githubusercontent.com/thesakshipandey/board_games/main/supabase/email/welcome.html';
const CAT_TABS = { BOARDS: 'Boards', CARDS: 'Cards', DUELS: 'Duels' };
const COL = { GAME: 1, MINP: 2, MAXP: 3, MINT: 4, MAXT: 5, AGE: 6, WEIGHT: 7, GENRE: 8, TAGS: 9,
  STATUS: 10, PRICE: 11, LINK: 12, BGG: 13, INTEREST: 14, SINCE: 15, ALSO: 16 };
const OWNED_TAB = 'OWNED';
const OWNED_EDITION_COL = 12;
const BGF_URL = 'https://www.bgfindertool.com/';
const RANKS_REPO = 'https://raw.githubusercontent.com/beefsack/bgg-ranking-historicals/master/';
const BGG_PAUSE_MS = 5000;   // BGG: ~5 s between requests
const BGG_BATCH = 20;        // BGG: max ids per /thing request
const BGG_STALE_DAYS = 30;
const BGP_API = 'https://boardgameprices.co.uk/api/info';   // free API: cache >= 1 hour, link back
const SLEEVES_CSV = 'https://docs.google.com/spreadsheets/d/1MwKXjsd_1AIa19CmDF-QYiZlz2W5xYGmYWIC_MBoq28/export?format=csv';

/* ------------------------------------------------------------------ HTTP */

function doGet() {
  return json_({ ok: true, service: 'game-shelf-jobs' });
}

function doPost(e) {
  let body = {};
  try { body = JSON.parse((e && e.postData && e.postData.contents) || '{}'); } catch (err) {}
  try {
    let out;
    switch (body.action) {
      case 'welcome': out = welcome_(body); break;
      case 'bggSearch': admin_(body.token); out = bggSearch_(String(body.q || '')); break;
      case 'bggDetails': admin_(body.token); out = bggDetails_(String(body.id || '')); break;
      case 'refresh': admin_(body.token); out = { india: refreshBgfinder(true) }; fillBgg(); break;
      case 'abroad': admin_(body.token); out = { abroad: refreshAbroad(true) }; break;
      case 'mirror': admin_(body.token); out = { rows: mirrorSheet() }; break;
      case 'addFromBgg': out = addFromBgg_(member_(body.token), String(body.id || '')); break;
      case 'bggImport': out = bggImport_(member_(body.token), String(body.username || '')); break;
      default: throw new Error('Unknown action');
    }
    return json_({ ok: true, data: out });
  } catch (err) {
    return json_({ ok: false, error: String(err && err.message || err) });
  }
}

function json_(o) {
  return ContentService.createTextOutput(JSON.stringify(o)).setMimeType(ContentService.MimeType.JSON);
}

function props_() { return PropertiesService.getScriptProperties(); }
function prop_(k) { const v = props_().getProperty(k); if (!v) throw new Error('Missing script property ' + k); return String(v).trim(); }

/* ------------------------------------------------------------------ Supabase (service role, server only) */

function sb_(method, path, body, prefer) {
  const key = prop_('SUPABASE_SERVICE_KEY');
  const headers = { apikey: key, 'Content-Type': 'application/json' };
  if (/^eyJ/.test(key)) headers.Authorization = 'Bearer ' + key;
  if (prefer) headers.Prefer = prefer;
  const opt = { method: method, headers: headers, muteHttpExceptions: true };
  if (body !== undefined) opt.payload = JSON.stringify(body);
  const r = UrlFetchApp.fetch(prop_('SUPABASE_URL') + '/rest/v1/' + path, opt);
  const code = r.getResponseCode(), text = r.getContentText();
  if (code >= 300) throw new Error('Supabase ' + method + ' ' + path.split('?')[0] + ': HTTP ' + code + ' ' + text.slice(0, 300));
  return text ? JSON.parse(text) : null;
}

function sbAll_(path) {   // pages through > 1000 rows
  const out = [];
  for (let from = 0; ; from += 1000) {
    const key = prop_('SUPABASE_SERVICE_KEY');
    const headers = { apikey: key, Range: from + '-' + (from + 999) };
    if (/^eyJ/.test(key)) headers.Authorization = 'Bearer ' + key;
    const r = UrlFetchApp.fetch(prop_('SUPABASE_URL') + '/rest/v1/' + path, { headers: headers, muteHttpExceptions: true });
    if (r.getResponseCode() >= 300) throw new Error('Supabase GET ' + path + ': ' + r.getContentText().slice(0, 200));
    const rows = JSON.parse(r.getContentText());
    out.push.apply(out, rows);
    if (rows.length < 1000) return out;
  }
}

function sbInsert_(table, rows, prefer) {
  for (let i = 0; i < rows.length; i += 500) sb_('POST', table, rows.slice(i, i + 500), prefer || 'return=minimal');
}

/** The signed-in website user behind a Supabase access token, if they are the owner. */
function admin_(token) {
  if (!token) throw new Error('Sign in first');
  const key = prop_('SUPABASE_SERVICE_KEY');
  const r = UrlFetchApp.fetch(prop_('SUPABASE_URL') + '/auth/v1/user', {
    headers: { apikey: key, Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Session expired, please sign in again');
  const user = JSON.parse(r.getContentText());
  const p = sb_('GET', 'profiles?select=is_admin&id=eq.' + user.id);
  if (!p.length || !p[0].is_admin) throw new Error('Only the owner can do this');
  return user;
}

/** Any signed-in member (rate limited per action by the caller). */
function member_(token) {
  if (!token) throw new Error('Sign in first');
  const key = prop_('SUPABASE_SERVICE_KEY');
  const r = UrlFetchApp.fetch(prop_('SUPABASE_URL') + '/auth/v1/user', {
    headers: { apikey: key, Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
  if (r.getResponseCode() !== 200) throw new Error('Session expired, please sign in again');
  return JSON.parse(r.getContentText());
}

function limit_(key, max, seconds) {
  const c = CacheService.getScriptCache();
  const n = +(c.get(key) || 0);
  if (n >= max) throw new Error('Please wait a few minutes and try again');
  c.put(key, String(n + 1), seconds);
}

/* ------------------------------------------------------------------ welcome email */

function welcome_(b) {
  if (!b.secret || b.secret !== prop_('WELCOME_SECRET')) throw new Error('Not allowed');
  const email = String(b.email || '').trim();
  if (!/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email)) throw new Error('Bad email');
  const cache = CacheService.getScriptCache();
  let tpl = cache.get('welcome_tpl');
  if (!tpl) {
    tpl = UrlFetchApp.fetch(WELCOME_TEMPLATE, { muteHttpExceptions: true }).getContentText();
    if (tpl.length < 90000) cache.put('welcome_tpl', tpl, 21600);
  }
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const name = String(b.name || email.split('@')[0]);
  const joined = b.joined ? Utilities.formatDate(new Date(b.joined), 'Asia/Kolkata', 'd MMM yyyy') : '';
  const vals = { first: name.split(' ')[0], name: name, username: b.username || '', email: email,
    provider: b.provider === 'google' ? 'Google' : 'Email and password', joined: joined };
  const html = tpl.replace(/\{\{(\w+)\}\}/g, (m, k) => k in vals ? esc(vals[k]) : m);
  const text = 'Welcome to The Game Shelf, ' + vals.first + '!\n\nYour account is ready.\n' +
    'Display name: ' + vals.name + '\nUsername: @' + vals.username + '\nEmail: ' + email + '\nSigned up with: ' + vals.provider +
    '\nMember since: ' + joined + '\n\nOpen your shelf: ' + SITE + '#shelf\n\nMade with love by Sakshi';
  GmailApp.sendEmail(email, 'Welcome to The Game Shelf, ' + vals.first + ' 🎲', text, { htmlBody: html, name: 'The Game Shelf' });
  return { sent: true };
}

/* ------------------------------------------------------------------ BoardGameGeek */

function bggFetch_(path) {
  const token = String(props_().getProperty('BGG_TOKEN') || '').trim();
  if (!token) return null;
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = UrlFetchApp.fetch('https://boardgamegeek.com/xmlapi2/' + path, {
      headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    const code = r.getResponseCode();
    if (code === 200) return XmlService.parse(r.getContentText()).getRootElement();
    if (code === 202 || code === 429 || code >= 500) { Utilities.sleep(BGG_PAUSE_MS * (attempt + 1)); continue; }
    if (code === 401 || code === 403) throw new Error('BGG refused the token (HTTP ' + code + '). Check the BGG_TOKEN script property.');
    return null;
  }
  return null;
}

function bggThings_(ids) {
  const root = bggFetch_('thing?stats=1&id=' + ids.join(','));
  const out = {};
  if (root) root.getChildren('item').forEach(item => { const d = bggItem_(item); out[d.id] = d; });
  return out;
}

function bggItem_(item) {
  const id = item.getAttribute('id').getValue();
  const val = (n) => { const c = item.getChild(n); return c ? c.getAttribute('value').getValue() : ''; };
  const links = (type) => item.getChildren('link').filter(l => l.getAttribute('type').getValue() === type).map(l => l.getAttribute('value').getValue());
  const primary = item.getChildren('name').find(n => n.getAttribute('type').getValue() === 'primary');
  const st = item.getChild('statistics').getChild('ratings');
  const rank = st.getChild('ranks').getChildren('rank').find(r => r.getAttribute('name').getValue() === 'boardgame');
  let best = '';
  const poll = item.getChildren('poll').find(p => p.getAttribute('name').getValue() === 'suggested_numplayers');
  if (poll) {
    let top = -1;
    poll.getChildren('results').forEach(rs => {
      const b = rs.getChildren('result').find(x => x.getAttribute('value').getValue() === 'Best');
      const votes = b ? +b.getAttribute('numvotes').getValue() : 0;
      if (votes > top) { top = votes; best = rs.getAttribute('numplayers').getValue(); }
    });
  }
  const rk = rank ? rank.getAttribute('value').getValue() : '';
  return {
    id: id, name: primary ? primary.getAttribute('value').getValue() : id,
    year: +val('yearpublished') || null, minP: +val('minplayers') || null, maxP: +val('maxplayers') || null,
    minT: +val('minplaytime') || +val('playingtime') || null, maxT: +val('maxplaytime') || +val('playingtime') || null,
    age: +val('minage') || null, weight: +(+st.getChild('averageweight').getAttribute('value').getValue()).toFixed(2) || null,
    rating: +(+st.getChild('average').getAttribute('value').getValue()).toFixed(2) || null,
    rank: /^\d+$/.test(rk) ? +rk : null,
    image: item.getChildText('image') || null, thumb: item.getChildText('thumbnail') || null,
    mechanics: links('boardgamemechanic'), categories: links('boardgamecategory'),
    designers: links('boardgamedesigner'), bestPlayers: best || null,
    description: decode_(item.getChildText('description') || '') || null
  };
}

function bggRow_(d) {
  return { bgg_id: +d.id, name: d.name, year: d.year, image: d.image, thumb: d.thumb, rating: d.rating, rank: d.rank,
    weight: d.weight, best_players: d.bestPlayers, mechanics: d.mechanics, categories: d.categories, designers: d.designers,
    description: d.description, source: 'bgg', updated_at: new Date().toISOString() };
}

function decode_(s) {
  const named = { amp: '&', quot: '"', apos: "'", lt: '<', gt: '>', nbsp: ' ', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“',
    mdash: '—', ndash: '–', hellip: '…', eacute: 'é', egrave: 'è', uuml: 'ü', ouml: 'ö', auml: 'ä', times: '×', bull: '•' };
  return String(s)
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(+n))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCharCode(parseInt(n, 16)))
    .replace(/&([a-z]+);/gi, (m, n) => named[n.toLowerCase()] || m);
}

function bggSearch_(q) {
  q = q.trim();
  if (q.length < 2) return [];
  const direct = (String(q).match(/boardgame(?:expansion)?\/(\d+)/) || [])[1] || (/^\d+$/.test(q) ? q : '');
  if (direct) return [{ id: direct, name: 'BGG #' + direct, year: '' }];
  const out = [], seen = {};
  const root = bggFetch_('search?type=boardgame&query=' + encodeURIComponent(q));
  if (root) {
    root.getChildren('item').slice(0, 25).forEach(it => {
      const id = it.getAttribute('id').getValue();
      if (seen[id]) return; seen[id] = 1;
      const nm = it.getChild('name'), yr = it.getChild('yearpublished');
      out.push({ id: id, name: nm ? nm.getAttribute('value').getValue() : id, year: yr ? yr.getAttribute('value').getValue() : '' });
    });
  }
  const india = {};
  sb_('GET', 'offers?select=bgg_id,bgf_name&bgf_name=ilike.' + encodeURIComponent('*' + q.replace(/[*,()]/g, ' ') + '*') + '&limit=200')
    .forEach(o => { india[o.bgg_id] = o.bgf_name; });
  out.forEach(h => { if (india[h.id]) h.inIndia = true; });
  Object.keys(india).forEach(id => { if (!seen[id] && out.length < 30) { seen[id] = 1; out.push({ id: id, name: india[id], year: '', inIndia: true }); } });
  return out;
}

function bggDetails_(id) {
  if (!/^\d+$/.test(id)) throw new Error('Bad BGG id');
  const d = bggThings_([id])[id];
  if (!d) throw new Error('BoardGameGeek has no data for #' + id);
  const listings = sb_('GET', 'offers?select=listing,store,price,status,url&bgg_id=eq.' + id + '&order=price.asc');
  const cheapest = listings.filter(o => /in stock/i.test(o.status || '') && o.price)[0] || listings[0];
  d.suggest = suggest_(d, cheapest);
  d.offers = listings;
  return d;
}

const MECH_MAP = {
  'Cooperative Game': 'Cooperative', 'Deck, Bag, and Pool Building': 'Deck Building',
  'Hidden Roles': 'Hidden Roles', 'Open Drafting': 'Drafting', 'Closed Drafting': 'Drafting',
  'Card Drafting': 'Card Drafting', 'Tile Placement': 'Tile Placement', 'Worker Placement': 'Worker Placement',
  'Set Collection': 'Set Collection', 'Hand Management': 'Hand Management', 'Push Your Luck': 'Push Your Luck',
  'Area Majority / Influence': 'Area Control', 'Area Movement': 'Area Control', 'Trick-taking': 'Trick Taking',
  'Dice Rolling': 'Dice Rolling', 'Trading': 'Trading', 'Negotiation': 'Negotiation', 'Voting': 'Voting',
  'Team-Based Game': 'Team-Based', 'Variable Player Powers': 'Variable Player Powers', 'Auction/Bidding': 'Auction',
  'Network and Route Building': 'Network Building', 'Pattern Building': 'Pattern Building', 'Tableau Building': 'Tableau Building',
  'Engine Building': 'Engine Building', 'Deduction': 'Deduction', 'Bluffing': 'Bluffing', 'Real-Time': 'Real-Time',
  'Legacy Game': 'Campaign', 'Scenario / Mission / Campaign Game': 'Campaign',
  'Action Points': 'Action Points', 'Take That': 'Take That', 'Player Elimination': 'Player Elimination',
  'Communication Limits': 'Limited Communication', 'Hidden Movement': 'Hidden Movement', 'Race': 'Race',
  'Ladder Climbing': 'Ladder Climbing', 'Betting and Bluffing': 'Bluffing', 'Simultaneous Action Selection': 'Simultaneous Action Selection',
  'Dice Placement': 'Dice Placement', 'Tile Drafting': 'Tile Drafting', 'Role Selection': 'Role Selection'
};

function suggest_(d, cheapest) {
  const mech = d.mechanics || [], cats = d.categories || [];
  const has = (list, re) => list.some(x => re.test(x));
  let genre = 'Family Strategy';
  const rules = [
    [has(mech, /Cooperative/), 'Cooperative'], [has(mech, /Deck, Bag/), 'Deck Building'],
    [has(mech, /Hidden Roles/) || has(cats, /Deduction/) && has(cats, /Party|Bluff/), 'Social Deduction'],
    [has(mech, /Trick-taking/), 'Trick Taking'], [has(cats, /^Wargame$|Wars/), 'Wargame'],
    [has(cats, /Party Game/), 'Party'], [has(cats, /Abstract Strategy/), 'Abstract Strategy'],
    [has(cats, /Political/), 'Political Strategy'], [has(cats, /Economic/), 'Economic Strategy'],
    [has(cats, /Civilization/), 'Civilization'], [has(mech, /Tableau|Engine/), 'Engine Building'],
    [has(cats, /Bluffing/), 'Bluffing'], [has(cats, /Deduction/), 'Deduction'], [has(mech, /^Race$/) || has(cats, /Racing/), 'Racing'],
    [has(mech, /Push Your Luck/), 'Push Your Luck'], [has(cats, /Adventure|Exploration/), 'Adventure'],
    [has(mech, /Worker Placement/), 'Eurogame'], [has(mech, /Tile Placement/), 'Tile Placement'],
    [has(mech, /Set Collection/), 'Set Collection'], [has(cats, /Card Game/), 'Family Card Game']
  ];
  for (const r of rules) if (r[0]) { genre = r[1]; break; }
  const tags = [];
  mech.forEach(m => { const t = MECH_MAP[m]; if (t && tags.indexOf(t) < 0) tags.push(t); });
  if (+d.maxP === 2 && tags.indexOf('Two-Player') < 0) tags.push('Two-Player');
  const isCard = has(cats, /^Card Game$/);
  let category = 'Boards';
  if (+d.maxP === 2 && +d.minP <= 2) category = 'Duels';
  else if (isCard) category = 'Cards';
  return {
    category: category, alsoIn: category === 'Duels' && isCard ? 'Cards' : '', genre: genre, tags: tags.slice(0, 6).join(', '),
    price: cheapest ? cheapest.price : '', buyLink: cheapest ? cheapest.url : '', store: cheapest ? cheapest.store : ''
  };
}

/* ------------------------------------------------------------------ nightly jobs */

/**
 * Every Indian store listing from BGFinder -> offers (every 15 minutes).
 * The database records each change (new listing, price, stock, gone) and bumps site_meta, which
 * open pages listen to. Games BGFinder lists that are not in the catalogue yet are added (origin 'india').
 */
function refreshBgfinder(force) {
  const html = UrlFetchApp.fetch(BGF_URL, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 board-game-shelf' } }).getContentText();
  const a = html.indexOf('id="products-data">');
  if (a < 0) throw new Error('BGFinder page layout changed');
  const start = a + 'id="products-data">'.length;
  const raw = html.slice(start, html.indexOf('</script>', start));
  const hash = Utilities.base64Encode(Utilities.computeDigest(Utilities.DigestAlgorithm.MD5, raw));
  if (!force && hash === props_().getProperty('BGF_HASH')) {
    sb_('PATCH', 'site_meta?id=eq.1', { prices_checked: new Date().toISOString() });
    return { unchanged: true };
  }
  const data = JSON.parse(raw).filter(x => String(x.bggId || '').trim() && !x.Ignore);
  const rows = data.map(x => ({
    bgg_id: parseInt(x.bggId, 10), bgf_name: x.NamePrimary || null, store: x.store || null, listing: x.name || null,
    price: Math.round(parseFloat(x.priceValue)) || null, status: x.status || null, url: x.url || null }));
  const res = sb_('POST', 'rpc/ingest_offers', { p_rows: rows });
  let added = 0;
  try { added = addIndiaGames_(data); } catch (e) { Logger.log('addIndiaGames failed: ' + e.message); }
  if (added) sb_('PATCH', 'site_meta?id=eq.1', { catalog_changed: new Date().toISOString() });
  props_().setProperty('BGF_HASH', hash);
  res.newGames = added;
  return res;
}

/** Games sold in India that are not in the catalogue yet: added with BGFinder's own BGG data. */
function addIndiaGames_(data) {
  const have = {}, names = {};
  sbAll_('games?select=bgg_id,name').forEach(g => { if (g.bgg_id) have[g.bgg_id] = 1; names[String(g.name).toLowerCase()] = 1; });
  const byId = {};
  data.forEach(x => { const id = parseInt(x.bggId, 10); if (id && !have[id] && x.NamePrimary && !byId[id]) byId[id] = x; });
  const games = [], bggRows = [];
  Object.keys(byId).forEach(id => {
    const x = byId[id];
    const d = { minP: +x.playersMin || null, maxP: +x.playersMax || null, mechanics: x.mechanicsList || [], categories: x.categoriesList || [] };
    const s = suggest_(d, null);
    const name = uniqueName_(decode_(x.NamePrimary), +x.yearPublishedValue || null, names);
    if (!name) return;
    games.push({ name: name, category: s.category, also_in: s.alsoIn ? [s.alsoIn] : [], origin: 'india',
      min_players: d.minP, max_players: d.maxP, min_time: +x.playtimeMin || null, max_time: +x.playtimeMax || null,
      age: +x.minAgeValue || null, weight: x.bggWeight ? +(+x.bggWeight).toFixed(2) : null, genre: s.genre,
      tags: s.tags ? s.tags.split(', ') : [], bgg_id: +id });
    bggRows.push(bgfBgg_(x, +id));
  });
  if (bggRows.length) sbInsert_('bgg?on_conflict=bgg_id', bggRows, 'resolution=ignore-duplicates,return=minimal');
  if (games.length) sbInsert_('games', games);
  return games.length;
}

function bgfBgg_(x, id) {
  let best = null;
  try {
    let top = 0;
    (JSON.parse(x.Polls || '{}').SuggestedPlayers || []).forEach(p => { if (+p.Best > top) { top = +p.Best; best = String(p.NumPlayers); } });
  } catch (e) {}
  return { bgg_id: id, name: decode_(x.NamePrimary), year: +x.yearPublishedValue || null, image: x.Image || null, thumb: x.Thumbnail || null,
    rating: x.bggRating ? +(+x.bggRating).toFixed(2) : null, rank: +x.bggRank || null, weight: x.bggWeight ? +(+x.bggWeight).toFixed(2) : null,
    best_players: best, mechanics: x.mechanicsList || [], categories: x.categoriesList || [], designers: x.designersList || [],
    description: x.Description ? decode_(x.Description) : null, source: 'bgfinder', updated_at: new Date().toISOString() };
}

/** A catalogue name that is not taken yet: "Name", else "Name (2021)", else null. Marks it as taken. */
function uniqueName_(name, year, taken) {
  name = String(name || '').trim();
  if (!name) return null;
  let n = name;
  if (taken[n.toLowerCase()]) n = year ? name + ' (' + year + ')' : '';
  if (!n || taken[n.toLowerCase()]) return null;
  taken[n.toLowerCase()] = 1;
  return n;
}

/* ------------------------------------------------------------------ prices abroad */

/**
 * Cheapest English edition per country from BoardGamePrices.co.uk (their API: by BGG id, any currency,
 * cache for at least an hour, link back). Europe/UK with delivery to the UK, America with delivery to the US.
 * Works through the catalogue in slices so one run stays well under the time limit; the next run continues.
 */
function refreshAbroad(all) {
  const games = sbAll_('games?select=bgg_id&bgg_id=not.is.null&order=bgg_id');
  const ids = [...new Set(games.map(g => g.bgg_id))];
  const p = props_();
  let at = all ? 0 : +(p.getProperty('ABROAD_AT') || 0);
  if (at >= ids.length) at = 0;
  const started = Date.now();
  let done = 0;
  while (at < ids.length && Date.now() - started < 270000) {
    const chunk = ids.slice(at, at + 20);
    const rows = {};
    [['GB', c => c !== 'US' && c !== 'CA'], ['US', c => c === 'US' || c === 'CA']].forEach(([dest, keep]) => {
      const url = BGP_API + '?eid=' + chunk.join(',') + '&currency=INR&destination=' + dest + '&sort=CHEAP2&sitename=' + encodeURIComponent(SITE);
      const r = UrlFetchApp.fetch(url, { muteHttpExceptions: true, headers: { 'User-Agent': 'TheGameShelf/1.0 (+' + SITE + ')' } });
      if (r.getResponseCode() !== 200) return;
      (JSON.parse(r.getContentText()).items || []).forEach(it => {
        const lang = (it.versions && it.versions.lang) || [];
        if (lang.length && lang.indexOf('GB') < 0 && lang.indexOf('US') < 0) return;   // English editions only
        const id = +it.external_id;
        if (!id) return;
        (it.prices || []).forEach(o => {
          const c = String(o.country || '').toUpperCase();
          if (!c || !keep(c) || !(+o.product > 0)) return;
          const k = id + '|' + c, inStock = o.stock === 'Y' || o.stock === 'P';
          const cur = rows[k];
          const better = !cur || (inStock && !cur._in) || (inStock === cur._in && +o.product < cur.price);
          if (!cur) rows[k] = { bgg_id: id, country: c, offers: 0 };
          rows[k].offers++;
          if (better) Object.assign(rows[k], { price: Math.round(+o.product), shipping: Math.round(+o.shipping || 0), stock: o.stock || '?', link: it.url, _in: inStock });
        });
      });
      Utilities.sleep(1500);
    });
    const out = Object.keys(rows).map(k => { const r = rows[k]; delete r._in; r.updated_at = new Date().toISOString(); return r; });
    sb_('DELETE', 'abroad?bgg_id=in.(' + chunk.join(',') + ')');
    if (out.length) sbInsert_('abroad', out);
    at += chunk.length; done += chunk.length;
  }
  p.setProperty('ABROAD_AT', String(at));
  sb_('PATCH', 'site_meta?id=eq.1', { abroad_updated: new Date().toISOString() });
  return { checked: done, at: at, of: ids.length };
}

/* ------------------------------------------------------------------ card sleeves */

/** Sleeve Kings' public sleeve list (11,000+ games) matched on the catalogue and BGG names. Weekly. */
function refreshSleeves() {
  const csv = Utilities.parseCsv(UrlFetchApp.fetch(SLEEVES_CSV, { muteHttpExceptions: true }).getContentText());
  const sheet = {};
  csv.slice(2).forEach(r => {
    if (!r[0] || !(+r[1] > 0) || !(+r[2] > 0)) return;
    sleeveKeys_(r[0]).forEach(k => { (sheet[k] = sheet[k] || []).push(r); });
  });
  const bggNames = {};
  sbAll_('bgg?select=bgg_id,name').forEach(b => bggNames[b.bgg_id] = b.name);
  const out = [];
  sbAll_('games?select=id,name,bgg_id').forEach(g => {
    let hit = null;
    [g.name, bggNames[g.bgg_id]].some(n => n && sleeveKeys_(n).some(k => (hit = sheet[k]) ? true : false));
    if (!hit) return;
    const seen = {};
    hit.forEach(r => {
      const k = r[1] + 'x' + r[2] + 'x' + r[3];
      if (seen[k]) return; seen[k] = 1;
      out.push({ game_id: g.id, cards: +r[1], width: +r[2], height: +r[3], label: /don.t have/i.test(r[4]) ? null : String(r[4] || '').replace(/\s*\(Like .*?\)/, '').replace(/\s*-?\s*\b\d{4}\b.*$/, '').replace(/"/g, '').trim() || null, source: 'sleevekings' });
    });
  });
  if (out.length < 50) throw new Error('Sleeve list matched only ' + out.length + ' rows; keeping the old ones');
  sb_('DELETE', 'sleeves?source=eq.sleevekings');
  sbInsert_('sleeves', out);
  sb_('PATCH', 'site_meta?id=eq.1', { sleeves_updated: new Date().toISOString() });
  return out.length;
}

function sleeveKeys_(name) {
  const out = [];
  const add = (k) => { k = k.trim(); if (k && out.indexOf(k) < 0) out.push(k); };
  const n = normT_(name), m = normT_(String(name).replace(/\(.*?\)/g, ''));
  [n, m].forEach(k => {
    add(k); add(k.replace(/^the /, ''));
    add(k.replace(/ (second|2nd|third|3rd|revised|new|anniversary|big box|deluxe) edition$/, ''));
    add(k.replace(/ (19|20)\d\d$/, ''));
  });
  return out;
}

/* ------------------------------------------------------------------ members: any BGG game, collection import */

/** Adds a BoardGameGeek game to the catalogue (any member), with full BGG details. */
function addFromBgg_(user, id) {
  if (!/^\d+$/.test(id)) throw new Error('Bad BGG id');
  const existing = sb_('GET', 'games?select=id,name&bgg_id=eq.' + id + '&order=id&limit=1');
  if (existing.length) return existing[0];
  limit_('add_' + user.id, 40, 3600);
  const d = bggThings_([id])[id];
  if (!d) throw new Error('BoardGameGeek has no game #' + id);
  const taken = {};
  sbAll_('games?select=name').forEach(g => taken[String(g.name).toLowerCase()] = 1);
  const name = uniqueName_(d.name, d.year, taken);
  if (!name) throw new Error(d.name + ' is already in the catalogue');
  sb_('POST', 'bgg?on_conflict=bgg_id', [bggRow_(d)], 'resolution=merge-duplicates,return=minimal');
  const s = suggest_(d, null);
  const g = sb_('POST', 'games', { name: name, category: s.category, also_in: s.alsoIn ? [s.alsoIn] : [], origin: 'bgg',
    min_players: d.minP, max_players: d.maxP, min_time: d.minT, max_time: d.maxT, age: d.age, weight: d.weight,
    genre: s.genre, tags: s.tags ? s.tags.split(', ') : [], bgg_id: +id }, 'return=representation')[0];
  sb_('PATCH', 'site_meta?id=eq.1', { catalog_changed: new Date().toISOString() });
  return { id: g.id, name: g.name };
}

/**
 * Imports a member's BoardGameGeek collection: owned -> Owned, pre-ordered -> On the way, wishlist -> Wishlist
 * (BGG priority 1-2 Really want, 3 Normal, 4 Maybe), plus their BGG rating and play count.
 * Never overwrites what they already set here; plays take the higher number.
 */
function bggImport_(user, username) {
  username = username.trim();
  if (!/^[\w .-]{2,40}$/.test(username)) throw new Error('Type your BoardGameGeek username');
  limit_('imp_' + user.id, 3, 600);
  let root = null;
  const token = prop_('BGG_TOKEN');
  for (let i = 0; i < 10 && !root; i++) {
    const r = UrlFetchApp.fetch('https://boardgamegeek.com/xmlapi2/collection?username=' + encodeURIComponent(username) +
      '&subtype=boardgame&excludesubtype=boardgameexpansion&stats=1', { headers: { Authorization: 'Bearer ' + token }, muteHttpExceptions: true });
    const code = r.getResponseCode();
    if (code === 200) root = XmlService.parse(r.getContentText()).getRootElement();
    else if (code === 202 || code === 429 || code >= 500) Utilities.sleep(BGG_PAUSE_MS);
    else throw new Error('BoardGameGeek said HTTP ' + code);
  }
  if (!root) throw new Error('BoardGameGeek is still preparing your collection. Try again in a minute.');
  if (root.getName() === 'errors') throw new Error('BoardGameGeek: ' + root.getChildren('error').map(e => e.getChildText('message')).join(' '));
  const items = root.getChildren('item').map(it => {
    const st = it.getChild('status'), stats = it.getChild('stats');
    const att = (el, n) => el && el.getAttribute(n) ? el.getAttribute(n).getValue() : '';
    const rt = stats && stats.getChild('rating') ? att(stats.getChild('rating'), 'value') : '';
    return { id: +att(it, 'objectid'), name: decode_(it.getChildText('name') || ''), year: +it.getChildText('yearpublished') || null,
      image: it.getChildText('image') || null, thumb: it.getChildText('thumbnail') || null,
      minP: +att(stats, 'minplayers') || null, maxP: +att(stats, 'maxplayers') || null,
      minT: +att(stats, 'minplaytime') || null, maxT: +att(stats, 'maxplaytime') || null,
      own: att(st, 'own') === '1', pre: att(st, 'preordered') === '1', wish: att(st, 'wishlist') === '1',
      want: att(st, 'want') === '1' || att(st, 'wanttobuy') === '1', prio: +att(st, 'wishlistpriority') || 0,
      rating: /^\d/.test(rt) ? Math.round(+rt * 10) / 10 : null, plays: +it.getChildText('numplays') || 0 };
  }).filter(x => x.id && (x.own || x.pre || x.wish || x.want || x.rating != null || x.plays));
  if (!items.length) return { imported: 0, added: 0, note: 'Nothing to import: the collection is empty or private.' };

  // games not in the catalogue yet
  const byBgg = {}, taken = {};
  sbAll_('games?select=id,name,bgg_id').forEach(g => { if (g.bgg_id && !byBgg[g.bgg_id]) byBgg[g.bgg_id] = g.id; taken[String(g.name).toLowerCase()] = 1; });
  const fresh = items.filter(x => !byBgg[x.id]);
  if (fresh.length) {
    sbInsert_('bgg?on_conflict=bgg_id', fresh.map(x => ({ bgg_id: x.id, name: x.name, year: x.year, image: x.image, thumb: x.thumb,
      source: 'collection', updated_at: new Date(0).toISOString() })), 'resolution=ignore-duplicates,return=minimal');
    const rows = [];
    fresh.forEach(x => {
      const name = uniqueName_(x.name, x.year, taken);
      if (name) rows.push({ name: name, category: x.maxP === 2 && x.minP <= 2 ? 'Duels' : 'Boards', origin: 'bgg', bgg_id: x.id,
        min_players: x.minP, max_players: x.maxP, min_time: x.minT, max_time: x.maxT });
    });
    for (let i = 0; i < rows.length; i += 200) {
      sb_('POST', 'games', rows.slice(i, i + 200), 'return=representation').forEach(g => byBgg[g.bgg_id] = g.id);
    }
    sb_('PATCH', 'site_meta?id=eq.1', { catalog_changed: new Date().toISOString() });
  }

  const mine = {};
  sbAll_('user_games?select=game_id,status,interest,rating,plays&user_id=eq.' + user.id).forEach(u => mine[u.game_id] = u);
  const prioOf = (p) => p && p <= 2 ? 'Really want' : p === 3 ? 'Normal' : p === 4 ? 'Maybe' : null;
  const out = [];
  items.forEach(x => {
    const gid = byBgg[x.id];
    if (!gid || (x.wish && x.prio === 5 && !x.own)) return;
    const cur = mine[gid] || {};
    const status = cur.status || (x.own ? 'Owned' : x.pre ? 'On the way' : (x.wish || x.want) ? 'Wishlist' : null);
    const interest = cur.interest || (status === 'Wishlist' ? (x.wish ? prioOf(x.prio) : 'Normal') : null);
    out.push({ user_id: user.id, game_id: gid, status: status, interest: cur.status && cur.status !== 'Wishlist' ? cur.interest || null : interest,
      rating: cur.rating != null ? cur.rating : x.rating, plays: Math.max(cur.plays || 0, x.plays || 0) });
  });
  for (let i = 0; i < out.length; i += 500) sb_('POST', 'user_games?on_conflict=user_id,game_id', out.slice(i, i + 500), 'resolution=merge-duplicates,return=minimal');
  return { imported: out.length, added: fresh.length,
    owned: items.filter(x => x.own).length, wishlist: items.filter(x => x.wish || x.want).length };
}

/** BGG data for games that have none, only partial data, or data older than 30 days (20 per request, 5 s apart). */
function fillBgg() {
  if (!props_().getProperty('BGG_TOKEN')) return 0;
  const ids = {};
  sbAll_('games?select=bgg_id&bgg_id=not.is.null').forEach(g => ids[g.bgg_id] = 1);
  const fresh = {};
  const cutoff = Date.now() - BGG_STALE_DAYS * 86400000;
  sbAll_('bgg?select=bgg_id,source,updated_at').forEach(b => { if ((b.source === 'bgg' || b.source === 'bgfinder') && Date.parse(b.updated_at) > cutoff) fresh[b.bgg_id] = 1; });
  const need = Object.keys(ids).filter(id => !fresh[id]).slice(0, 400);
  const started = Date.now();
  let done = 0;
  for (let i = 0; i < need.length && Date.now() - started < 240000; i += BGG_BATCH) {
    const got = bggThings_(need.slice(i, i + BGG_BATCH));
    const rows = Object.keys(got).map(id => bggRow_(got[id]));
    if (rows.length) sb_('POST', 'bgg?on_conflict=bgg_id', rows, 'resolution=merge-duplicates,return=minimal');
    done += rows.length;
    Utilities.sleep(BGG_PAUSE_MS);
  }
  Logger.log('BGG: refreshed ' + done + ' of ' + need.length);
  return done;
}

/** Daily rank + rating from the public BGG ranks file (no API call). */
function refreshRanks() {
  let csv = '';
  for (let back = 0; back < 4 && !csv; back++) {
    const d = new Date(Date.now() - back * 86400000);
    const r = UrlFetchApp.fetch(RANKS_REPO + Utilities.formatDate(d, 'UTC', 'yyyy-MM-dd') + '.csv', { muteHttpExceptions: true });
    if (r.getResponseCode() === 200) csv = r.getContentText();
  }
  if (!csv) return 0;
  const all = Utilities.parseCsv(csv).slice(1);
  const count = sb_('GET', 'bgg_ranked?select=bgg_id&limit=1');
  if (!count.length || new Date().getDay() === 0) {
    const seen = {};   // the ranks file can list a game twice
    const ranked = all.filter(r => +r[0] && !seen[r[0]] && (seen[r[0]] = 1)).map(r => ({ bgg_id: +r[0], name: r[1], year: +r[2] || null, rank: +r[3] || null,
      rating: +(+r[4]).toFixed(2) || null, voters: +r[6] || null, thumb: r[8] || null }));
    for (let i = 0; i < ranked.length; i += 1000) sb_('POST', 'bgg_ranked?on_conflict=bgg_id', ranked.slice(i, i + 1000), 'resolution=merge-duplicates,return=minimal');
  }
  const have = {};
  sbAll_('bgg?select=bgg_id').forEach(b => have[b.bgg_id] = 1);
  const rows = all.filter(r => have[r[0]] && (have[r[0]] = 0) === 0)
    .map(r => ({ bgg_id: +r[0], rank: +r[3] || null, rating: +(+r[4]).toFixed(2) || null }));
  for (let i = 0; i < rows.length; i += 500) sb_('POST', 'bgg?on_conflict=bgg_id', rows.slice(i, i + 500), 'resolution=merge-duplicates,return=minimal');
  return rows.length;
}

/** Fills blank players / time / age / weight / genre / tags on games from BGG. */
function fillGameFields() {
  if (!props_().getProperty('BGG_TOKEN')) return 0;
  const games = sbAll_('games?select=id,bgg_id,min_players,max_players,min_time,max_time,age,weight,genre,tags&bgg_id=not.is.null' +
    '&or=(min_players.is.null,max_players.is.null,min_time.is.null,max_time.is.null,age.is.null,weight.is.null,genre.is.null)');
  let done = 0;
  for (let i = 0; i < games.length; i += BGG_BATCH) {
    const chunk = games.slice(i, i + BGG_BATCH);
    const got = bggThings_(chunk.map(g => g.bgg_id));
    chunk.forEach(g => {
      const d = got[g.bgg_id];
      if (!d) return;
      const s = suggest_(d, null), patch = {};
      [['min_players', d.minP], ['max_players', d.maxP], ['min_time', d.minT], ['max_time', d.maxT], ['age', d.age], ['weight', d.weight], ['genre', s.genre]]
        .forEach(([k, v]) => { if (g[k] == null && v != null && v !== '') patch[k] = v; });
      if (!(g.tags || []).length && s.tags) patch.tags = s.tags.split(', ');
      if (Object.keys(patch).length) { sb_('PATCH', 'games?id=eq.' + g.id, patch); done++; }
    });
    Utilities.sleep(BGG_PAUSE_MS);
  }
  return done;
}

/** Counterfeit / budget sellers on Shopify: top 3 matching listings per game per store -> fakes (source scrape). */
function refreshCounterfeit() {
  const stores = sb_('GET', 'stores?select=name,url&kind=eq.counterfeit&url=not.is.null');
  const games = sbAll_('games?select=id,name').map(g => ({ id: g.id, key: ' ' + normT_(g.name) + ' ' }));
  const VARIANT = /\b(expansion|extension|mini|junior|kids|pocket|travel|first journey|damage|damaged|sleeves?|insert|organi[sz]er|playmat|promo|booster|refill|replacement|puzzle|jigsaw|keychain|t shirt|poster)\b/;
  const GENERIC = { '': 1, board: 1, card: 1, game: 1, games: 1, strategy: 1, party: 1, family: 1, the: 1, by: 1, from: 1, english: 1, hindi: 1, edition: 1, original: 1, classic: 1, base: 1, core: 1, new: 1, deluxe: 1, cooperative: 1, a: 1, award: 1, trade: 1, '2': 1 };
  const out = [], now = new Date().toISOString();
  stores.forEach(s => {
    let host;
    try { host = s.url.match(/^https?:\/\/([^/]+)/)[1]; } catch (e) { return; }
    const products = [];
    for (let page = 1; page <= 40; page++) {
      const r = UrlFetchApp.fetch('https://' + host + '/products.json?limit=250&page=' + page, { muteHttpExceptions: true, headers: { 'User-Agent': 'Mozilla/5.0 board-game-shelf' } });
      if (r.getResponseCode() !== 200) break;
      let list;
      try { list = JSON.parse(r.getContentText()).products || []; } catch (e) { break; }
      if (!list.length) break;
      list.forEach(p => products.push({ title: p.title, key: ' ' + normT_(p.title) + ' ', handle: p.handle,
        price: Math.round(+(p.variants && p.variants[0] && p.variants[0].price || 0)), inStock: (p.variants || []).some(v => v.available) }));
    }
    games.forEach(g => {
      products.filter(p => {
        const i = p.key.indexOf(g.key);
        if (i < 0) return false;
        if (VARIANT.test(p.key.replace(g.key, ' ')) && !VARIANT.test(g.key)) return false;
        const next = p.key.slice(i + g.key.length).trim().split(' ')[0] || '';
        const short = g.key.trim().split(' ').length === 1 && g.key.trim().length <= 6;
        return !short || GENERIC[next];
      }).sort((a, b) => (b.inStock - a.inStock) || (a.price - b.price)).slice(0, 3)
        .forEach(p => out.push({ game_id: g.id, store: s.name, listing: p.title, price: p.price || null, in_stock: p.inStock,
          url: 'https://' + host + '/products/' + p.handle, source: 'scrape', updated_at: now }));
    });
  });
  sb_('DELETE', 'fakes?source=eq.scrape');
  sbInsert_('fakes', out);
  return out.length;
}

function normT_(s) {
  return String(s || '').normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase().replace(/&/g, ' and ').replace(/[^a-z0-9]+/g, ' ').trim();
}
function norm_(s) { return String(s || '').toLowerCase().replace(/[^a-z0-9]+/g, ' ').trim(); }

/* ------------------------------------------------------------------ database -> Google Sheet mirror */

/**
 * The database is the source of truth. Each night (and on demand) the owner's data is copied into
 * BOARDS / CARDS / DUELS (status, interest, game details) and OWNED (price paid, rating, plays,
 * edition, authenticity), so the sheet's own SUMMARY and BUY LIST formulas keep working.
 * Games added on the website are appended to the right tab.
 */
function mirrorSheet() {
  const owner = sb_('GET', 'profiles?select=id&is_admin=eq.true&order=created_at.asc&limit=1')[0];
  const mine = {};
  if (owner) sbAll_('user_games?select=*&user_id=eq.' + owner.id).forEach(u => mine[u.game_id] = u);
  // The sheet keeps the owner's own list (plus anything they track); BGFinder / BGG additions stay in the database.
  const games = sbAll_('games?select=id,name,category,also_in,min_players,max_players,min_time,max_time,age,weight,genre,tags,buy_link,bgg_id,origin&order=id')
    .filter(g => g.origin === 'list' || mine[g.id]);
  const best = {};   // cheapest in-stock India price per BGG id (the sheet's price column)
  sbAll_('offers?select=bgg_id,price,status&price=not.is.null').forEach(o => {
    if (!/in stock/i.test(o.status || '')) return;
    if (!best[o.bgg_id] || o.price < best[o.bgg_id]) best[o.bgg_id] = o.price;
  });
  const ss = SpreadsheetApp.openById(SHEET_ID);
  let written = 0;
  Object.keys(CAT_TABS).forEach(tab => {
    const sh = ss.getSheetByName(tab);
    if (!sh) return;
    const last = Math.max(sh.getLastRow(), 1);
    const width = COL.ALSO;
    const data = last > 1 ? sh.getRange(2, 1, last - 1, width).getValues() : [];
    const at = {};
    data.forEach((r, i) => { if (String(r[0]).trim()) at[norm_(r[0])] = i; });
    games.filter(g => g.category === CAT_TABS[tab]).forEach(g => {
      const u = mine[g.id] || {};
      let i = at[norm_(g.name)];
      if (i == null) { i = data.length; data.push(new Array(width).fill('')); at[norm_(g.name)] = i; }
      const r = data[i];
      const set = (col, v) => { r[col - 1] = v == null ? '' : v; };
      set(COL.GAME, g.name); set(COL.MINP, g.min_players); set(COL.MAXP, g.max_players); set(COL.MINT, g.min_time);
      set(COL.MAXT, g.max_time); set(COL.AGE, g.age); set(COL.WEIGHT, g.weight); set(COL.GENRE, g.genre);
      set(COL.TAGS, (g.tags || []).join(', ')); set(COL.STATUS, u.status || 'Wishlist'); set(COL.PRICE, g.bgg_id && best[g.bgg_id] || '');
      set(COL.LINK, g.buy_link); set(COL.BGG, g.bgg_id ? 'https://boardgamegeek.com/boardgame/' + g.bgg_id : '');
      set(COL.INTEREST, u.interest); set(COL.SINCE, u.interest_since ? new Date(u.interest_since) : '');
      set(COL.ALSO, (g.also_in || []).join(', '));
      written++;
    });
    if (data.length) {
      if (data.length + 1 > sh.getMaxRows()) sh.insertRowsAfter(sh.getMaxRows(), data.length + 1 - sh.getMaxRows());
      if (sh.getMaxColumns() < width) sh.insertColumnsAfter(sh.getMaxColumns(), width - sh.getMaxColumns());
      sh.getRange(2, 1, data.length, width).setValues(data);
    }
  });
  const os = ss.getSheetByName(OWNED_TAB);
  if (os && owner) {
    if (os.getMaxColumns() < OWNED_EDITION_COL) os.insertColumnsAfter(os.getMaxColumns(), OWNED_EDITION_COL - os.getMaxColumns());
    const n = Math.max(os.getLastRow(), 1);
    const names = n > 1 ? os.getRange(2, 1, n - 1, 1).getDisplayValues().map(r => norm_(r[0])) : [];
    const byId = {};
    games.forEach(g => byId[g.id] = g);
    Object.keys(mine).forEach(id => {
      const u = mine[id], g = byId[id];
      if (!g) return;
      const ownedish = ['Owned', 'On the way', 'DIY'].indexOf(u.status) >= 0;
      const personal = u.authenticity || u.price_paid != null || u.rating != null || u.plays || u.edition;
      if (!ownedish && !personal) return;
      let row = names.indexOf(norm_(g.name));
      if (row < 0) { names.push(norm_(g.name)); row = names.length - 1; os.getRange(row + 2, 1).setValue(g.name); }
      os.getRange(row + 2, 3, 1, 4).setValues([[u.authenticity || '', u.price_paid == null ? '' : u.price_paid, u.rating == null ? '' : u.rating, u.plays || '']]);
      os.getRange(row + 2, OWNED_EDITION_COL).setValue(u.edition || '');
    });
  }
  return written;
}

/* ------------------------------------------------------------------ schedule */

/** Every 15 minutes: India prices. */
function live() {
  try { Logger.log(JSON.stringify(refreshBgfinder())); } catch (e) { Logger.log('refreshBgfinder failed: ' + e.message); }
}

/** Every 6 hours: prices abroad (continues where the last run stopped). */
function abroad() {
  try { Logger.log(JSON.stringify(refreshAbroad())); } catch (e) { Logger.log('refreshAbroad failed: ' + e.message); }
}

function nightly() {
  const weekly = new Date().getDay() === 0 ? [refreshSleeves] : [];
  const steps = [fillBgg, refreshRanks, fillGameFields].concat(weekly, [refreshCounterfeit, mirrorSheet]);
  steps.forEach(fn => { try { Logger.log(fn.name + ': ' + fn()); } catch (e) { Logger.log(fn.name + ' failed: ' + e.message); } });
}

/** Run once from the editor after pasting this file: checks the settings and schedules the nightly job. */
function setup() {
  ['SUPABASE_URL', 'SUPABASE_SERVICE_KEY', 'WELCOME_SECRET', 'BGG_TOKEN'].forEach(prop_);
  sb_('GET', 'games?select=id&limit=1');   // proves the database connection works
  ScriptApp.getProjectTriggers().forEach(t => ScriptApp.deleteTrigger(t));
  ScriptApp.newTrigger('nightly').timeBased().everyDays(1).atHour(4).create();
  ScriptApp.newTrigger('live').timeBased().everyMinutes(15).create();
  ScriptApp.newTrigger('abroad').timeBased().everyHours(6).create();
  GmailApp.getAliases();                    // asks for Gmail permission now, not during the first sign-up
  // First fill, so the new sections are not empty until tonight.
  [() => refreshBgfinder(true), refreshSleeves].forEach(fn => { try { Logger.log(JSON.stringify(fn())); } catch (e) { Logger.log(e.message); } });
  Logger.log('Ready. India prices every 15 minutes, prices abroad every 6 hours, everything else nightly at 4 am.');
  Logger.log('Next: run firstFill() once (it loads the full BGG ranked list and the first prices abroad).');
}

/** Run once after setup(): the full ranked BGG list and a first pass of prices abroad. */
function firstFill() {
  Logger.log('ranks: ' + refreshRanks());
  Logger.log('abroad: ' + JSON.stringify(refreshAbroad()));
}
