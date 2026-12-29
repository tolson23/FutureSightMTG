// FutureSightMTG daily update. Builds site/data/ every morning.
// Runs on GitHub Actions (see .github/workflows/daily.yml). Needs Node 22 or newer and no packages.
//
// What it does:
//   1. Reads Scryfall's free "Default Cards" file for card names, sets, rarities and pictures.
//   2. Reads MTGJSON's free price files: 90 days of daily TCGplayer and Card Kingdom prices for every card,
//      plus the file that links MTGJSON's card ids to Scryfall's.
//   3. Merges those prices into FutureSightMTG's own price history, kept for a year (history.json.gz,
//      stored on the "history" branch), so the 6-month and 1-year charts fill in over time.
//   4. Works out today's, this week's and this month's biggest risers and fallers on TCGplayer prices,
//      noting when Card Kingdom moved the same way. Rares and mythics only, plus special printings of lower
//      rarities; no basic lands except Secret Lair ones.
//   5. Picks "Good Specs": rares and mythics at the bottom of their range after a big drop.
//   6. Writes the headline, pulls news from RSS feeds, and writes one price-history file per group of
//      cards (site/data/h/xx.json) for the chart in each card's popup.
//   7. Optional: with ANTHROPIC_API_KEY set, asks Claude (with web search) for this week's best sellers,
//      fresh news, a better headline and a reason for each spec. Costs a few cents per run.
//
// Test locally with saved files:
//   BULK_FILE=default-cards.json PRICES_FILE=AllPrices.json.gz IDS_FILE=AllIdentifiers.json.gz node scripts/update.mjs

import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { Readable, PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CFG = JSON.parse(fs.readFileSync(path.join(ROOT, 'config.json'), 'utf8'));
const DATA = path.join(ROOT, 'site', 'data');
const HIST = path.join(ROOT, 'history.json.gz');
const UA = { 'User-Agent': 'FutureSightMTG/1.0 (daily price update)', Accept: 'application/json' };
const TODAY = process.env.TODAY || new Date().toISOString().slice(0, 10);
const MTGJSON = CFG.mtgjson?.base || 'https://mtgjson.com/api/v5/';
const MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

const dayNum = d => Math.round(Date.parse(d + 'T00:00:00Z') / 864e5);
const short = d => { const [, m, x] = d.split('-').map(Number); return `${MON[m - 1]} ${x}`; };
const range = (a, b) => { const [, ma, da] = a.split('-').map(Number), [, mb, db] = b.split('-').map(Number); return ma === mb ? `${MON[ma - 1]} ${da}–${db}` : `${short(a)}–${short(b)}`; };
const long = d => { const [y, m, x] = d.split('-').map(Number); return `${MONTH[m - 1]} ${x}, ${y}`; };
const usd = c => '$' + (c / 100).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const cap = r => r ? r[0].toUpperCase() + r.slice(1) : '';
const log = (...a) => console.log('[update]', ...a);

/* ---------- streams: local file or download, gzip or not ---------- */
async function textStream(localFile, url) {
  let raw;
  if (localFile) raw = fs.createReadStream(localFile);
  else {
    log('downloading', url);
    const res = await fetch(url, { headers: { ...UA, Accept: '*/*' } });
    if (!res.ok) throw new Error(`Download failed (${res.status}): ${url}`);
    raw = Readable.fromWeb(res.body);
  }
  // Look at the first bytes: gzip files start with 1f 8b. Servers sometimes un-gzip on the way.
  const out = new PassThrough();
  let first = true, gz = null;
  raw.on('data', b => {
    if (first) { first = false; if (b[0] === 0x1f && b[1] === 0x8b) { gz = zlib.createGunzip(); gz.on('error', e => out.destroy(e)); gz.pipe(out); } }
    if (gz) gz.write(b); else out.write(b);
  });
  raw.on('end', () => gz ? gz.end() : out.end());
  raw.on('error', e => out.destroy(e));
  out.setEncoding('utf8');
  return out;
}
// Each card object from Scryfall's file. Works for one big JSON array ([{…},{…}]) and for
// one card per line (JSON Lines), whatever the spacing.
async function* arrayItems(stream) {
  let depth = 0, inStr = false, esc = false, parts = [], lvl = 0;
  for await (const chunk of stream) {
    let st = lvl && depth >= lvl ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (!lvl) { if (c === 32 || c === 9 || c === 10 || c === 13 || c === 0xfeff) continue; lvl = c === 91 ? 2 : 1; }
      if (inStr) { if (esc) esc = false; else if (c === 92) esc = true; else if (c === 34) inStr = false; continue; }
      if (c === 34) { inStr = true; continue; }
      if (c === 123 || c === 91) { depth++; if (depth === lvl && c === 123) { st = i; parts = []; } }
      else if (c === 125 || c === 93) {
        if (depth === lvl && c === 125) {
          parts.push(chunk.slice(st, i + 1));
          let o = null; try { o = JSON.parse(parts.join('')); } catch {}
          if (o?.object === 'list' && Array.isArray(o.data)) yield* o.data; else if (o) yield o;
          parts = []; st = -1;
        }
        depth--;
      }
    }
    if (lvl && depth >= lvl && st >= 0) parts.push(chunk.slice(st));
  }
}
// Each [key, json text] member of the top-level "data" object (MTGJSON's {"meta":…, "data":{uuid:{…}}}).
async function* dataMembers(stream) {
  let depth = 0, inStr = false, esc = false, sParts = null, last = '', key1 = '', inData = false, parts = [], cur = '';
  for await (const chunk of stream) {
    let cs = inData && depth >= 3 ? 0 : -1, ss = sParts ? 0 : -1;
    for (let i = 0; i < chunk.length; i++) {
      const c = chunk.charCodeAt(i);
      if (inStr) {
        if (esc) esc = false; else if (c === 92) esc = true;
        else if (c === 34) { inStr = false; if (sParts) { sParts.push(chunk.slice(ss, i)); last = sParts.join(''); sParts = null; ss = -1; } }
        continue;
      }
      if (c === 34) { inStr = true; if (depth <= 2) { sParts = []; ss = i + 1; } continue; }
      if (c === 58) { if (depth === 1) key1 = last; continue; }
      if (c === 123 || c === 91) {
        depth++;
        if (depth === 2 && c === 123) inData = key1 === 'data';
        if (depth === 3 && inData) { cs = i; parts = []; cur = last; }
      } else if (c === 125 || c === 93) {
        if (depth === 3 && inData) { parts.push(chunk.slice(cs, i + 1)); yield [cur, parts.join('')]; parts = []; cs = -1; }
        depth--;
        if (depth === 1) inData = false;
      }
    }
    if (inData && depth >= 3 && cs >= 0) parts.push(chunk.slice(cs));
    if (sParts && ss >= 0) sParts.push(chunk.slice(ss));
  }
}

/* ---------- card details from Scryfall ---------- */
const BAD_SET = new Set(['token', 'memorabilia', 'minigame', 'alchemy', 'treasure_chest', 'vanguard']);
const BAD_LAYOUT = new Set(['token', 'double_faced_token', 'emblem', 'art_series', 'scheme', 'planar', 'vanguard']);
const SPECIAL_FX = ['showcase', 'extendedart', 'etched', 'inverted', 'textured', 'fullart'];
function compact(c) {
  if (!c.games?.includes('paper') || c.digital || c.lang !== 'en' || c.oversized || BAD_SET.has(c.set_type) || BAD_LAYOUT.has(c.layout)) return null;
  const usdP = Math.round(+c.prices?.usd * 100) || null, foil = Math.round(+(c.prices?.usd_foil || c.prices?.usd_etched) * 100) || null, v = usdP ?? foil;
  if (!v || v < 25) return null;
  const fx = c.frame_effects || [], bl = c.border_color === 'borderless', sc = fx.includes('showcase'), ea = fx.includes('extendedart'), rf = c.frame === '1997' && c.released_at > '2019', pm = !!c.promo;
  const tags = [bl && 'borderless', ea && 'extended art', sc && 'showcase', rf && 'retro frame', pm && 'promo'].filter(Boolean).join(', ');
  const sld = c.set === 'sld' || /secret lair/i.test(c.set_name || '');
  return {
    v, foilOnly: !usdP, n: c.name, set: c.set, sn: c.set_name, num: c.collector_number, r: c.rarity,
    img: (c.image_uris || c.card_faces?.[0]?.image_uris)?.normal || null,
    usd: usdP, foil, bl, sc, ea, rf, pm, label: `${c.set_name} ${c.collector_number}${tags ? ', ' + tags : ''}${!usdP ? ', foil' : ''}`,
    basic: /\bBasic\b/.test(c.type_line || '') && /\bLand\b/.test(c.type_line || ''), sld,
    // prerelease promos (date stamp) and promo-pack cards (silver stamp in the corner) never count as specs
    pre: (c.promo_types || []).some(t => ['prerelease', 'datestamped', 'promopack', 'stamped'].includes(t)),
    special: pm || bl || fx.some(f => SPECIAL_FX.includes(f)) || c.set_type === 'promo' || sld || (c.promo_types || []).length > 0 || (!c.nonfoil && c.foil),
  };
}
// Same shape the page builds from Scryfall, so pictures and "Pictured:" lines show without extra lookups.
const pk = (id, m) => ({ id, set: m.set, num: m.num, setName: m.sn, label: m.label, usd: m.usd && m.usd / 100, foil: m.foil && m.foil / 100, img: m.img, rarity: m.r, name: m.n, bl: m.bl, sc: m.sc, ea: m.ea, rf: m.rf, pm: m.pm });
const eligible = m => !(m.basic && !m.sld) && (['rare', 'mythic', 'special', 'bonus'].includes(m.r) || m.special);

const meta = new Map();
let seen = 0;
for await (const c of arrayItems(await (async () => {
  if (process.env.BULK_FILE) return textStream(process.env.BULK_FILE);
  // Scryfall's list gives today's file link in download_uri. If it is missing, Scryfall's documented
  // "format=file" link redirects to the latest file instead.
  let b = null;
  try {
    const res = await fetch('https://api.scryfall.com/bulk-data', { headers: UA });
    const list = await res.json();
    b = (list.data || []).find(x => x.type === 'default_cards') || null;
    if (!b) log('Scryfall bulk list had no default_cards entry. It answered', res.status, JSON.stringify(list).slice(0, 300));
  } catch (e) { log('Scryfall bulk list failed:', e.message || e); }
  const url = b?.download_uri || (b?.uri ? b.uri + (b.uri.includes('?') ? '&' : '?') + 'format=file' : 'https://api.scryfall.com/bulk-data/default-cards?format=file');
  if (!b?.download_uri) log('Scryfall gave no download link; using', url, b ? 'entry: ' + JSON.stringify(b).slice(0, 300) : '');
  return textStream(null, url);
})())) { seen++; const m = compact(c); if (m) meta.set(c.id, m); }
log(`Scryfall: read ${seen} printings, kept ${meta.size} priced paper printings`);
if (meta.size < (process.env.BULK_FILE ? 1 : 20000)) throw new Error('Too few cards read from Scryfall; stopping so the site keeps yesterday’s data');

/* ---------- MTGJSON: card ids, then 90 days of prices ---------- */
const uuid2id = new Map();
for await (const [uuid, text] of dataMembers(await textStream(process.env.IDS_FILE, MTGJSON + 'AllIdentifiers.json.gz'))) {
  const m = text.match(/"scryfallId"\s*:\s*"([0-9a-f-]{36})"/);
  if (m && meta.has(m[1])) uuid2id.set(uuid, m[1]);
}
log(`MTGJSON: linked ${uuid2id.size} cards to Scryfall`);

const fresh = new Map(); // scryfall id -> { t: {date: cents}, k: {date: cents} }
const freshDays = new Set();
const pick = (prov, foilOnly) => { const r = prov?.retail; if (!r) return null; return foilOnly ? (r.foil || r.etched || null) : (r.normal || null); };
for await (const [uuid, text] of dataMembers(await textStream(process.env.PRICES_FILE, MTGJSON + 'AllPrices.json.gz'))) {
  const id = uuid2id.get(uuid); if (!id) continue;
  let j; try { j = JSON.parse(text); } catch { continue; }
  const m = meta.get(id), p = j.paper || {}, out = { t: {}, k: {} };
  for (const [key, prov] of [['t', p.tcgplayer], ['k', p.cardkingdom]]) {
    const s = pick(prov, m.foilOnly); if (!s) continue;
    for (const [d, v] of Object.entries(s)) if (/^\d{4}-\d{2}-\d{2}$/.test(d) && v > 0) { out[key][d] = Math.round(v * 100); freshDays.add(d); }
  }
  fresh.set(id, out);
}
log(`MTGJSON: prices for ${fresh.size} cards over ${freshDays.size} days`);
if (fresh.size < (process.env.PRICES_FILE ? 1 : 10000)) throw new Error('Too few MTGJSON prices read; stopping so the site keeps yesterday’s data');

/* ---------- one year of history: days newest first, one number per day (cents, 0 = no price) ---------- */
let H = { days: [], t: {}, k: {} };
try { H = JSON.parse(zlib.gunzipSync(fs.readFileSync(HIST))); } catch { log('no saved price history yet; starting from MTGJSON’s 90 days'); }
if (H.p && !H.t) H = { days: H.days, t: Object.fromEntries(Object.entries(H.p).map(([id, a]) => [id, a.map(v => v || 0)])), k: {} }; // older format
const KEEP = CFG.historyDays || 366;
const D = [...new Set([...(H.days || []), ...freshDays])].filter(d => d <= TODAY).sort().reverse().slice(0, KEEP);
const LATEST = D[0];
const di = new Map(D.map((d, i) => [d, i])), oldI = (H.days || []).map(d => di.get(d));
const series = { t: new Map(), k: new Map() };
for (const key of ['t', 'k']) {
  for (const [id, arr] of Object.entries(H[key] || {})) {
    if (!meta.has(id)) continue;
    const a = new Int32Array(D.length);
    arr.forEach((v, i) => { const j = oldI[i]; if (j !== undefined && v) a[j] = v; });
    series[key].set(id, a);
  }
  for (const [id, f] of fresh) {
    const ent = Object.entries(f[key]); if (!ent.length) continue;
    const a = series[key].get(id) || new Int32Array(D.length);
    for (const [d, v] of ent) { const j = di.get(d); if (j !== undefined) a[j] = v; }
    series[key].set(id, a);
  }
}
// Cards MTGJSON has no TCGplayer price for: use Scryfall's price for the latest day.
for (const [id, m] of meta) if (!series.t.has(id)) { const a = new Int32Array(D.length); a[0] = m.v; series.t.set(id, a); }
const trim = a => { let n = a.length; while (n && !a[n - 1]) n--; return Array.from(a.subarray(0, n)); };
const saved = { v: 2, days: D, t: {}, k: {} };
for (const key of ['t', 'k']) for (const [id, a] of series[key]) { const x = trim(a); if (x.length) saved[key][id] = x; }
fs.writeFileSync(HIST, zlib.gzipSync(JSON.stringify(saved)));
log(`price history: ${D.length} day(s) from ${D[D.length - 1]} to ${LATEST}, ${Object.keys(saved.t).length} cards`);

/* ---------- movers, on TCGplayer prices, with Card Kingdom as a second opinion ---------- */
const L0 = dayNum(LATEST);
const colFor = (n, slack) => { for (let i = 1; i < D.length; i++) { const g = L0 - dayNum(D[i]); if (g >= n) return g <= n + slack ? i : -1; } return -1; };
const movers = [];
for (const [w, W] of Object.entries(CFG.windows)) {
  const i = colFor(W.days, W.slack); if (i < 0) { log(`${w}: not enough history yet`); continue; }
  const L = [];
  for (const [id, m] of meta) {
    const a = series.t.get(id); if (!a || !eligible(m)) continue;
    const now = a[0], then = a[i];
    if (!now || !then || now < CFG.minPrice * 100 || then < 100) continue;
    const x = (now / then - 1) * 100;
    if (Math.abs(x) < W.minPct || Math.abs(now - then) < W.minChange * 100) continue;
    const k = series.k.get(id), kx = k && k[0] && k[i] ? Math.round((k[0] / k[i] - 1) * 100) : null;
    L.push({ id, m, then, now, x, kx });
  }
  for (const dir of [1, -1]) {
    const per = {}, out = [];
    for (const o of L.filter(o => Math.sign(o.x) === dir).sort((a, b) => dir * (b.x - a.x))) {
      if ((per[o.m.n] = (per[o.m.n] || 0) + 1) > 2) continue;
      const ck = o.kx == null ? '' : ` · Card Kingdom ${o.kx > 0 ? '+' : ''}${o.kx}%`;
      out.push({ w, n: o.m.n, pr: o.m.label, a: o.then / 100, b: o.now / 100, s: 'tj', d: range(D[i], LATEST) + ck, h: 'id:' + o.id, pk: pk(o.id, o.m) });
      if (out.length >= CFG.moversPerList) break;
    }
    movers.push(...out);
  }
  log(`${w}: ${movers.filter(m => m.w === w).length} movers`);
}

/* ---------- Good Specs: three groups, rares and mythics only, no prerelease or promo-pack printings ---------- */
const span = L0 - dayNum(D[D.length - 1]);
const specOK = m => ['rare', 'mythic'].includes(m.r) && !(m.basic && !m.sld) && !m.pre;
const wkCol = colFor(7, 4);
const wkMove = id => { const a = series.t.get(id); return wkCol > 0 && a?.[0] && a[wkCol] ? Math.round((a[0] / a[wkCol] - 1) * 100) : null; };
let specs = [];
const used = new Set();
// a. at the bottom of their range after a big drop
if (span >= (CFG.specs.minDays || 14)) {
  const C2 = [];
  for (const [id, m] of meta) {
    if (!specOK(m)) continue;
    const a = series.t.get(id); if (!a || !a[0] || a[0] < CFG.specs.minPrice * 100) continue;
    const vals = Array.from(a).filter(v => v > 0); if (vals.length < 10) continue;
    const hi = Math.max(...vals), lo = Math.min(...vals), now = a[0];
    if (now <= lo * 1.03 && now <= hi * (1 - CFG.specs.minDropPct / 100)) C2.push({ id, m, now, hi, drop: Math.round((1 - now / hi) * 100) });
  }
  for (const o of C2.sort((a, b) => b.drop - a.drop)) {
    if (used.has(o.m.n)) continue; used.add(o.m.n);
    specs.push([o.m.n, o.m.label, 'id:' + o.id, o.now / 100, cap(o.m.r), `Its lowest price in ${span} days, down ${o.drop}% from a high of ${usd(o.hi)}.`,
      `It has given back ${o.drop}% from its recent high and is sitting at the bottom of that range.`,
      'Cards that fall this far can keep falling, especially ahead of a reprint or rotation. Check why it dropped before buying.', ['tj'], 'low', pk(o.id, o.m)]);
    if (specs.filter(x => x[9] === 'low').length >= CFG.specs.count) break;
  }
}
// b. recent drops: fell sharply this week
if (wkCol > 0) {
  const R = [];
  for (const [id, m] of meta) {
    if (!specOK(m) || used.has(m.n)) continue;
    const a = series.t.get(id); if (!a || !a[0] || !a[wkCol] || a[0] < CFG.specs.minPrice * 100) continue;
    const x = (a[0] / a[wkCol] - 1) * 100; if (x > -(CFG.specs.recentDropPct || 20)) continue;
    R.push({ id, m, now: a[0], then: a[wkCol], x: Math.round(x) });
  }
  for (const o of R.sort((a, b) => a.x - b.x)) {
    if (used.has(o.m.n)) continue; used.add(o.m.n);
    const k = series.k.get(o.id), kx = k && k[0] && k[wkCol] ? Math.round((k[0] / k[wkCol] - 1) * 100) : null;
    specs.push([o.m.n, o.m.label, 'id:' + o.id, o.now / 100, cap(o.m.r), `Down ${-o.x}% this week, from ${usd(o.then)}.${kx != null ? ` Card Kingdom ${kx > 0 ? '+' : ''}${kx}%.` : ''}`,
      'A sharp one-week drop can be a chance to buy before the price settles back.',
      'Drops this fast often have a cause, such as a reprint announcement or a ban. Check the news before buying.', ['tj'], 'drop', pk(o.id, o.m)]);
    if (specs.filter(x => x[9] === 'drop').length >= (CFG.specs.recentCount || 12)) break;
  }
}
// c. upcoming set picks: the list in config.json (and Claude's, when the optional step runs), priced from today's data
const byName = new Map();
for (const [id, m] of meta) { if (!byName.has(m.n)) byName.set(m.n, []); byName.get(m.n).push(id); }
const cheapestRegular = n => {
  const ids = (byName.get(n) || []).filter(id => { const m = meta.get(id); return !m.pre && m.usd && ['rare', 'mythic'].includes(m.r); });
  const plain = ids.filter(id => !meta.get(id).special), L = plain.length ? plain : ids;
  return L.sort((a, b) => meta.get(a).usd - meta.get(b).usd)[0] || null;
};
const upcomingSpecs = (list, srcKey) => {
  const out = [];
  for (const u of list) {
    const id = cheapestRegular(String(u.name || '')); if (!id || used.has(u.name)) continue; used.add(u.name);
    const m = meta.get(id), w = wkMove(id);
    out.push([m.n, 'Cheapest regular printing: ' + m.label, 'id:' + id, m.usd / 100, cap(m.r), `${CFG.upcomingSet || 'The next set'} pick.${w != null ? ` ${w >= 0 ? 'Up' : 'Down'} ${Math.abs(w)}% this week.` : ''}`,
      String(u.why || '').slice(0, 260), String(u.risk || 'It only pays off if the new set makes it popular.').slice(0, 260), [u.src || srcKey], 'sea', pk(id, m)]);
  }
  return out;
};
specs.push(...upcomingSpecs(CFG.upcomingPicks || [], 'up'));
log(`specs: ${specs.filter(x => x[9] === 'low').length} at lows, ${specs.filter(x => x[9] === 'drop').length} recent drops, ${specs.filter(x => x[9] === 'sea').length} upcoming set picks`);

/* ---------- price-history files for the chart in each card's popup ---------- */
const HD = path.join(DATA, 'h');
fs.rmSync(HD, { recursive: true, force: true }); fs.mkdirSync(HD, { recursive: true });
const shards = {};
for (const [id, a] of series.t) {
  const m = meta.get(id); if (!m || m.v < (CFG.chartMinPrice ?? 0.5) * 100) continue;
  const s = shards[id.slice(0, 2)] ||= { days: D, t: {} };
  s.t[id] = trim(a);
}
for (const [g, s] of Object.entries(shards)) fs.writeFileSync(path.join(HD, g + '.json'), JSON.stringify(s));
log(`chart history: ${Object.keys(shards).length} files`);

/* ---------- headline and news ---------- */
const wk = movers.filter(m => m.w === 'week'), dy = movers.filter(m => m.w === 'day');
const pool = wk.length ? wk : dy, ups = pool.filter(m => m.b > m.a), big = ups.filter(m => m.b >= 10);
const lead = big[0] || ups[0];
const fanNames = new Set(), fan = [];
for (const m of [lead, ...big, ...ups].filter(Boolean)) { if (fanNames.has(m.n)) continue; fanNames.add(m.n); fan.push([m.n, m.pr, m.h, m.pk]); if (fan.length >= 5) break; }
let hero = lead && fan.length >= 3 ? {
  h: `${lead.n.split(' // ')[0]} rose ${Math.round((lead.b / lead.a - 1) * 100)}% ${wk.length ? 'this week' : 'today'}, to $${lead.b.toFixed(2)}`,
  p: `The biggest ${wk.length ? 'weekly' : 'daily'} jump among cards over $10 on TCGplayer.${fan[1] ? ` ${fan[1][0]}${fan[2] ? ' and ' + fan[2][0] : ''} also climbed.` : ''}`,
  card: lead.n, fan,
} : null;

async function rss() {
  const out = [], since = dayNum(TODAY) - 7;
  for (const f of CFG.newsFeeds || []) {
    try {
      const x = await (await fetch(f.url, { headers: { 'User-Agent': UA['User-Agent'] }, signal: AbortSignal.timeout(15000) })).text();
      for (const it of x.split(/<item[\s>]/i).slice(1, 12)) {
        const g = t => (it.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, 'i')) || [])[1] || '';
        const clean = s => s.replace(/<!\[CDATA\[|\]\]>/g, '').replace(/<[^>]+>/g, ' ').replace(/&#8217;|&rsquo;/g, '’').replace(/&#8216;|&lsquo;/g, '‘').replace(/&#8220;|&ldquo;/g, '“').replace(/&#8221;|&rdquo;/g, '”').replace(/&amp;/g, '&').replace(/&#\d+;|&[a-z]+;/g, ' ').replace(/\s+/g, ' ').trim();
        const title = clean(g('title')), link = clean(g('link')), date = Date.parse(clean(g('pubDate')));
        if (!title || !/^https:\/\//.test(link) || !date || date / 864e5 < since) continue;
        if (f.mtgOnly === false || /magic|mtg|commander|standard|modern|pioneer|legacy|secret lair|ban|spoiler|price|deck/i.test(title)) {
          let sum = clean(g('description')); if (sum.length > 180) sum = sum.slice(0, 177).replace(/\s+\S*$/, '') + '…';
          out.push({ t: title, d: sum || f.name, w: short(new Date(date).toISOString().slice(0, 10)), u: link, at: date });
        }
      }
    } catch (e) { log('feed skipped', f.url, e.message || e); }
  }
  out.sort((a, b) => b.at - a.at);
  return out.slice(0, CFG.newsCount || 8).map(n => [n.t, n.d, n.w, n.u]);
}
let news = await rss();

/* ---------- optional Claude step ---------- */
async function claude(ctx) {
  const key = process.env.ANTHROPIC_API_KEY; if (!key) return null;
  const C = CFG.claude || {};
  const prompt = `Today is ${long(TODAY)}. You are writing the daily update for FutureSightMTG, a Magic: The Gathering card finance site.
Use web search for current facts. Never use cardcenteringtool.com. Leave out basic lands unless they are from a Secret Lair drop. Use only facts you found; never guess a number.

This week's biggest risers on TCGplayer:
${ctx.up.map(m => `- ${m.n} (${m.pr}): ${usd(Math.round(m.a * 100))} to ${usd(Math.round(m.b * 100))}`).join('\n')}
This week's biggest fallers:
${ctx.down.map(m => `- ${m.n} (${m.pr}): ${usd(Math.round(m.a * 100))} to ${usd(Math.round(m.b * 100))}`).join('\n')}
Spec candidates (rares and mythics at the bottom of their recent price range):
${ctx.specs.map(s => `- ${s[0]} (${s[1]}): ${usd(Math.round(s[3] * 100))}`).join('\n') || '- none yet'}

Reply with only one JSON object, no markdown, in this shape:
{"hero":{"card":"exact name of one card from the risers list","h":"headline under 70 characters with its price","p":"one or two sentences on why it moved, from your search results"},
"specNotes":{"exact spec card name":{"why":"one sentence on why it could rise","risk":"one sentence on the main risk, such as a reprint or rotation"}},
"news":[{"title":"headline","summary":"one sentence","date":"Mon D","url":"https source"}],
"upcoming":[{"name":"exact card name","why":"one sentence on why the next set could lift it","risk":"one sentence on the main risk"}],
"sellers":{"note":"one sentence on what the list measures and which period","source":"site name","url":"https source page","cards":[{"name":"exact card name","printing":"set or printing","price":12.34,"note":"rank or copies sold"}]}}
news: up to 6 Magic stories from the last 7 days. upcoming: up to 8 rare or mythic cards that previews or leaks of the next Magic set could push up, each with a reason from your search results; leave out cards reprinted in that set. sellers: 20 of this week's best-selling Magic singles (fewer only if the source lists fewer) from TCGplayer, Card Kingdom, Mana Pool or a similar source, mostly rares and mythics; include a common or uncommon only if it sells for over $1 or in unusual numbers. Use price null when the source gives none.`;
  try {
    const res = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST', signal: AbortSignal.timeout(300000),
      headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: C.model || 'claude-sonnet-5-6', max_tokens: 8000, tools: [{ type: C.webSearchTool || 'web_search_20250305', name: 'web_search', max_uses: C.maxSearches || 8 }], messages: [{ role: 'user', content: prompt }] }),
    });
    const j = await res.json();
    if (!res.ok) { log('Claude step skipped:', j.error?.message || res.status); return null; }
    const text = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
    const a = text.indexOf('{'), b = text.lastIndexOf('}');
    return a >= 0 ? JSON.parse(text.slice(a, b + 1)) : null;
  } catch (e) { log('Claude step skipped:', e.message || e); return null; }
}
const sources = { tj: ['TCGplayer prices via MTGJSON', 'https://mtgjson.com'], sf: ['Scryfall daily prices', 'https://scryfall.com/docs/api/bulk-data'], ...Object.fromEntries(Object.entries(CFG.pickSources || {}).filter(([, v]) => Array.isArray(v) && /^https:\/\//.test(v[1] || ''))) };
let sellers = [];
const ai = await claude({ up: wk.filter(m => m.b > m.a).slice(0, 12), down: wk.filter(m => m.b < m.a).slice(0, 8), specs });
if (ai) {
  log('Claude step done');
  const names = new Map(movers.map(m => [m.n, m]));
  if (ai.hero?.card && names.has(ai.hero.card) && ai.hero.h && hero) {
    const m = names.get(ai.hero.card);
    hero = { h: String(ai.hero.h).slice(0, 90), p: String(ai.hero.p || hero.p).slice(0, 320), card: m.n, fan: [[m.n, m.pr, m.h, m.pk], ...hero.fan.filter(f => f[0] !== m.n)].slice(0, 5) };
  }
  for (const s of specs) { const n = ai.specNotes?.[s[0]]; if (n?.why && s[9] !== 'sea') s[6] = String(n.why).slice(0, 260); if (n?.risk && s[9] !== 'sea') s[7] = String(n.risk).slice(0, 260); }
  if (Array.isArray(ai.upcoming)) { const add = upcomingSpecs(ai.upcoming.filter(u => u?.name && u?.why), 'ai'); if (add.length) { specs.push(...add); sources.ai ||= [`Claude web search, ${short(TODAY)}`, 'https://mtgjson.com']; } }
  const aiNews = (Array.isArray(ai.news) ? ai.news : []).filter(n => n?.title && /^https:\/\//.test(n.url || '') && !/cardcenteringtool/i.test(n.url)).slice(0, 6).map(n => [String(n.title), String(n.summary || ''), String(n.date || short(TODAY)), String(n.url)]);
  news = [...aiNews, ...news.filter(n => !aiNews.some(a => a[3] === n[3]))].slice(0, 10);
  const S = ai.sellers;
  if (S && Array.isArray(S.cards) && /^https:\/\//.test(S.url || '') && !/cardcenteringtool/i.test(S.url)) {
    const rows = S.cards.filter(c => c?.name && !/^(snow-covered )?(plains|island|swamp|mountain|forest|wastes)$/i.test(c.name)).slice(0, 20)
      .map(c => [String(c.name), String(c.printing || ''), '', typeof c.price === 'number' ? c.price : null, String(c.note || '')]);
    if (rows.length) { sources.ai = [`${String(S.source || 'Web').slice(0, 40)}, ${short(TODAY)}`, S.url]; sellers = [['week', 'This week', 'ai', String(S.note || 'This week’s best-selling singles.'), rows]]; }
  }
} else if (process.env.ANTHROPIC_API_KEY) log('Claude step returned nothing usable; using the built-in lists');

const site = { ...(movers.length ? { updated: long(LATEST) } : {}), sources, movers, hero, news, history: { from: D[D.length - 1], to: LATEST }, ...(specs.length ? { specs } : {}), ...(sellers.length ? { sellers } : {}), stats: { historyDays: D.length, printings: meta.size, linked: uuid2id.size } };
fs.mkdirSync(DATA, { recursive: true });
fs.writeFileSync(path.join(DATA, 'site.json'), JSON.stringify(site));
log(`wrote site/data/site.json: ${movers.length} movers, ${specs.length} specs, ${news.length} news, ${sellers.length ? sellers[0][4].length : 0} best sellers`);
