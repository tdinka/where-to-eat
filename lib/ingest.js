// Turns whatever the user shares (link, caption, plain name) into saved restaurants.
import dns from 'node:dns/promises';
import net from 'node:net';
import * as db from './db.js';
import * as geo from './geo.js';
import * as ai from './ai.js';

// Restaurants whose details are being researched in the background right now.
// In memory on purpose: if the server restarts, nothing is left stuck "loading".
export const researching = new Set();

const queues = new Map(); // userId -> lists of ids still waiting for research
function researchLater(userId, ids) {
  ids.forEach((id) => researching.add(id));
  const queue = [...ids];
  if (!queues.has(userId)) queues.set(userId, new Set());
  queues.get(userId).add(queue);
  let running = Math.min(3, ids.length); // three at a time
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      try { await enrich(userId, id); } catch (err) { console.error('[research]', id, err.message); }
      researching.delete(id);
    }
    running -= 1;
    if (!running) queues.get(userId)?.delete(queue);
  };
  for (let i = 0; i < Math.min(3, ids.length); i++) worker();
}

export const ENRICH_ALL_MAX = 200; // places per "look up everything" run

/** Research every saved place that has never been looked up (up to ENRICH_ALL_MAX a run). */
export function enrichAll(userId) {
  if (!ai.aiEnabled()) throw new Error('Looking places up needs an Anthropic API key (see README).');
  const todo = db.listRestaurants(userId)
    .filter((r) => (r.status === 'want' || r.status === 'been') && !r.enriched_at && !researching.has(r.id)).map((r) => r.id);
  const now = todo.slice(0, ENRICH_ALL_MAX);
  if (now.length) researchLater(userId, now);
  return { started: now.length, left: todo.length - now.length };
}

/** Stop lookups that haven't started yet. The few already under way finish. */
export function stopResearch(userId) {
  let stopped = 0;
  for (const queue of queues.get(userId) || []) {
    for (const id of queue.splice(0)) { researching.delete(id); stopped += 1; }
  }
  return { stopped };
}

// Map lookup only (free, one a second): for imported places that skip AI research.
// `rough` holds the ids whose pin so far is only the rough spot read from a Google Maps link.
function locateLater(userId, ids, rough = new Set()) {
  ids.forEach((id) => researching.add(id));
  (async () => {
    for (const id of ids) {
      try {
        const r = db.getRestaurant(userId, id);
        if (r && (r.lat == null || rough.has(id))) {
          const hit = await locate(r, db.getSettings(userId));
          const patch = {};
          for (const k of ['lat', 'lng', 'address', 'neighborhood', 'city', 'cuisine', 'website']) {
            if (hit[k] != null && (r[k] == null || ((k === 'lat' || k === 'lng') && rough.has(id)))) patch[k] = hit[k];
          }
          if (Object.keys(patch).length) db.updateRestaurant(userId, id, patch);
        }
      } catch (err) { console.error('[locate]', id, err.message); }
      researching.delete(id);
    }
  })();
}

export const IMPORT_MAX = 500;      // places per import
export const IMPORT_RESEARCH = 30;  // of those, how many get AI research

/**
 * Add places exported from Google Maps (or any list of names). They are saved
 * straight away; the map lookup, and optionally AI research, follow in the background.
 */
export function importPlaces(userId, places, { research = false, listName = null } = {}) {
  let added = 0;
  let existing = 0;
  const fresh = [];
  const rough = new Set();
  for (const p of (Array.isArray(places) ? places : []).slice(0, IMPORT_MAX)) {
    if (!p?.name) continue;
    // No coordinates in the file: the Google Maps link still says roughly where the place is,
    // so a list from another city isn't looked up near home. The pin is tightened up afterwards.
    const hint = p.lat == null ? geo.pointInLink(p.url) : null;
    const res = db.upsertRestaurant(userId,
      { name: p.name, address: p.address, lat: hint ? hint.lat : p.lat, lng: hint ? hint.lng : p.lng, notes: p.notes, status: 'want' },
      { kind: 'google maps', url: p.url, title: String(p.list || listName || 'Google Maps').slice(0, 120) }, { fromUser: true });
    if (!res) continue;
    if (!res.created) { existing += 1; continue; }
    added += 1;
    if (hint) rough.add(res.restaurant.id);
    if (!researching.has(res.restaurant.id)) fresh.push(res.restaurant);
  }
  const useAi = research && ai.aiEnabled();
  const toResearch = useAi ? fresh.slice(0, IMPORT_RESEARCH).map((r) => r.id) : [];
  const toLocate = fresh.filter((r) => !toResearch.includes(r.id) && (r.lat == null || rough.has(r.id))).map((r) => r.id);
  if (toResearch.length) researchLater(userId, toResearch);
  if (toLocate.length) locateLater(userId, toLocate, rough);
  return { added, existing, researching: toResearch.length, locating: toLocate.length };
}

const URL_RE = /https?:\/\/[^\s<>"')]+/i;

export function classify(url) {
  if (!url) return 'note';
  const h = new URL(url).hostname.replace(/^www\./, '');
  if (/instagram\.com$/.test(h)) return 'instagram';
  if (/tiktok\.com$/.test(h)) return 'tiktok';
  if (/(google\.[a-z.]+|goo\.gl|maps\.app\.goo\.gl)$/.test(h)) return 'maps';
  return 'article';
}

// Only fetch public web addresses (matters once this runs on a shared server).
async function assertPublic(url) {
  const u = new URL(url);
  if (!/^https?:$/.test(u.protocol)) throw new Error('Only http(s) links are supported.');
  const addrs = net.isIP(u.hostname) ? [{ address: u.hostname }] : await dns.lookup(u.hostname, { all: true });
  for (const { address } of addrs) {
    if (/^(127\.|10\.|0\.|169\.254\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|::1$|f[cd]|fe80)/i.test(address)) {
      throw new Error('That link points to a private address.');
    }
  }
}

const decode = (s) => s.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#0?39;|&#x27;|&apos;/g, "'")
  .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&nbsp;/g, ' ').replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(Number(n)));

const meta = (html, prop) => {
  const m = html.match(new RegExp(`<meta[^>]+(?:property|name)=["']${prop}["'][^>]*content=["']([^"']*)["']`, 'i'))
    || html.match(new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]*(?:property|name)=["']${prop}["']`, 'i'));
  return m ? decode(m[1]).trim() : null;
};

function jsonLdRestaurants(html) {
  const found = [];
  const walk = (node) => {
    if (!node || typeof node !== 'object') return;
    if (Array.isArray(node)) return node.forEach(walk);
    const types = [].concat(node['@type'] || []);
    if (types.some((t) => /Restaurant|FoodEstablishment|CafeOrCoffeeShop|BarOrPub|Bakery/i.test(t)) && node.name) {
      const a = node.address || {};
      found.push({
        name: decode(String(node.name)),
        cuisine: [].concat(node.servesCuisine || [])[0] || null,
        address: typeof a === 'string' ? a : [a.streetAddress, a.addressLocality, a.addressRegion].filter(Boolean).join(', ') || null,
        city: a.addressLocality || null,
        lat: node.geo?.latitude ?? null, lng: node.geo?.longitude ?? null,
        price_level: typeof node.priceRange === 'string' && /^\$+$/.test(node.priceRange.trim()) ? node.priceRange.trim().length : null,
        price_note: typeof node.priceRange === 'string' && !/^\$+$/.test(node.priceRange.trim()) ? node.priceRange : null,
        website: typeof node.url === 'string' ? node.url : null,
        booking_url: typeof node.acceptsReservations === 'string' && /^https?:/.test(node.acceptsReservations) ? node.acceptsReservations : null,
      });
    }
    Object.values(node).forEach(walk);
  };
  for (const m of html.matchAll(/<script[^>]+type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/gi)) {
    try { walk(JSON.parse(m[1])); } catch { /* malformed block */ }
  }
  return found;
}

export async function readPage(url) {
  await assertPublic(url);
  const res = await fetch(url, {
    redirect: 'follow', signal: AbortSignal.timeout(12000),
    headers: { 'User-Agent': 'Mozilla/5.0 (compatible; where-to-eat/1.0)', Accept: 'text/html,*/*' },
  });
  if (!res.ok) throw new Error(`Page returned ${res.status}`);
  const html = (await res.text()).slice(0, 1_500_000);
  const title = meta(html, 'og:title') || decode((html.match(/<title[^>]*>([\s\S]*?)<\/title>/i)?.[1] || '').trim()) || null;
  const description = meta(html, 'og:description') || meta(html, 'description');
  const text = decode(html.replace(/<(script|style|noscript|svg|nav|footer|header)[\s\S]*?<\/\1>/gi, ' ').replace(/<[^>]+>/g, ' ')).replace(/\s+/g, ' ').trim();
  return { title, description, text, structured: jsonLdRestaurants(html) };
}

// Best-effort name from a page title when there is no AI: "Lilia | Brooklyn" -> "Lilia"
function nameFromTitle(title) {
  if (!title) return null;
  const insta = title.match(/on Instagram:\s*["“]?(.{3,80}?)["”]?$/i);
  const first = (insta ? insta[1] : title).split(/\s[|–—·•-]\s|:\s/)[0].trim();
  return first.length >= 2 && first.length <= 60 ? first : null;
}

const NEARBY = 0.03; // degrees, about 2 miles

async function locate(r, settings) {
  // A place that already has a pin is only looked for close to that pin, wherever in the world it is.
  const own = r.lat != null && r.lng != null ? { lat: r.lat, lng: r.lng } : null;
  const home = settings.lat != null ? { lat: settings.lat, lng: settings.lng } : null;
  const hit = await geo.findRestaurant(r.name, own
    ? { address: r.address, city: r.city, near: own, within: NEARBY }
    : { address: r.address, city: r.city || settings.locationLabel, near: home });
  if (!hit) {
    if (!own || (r.city && r.neighborhood)) return r;
    const spot = await geo.around(own.lat, own.lng);
    return { ...r, neighborhood: r.neighborhood || spot.neighborhood || null, city: r.city || spot.city || null };
  }
  return {
    ...r,
    lat: hit.lat, lng: hit.lng,
    address: r.address || hit.address,
    neighborhood: r.neighborhood || hit.neighborhood,
    city: r.city || hit.city,
    cuisine: r.cuisine || hit.cuisine,
    website: r.website || hit.website,
  };
}

/** Main entry: returns { added: [...], updated: [...], message } */
export async function ingest(userId, input, onProgress = () => {}, { maxPlaces = 15 } = {}) {
  const raw = String(input || '').trim();
  if (!raw) throw new Error('Nothing to add.');
  const settings = db.getSettings(userId);
  const url = raw.match(URL_RE)?.[0]?.replace(/[.,;]+$/, '') || null;
  const userText = raw.replace(URL_RE, '').trim();
  const kind = classify(url);

  let page = null;
  if (url) {
    onProgress('Reading the link…');
    try { page = await readPage(url); } catch { page = null; }
  }
  const source = { kind: url ? kind : 'note', url, title: page?.title || (url ? null : 'Added by you') };

  let found = [];
  let problem = null;
  let usedAi = false;
  let background = false; // save now, research after
  if (ai.aiEnabled()) {
    const pageMeta = [page?.title, page?.description].filter(Boolean).join(' — ') || null;
    const pageText = page?.text ? page.text.slice(0, 24000) : null;
    // Fast paths: the page names its restaurants, or the user typed just a name.
    if (page?.structured.length) found = page.structured.slice(0, 15);
    else if (!url && userText.length <= 80 && !userText.includes('\n')) found = [{ name: userText }];
    else if (pageText || userText) {
      onProgress('Working out which restaurants this is about…');
      try {
        const quick = await ai.identifyRestaurants({ url, userText, pageMeta, pageText });
        found = quick.restaurants.slice(0, 15);
        if (quick.sourceTitle && !source.title) source.title = quick.sourceTitle;
      } catch { found = []; }
    }
    background = found.length > 0;
    if (!background) {
      // Couldn't tell from the text alone (e.g. a blocked social post): full research with web access.
      onProgress(url ? 'Researching this link…' : 'Looking it up…');
      const out = await ai.extractRestaurants({ url, userText, settings, pageMeta, pageText });
      usedAi = true;
      found = out.restaurants;
      problem = out.problem;
      if (out.sourceTitle && !source.title) source.title = out.sourceTitle;
    }
  } else if (page?.structured.length) {
    found = page.structured.slice(0, 15);
  } else if (url) {
    const name = userText || nameFromTitle(page?.title);
    if (name) found = [{ name, notes: page?.description?.slice(0, 400) || null }];
    else problem = "I couldn't work out the restaurant from that link. Paste it again with the restaurant's name after it.";
  } else {
    // Plain text without AI: first line is the name, the rest is a note.
    const [first, ...rest] = raw.split('\n');
    found = [{ name: first.trim().slice(0, 120), notes: rest.join('\n').trim() || null }];
  }

  const added = [];
  const updated = [];
  const toResearch = [];
  for (const r of found.slice(0, maxPlaces)) {
    if (!r?.name) continue;
    let full = r;
    if (!background) {
      onProgress(`Locating ${r.name}…`);
      try { full = await locate(r, settings); } catch { /* keep what we have */ }
    }
    if (usedAi) full.enriched_at = new Date().toISOString();
    const res = db.upsertRestaurant(userId, { ...full, status: 'want' }, source, { fromUser: true });
    if (!res) continue;
    (res.created ? added : updated).push(res.restaurant);
    if (background && !res.restaurant.enriched_at && !researching.has(res.restaurant.id)) toResearch.push(res.restaurant.id);
  }
  if (toResearch.length) researchLater(userId, toResearch);

  let message;
  if (added.length + updated.length === 0) message = problem || "I couldn't find a restaurant in that. Try pasting the name.";
  else {
    const bits = [];
    if (added.length) bits.push(`Added ${added.map((r) => r.name).join(', ')}`);
    if (updated.length) bits.push(`${updated.map((r) => r.name).join(', ')} ${updated.length > 1 ? 'were' : 'was'} already saved — noted the extra source`);
    message = bits.join('. ') + '.' + (toResearch.length ? ' Looking up the details…' : '');
  }
  return { added, updated, message, ok: added.length + updated.length > 0 };
}

export async function enrich(userId, id, onProgress = () => {}) {
  const r = db.getRestaurant(userId, id);
  if (!r) throw new Error('Restaurant not found.');
  const settings = db.getSettings(userId);
  let patch = {};
  if (ai.aiEnabled()) {
    // A pinned place with no city yet (an import from another city): find the city first, so the research is about the right place.
    if (r.lat != null && r.lng != null && !r.city) {
      const spot = await geo.around(r.lat, r.lng);
      for (const k of ['neighborhood', 'city']) if (spot[k] && !r[k]) { r[k] = spot[k]; patch[k] = spot[k]; }
    }
    onProgress(`Researching ${r.name}…`);
    const facts = await ai.enrichRestaurant(r, settings);
    if (facts) {
      for (const [k, v] of Object.entries(facts)) if (v !== null && v !== undefined && k !== 'name') patch[k] = v;
      patch.enriched_at = new Date().toISOString();
    }
  }
  onProgress(`Locating ${r.name}…`);
  try {
    const located = await locate({ ...r, ...patch }, settings);
    for (const k of ['lat', 'lng', 'address', 'neighborhood', 'city', 'cuisine', 'website']) if (located[k] != null) patch[k] = located[k];
  } catch { /* fine */ }
  db.updateRestaurant(userId, id, patch);
  return { ok: true, message: ai.aiEnabled() ? `Refreshed ${r.name}.` : `Looked up ${r.name} on the map.` };
}

export async function discover(userId, onProgress = () => {}) {
  if (!ai.aiEnabled()) throw new Error('Trend discovery needs an Anthropic API key (see README).');
  const settings = db.getSettings(userId);
  if (!settings.locationLabel) throw new Error('Set your location first so I know where to look.');
  onProgress(`Scouting what's trending near ${settings.locationLabel}…`);
  const picks = await ai.discoverTrending({ settings, saved: db.listRestaurants(userId) });
  let n = 0;
  for (const r of picks) {
    if (!r?.name) continue;
    onProgress(`Locating ${r.name}…`);
    let full = r;
    try { full = await locate(r, settings); } catch { /* keep */ }
    const res = db.upsertRestaurant(userId, { ...full, status: 'suggested', enriched_at: new Date().toISOString() },
      { kind: 'trend', url: null, title: r.buzz_note || 'Trending near you' }, { fromUser: false });
    if (res?.created) n++;
  }
  return { ok: n > 0, message: n ? `Found ${n} trending place${n > 1 ? 's' : ''} for you.` : 'Nothing new turned up this time.' };
}
