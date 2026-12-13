// Geocoding via OpenStreetMap Nominatim (free, no key). Their usage policy asks
// for max 1 request/second and a descriptive User-Agent, so calls are queued
// and cached. Swap this module for Google Places/Mapbox when going multi-user.
const UA = 'where-to-eat-app/1.0 (personal restaurant list)';
const cache = new Map();
let chain = Promise.resolve();
let last = 0;

function throttled(url) {
  if (cache.has(url)) return Promise.resolve(cache.get(url));
  const run = async () => {
    const wait = 1100 - (Date.now() - last);
    if (wait > 0) await new Promise((r) => setTimeout(r, wait));
    last = Date.now();
    const res = await fetch(url, { headers: { 'User-Agent': UA, 'Accept-Language': 'en' }, signal: AbortSignal.timeout(10000) });
    if (!res.ok) throw new Error(`Geocoder returned ${res.status}`);
    const json = await res.json();
    cache.set(url, json);
    return json;
  };
  const p = chain.then(run, run);
  chain = p.catch(() => {});
  return p;
}

const FOOD = new Set(['restaurant', 'cafe', 'bar', 'pub', 'fast_food', 'food_court', 'biergarten', 'ice_cream', 'bakery', 'deli']);

function shape(hit) {
  const a = hit.address || {};
  const street = [a.house_number, a.road].filter(Boolean).join(' ');
  const city = a.city || a.town || a.village || a.municipality || a.county || null;
  return {
    name: hit.name || (hit.display_name || '').split(',')[0],
    label: hit.display_name,
    lat: Number(hit.lat), lng: Number(hit.lon),
    address: [street, city, a.state].filter(Boolean).join(', ') || null,
    neighborhood: a.neighbourhood || a.suburb || a.quarter || a.city_district || null,
    city,
    cuisine: hit.extratags?.cuisine ? hit.extratags.cuisine.split(';')[0].replace(/_/g, ' ') : null,
    website: hit.extratags?.website || hit.extratags?.['contact:website'] || null,
    isFood: FOOD.has(hit.type),
  };
}

async function search(q, { near, limit = 5, within = null } = {}) {
  const p = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', extratags: '1', limit: String(limit) });
  if (near?.lat != null && near?.lng != null) {
    // Normally a ~40 mile box used as a soft bias. With `within` (in degrees) it is a hard limit.
    const d = within ?? 0.6;
    p.set('viewbox', `${near.lng - d},${near.lat + d},${near.lng + d},${near.lat - d}`);
    if (within) p.set('bounded', '1');
  }
  const hits = await throttled(`https://nominatim.openstreetmap.org/search?${p}`);
  return Array.isArray(hits) ? hits.map(shape) : [];
}

/** Turn "Williamsburg, Brooklyn" or a zip code into coordinates. */
export async function geocodePlace(q) {
  // A bare 5-digit code is almost always a US zip here, but the same digits are
  // postal codes elsewhere (90045 is also a town in Sicily). Try the US first.
  const zip = String(q).trim().match(/^(\d{5})(-\d{4})?$/);
  if (zip) {
    const p = new URLSearchParams({ postalcode: zip[1], countrycodes: 'us', format: 'jsonv2', addressdetails: '1', limit: '1' });
    try {
      const us = await throttled(`https://nominatim.openstreetmap.org/search?${p}`);
      if (Array.isArray(us) && us[0]) return shape(us[0]);
    } catch { /* fall through to the general search */ }
  }
  const hits = await search(q, { limit: 1 });
  return hits[0] || null;
}

/**
 * Find a specific restaurant by name (optionally with an address / city hint).
 * `within` (degrees) only accepts results that close to `near`: for places whose rough spot is already known.
 */
export async function findRestaurant(name, { address, city, near, within = null } = {}) {
  const tries = [];
  if (address) tries.push(address.includes(name) ? address : `${name}, ${address}`, address);
  if (city) tries.push(`${name}, ${city}`);
  tries.push(name);
  for (const q of [...new Set(tries)]) {
    try {
      const hits = await search(q, { near, within });
      const best = hits.find((h) => h.isFood) || (q === address || within ? hits[0] : null);
      if (best) return best;
    } catch { /* geocoder hiccup: try the next phrasing */ }
  }
  return null;
}

/** The neighborhood and city around a point (not its street address: the point may be approximate). */
export async function around(lat, lng) {
  const p = new URLSearchParams({ lat: String(lat), lon: String(lng), format: 'jsonv2', zoom: '14', addressdetails: '1' });
  try {
    const s = shape(await throttled(`https://nominatim.openstreetmap.org/reverse?${p}`));
    return { neighborhood: s.neighborhood, city: s.city };
  } catch { return {}; }
}

// Google's id for a place starts with a 64-bit number that encodes roughly where it is
// (an S2 cell: a square on a grid that covers the globe). This turns that number into a point.
function cellPoint(id) {
  const face = Number(id >> 61n);
  if (id <= 0n || id >> 64n || face > 5) return null;
  const IJ = [[0, 1, 3, 2], [0, 2, 3, 1], [3, 2, 0, 1], [3, 1, 0, 2]];
  const TURN = [1, 0, 0, 3];
  let [i, j, o] = [0, 0, face & 1];
  for (let k = 29; k >= 0; k -= 1) {
    const bits = Number((id >> BigInt(2 * k + 1)) & 3n);
    i = i * 2 + (IJ[o][bits] >> 1);
    j = j * 2 + (IJ[o][bits] & 1);
    o ^= TURN[bits];
  }
  const uv = (n) => { const s = (n + 0.5) / 2 ** 30; return s >= 0.5 ? (4 * s * s - 1) / 3 : (1 - 4 * (1 - s) * (1 - s)) / 3; };
  const [u, v] = [uv(i), uv(j)];
  const [x, y, z] = [[1, u, v], [-u, 1, v], [-u, -v, 1], [-1, -v, -u], [v, -1, -u], [v, u, -1]][face];
  const [lat, lng] = [Math.atan2(z, Math.hypot(x, y)) * 180 / Math.PI, Math.atan2(y, x) * 180 / Math.PI];
  return Number.isFinite(lat) && Number.isFinite(lng) ? { lat, lng } : null;
}

/**
 * Roughly where a Google Maps link points, read from the link itself (nothing is fetched).
 * Usually within a few hundred yards; good for telling which city, not for the exact door.
 * Handles ".../data=!4m2!3m1!1s0x89c2…:0x…", "?ftid=0x89c2…:0x…" and "place_id=ChIJ…" links.
 */
export function pointInLink(url) {
  const s = String(url || '');
  try {
    const hex = s.match(/(?:!1s|[?&]ftid=)(0x[0-9a-f]{1,16})(?::|%3A)0x/i);
    if (hex) return cellPoint(BigInt(hex[1]));
    const pid = s.match(/place_id(?:=|:|%3A)(ChIJ[\w-]{20,})/);
    if (pid) {
      const b = Buffer.from(pid[1], 'base64url');
      if (b.length >= 11 && b[0] === 0x0a && b[2] === 0x09) return cellPoint(b.readBigUInt64LE(3));
    }
  } catch { /* not a link we can read */ }
  return null;
}

export async function reverse(lat, lng) {
  const p = new URLSearchParams({ lat: String(lat), lon: String(lng), format: 'jsonv2', zoom: '14', addressdetails: '1' });
  try {
    const hit = await throttled(`https://nominatim.openstreetmap.org/reverse?${p}`);
    const s = shape(hit);
    return [s.neighborhood, s.city].filter(Boolean).join(', ') || s.label || null;
  } catch { return null; }
}
