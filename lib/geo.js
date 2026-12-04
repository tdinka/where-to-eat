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

async function search(q, { near, limit = 5 } = {}) {
  const p = new URLSearchParams({ q, format: 'jsonv2', addressdetails: '1', extratags: '1', limit: String(limit) });
  if (near?.lat != null && near?.lng != null) {
    const d = 0.6; // ~40 mile box used as a soft bias, not a hard filter
    p.set('viewbox', `${near.lng - d},${near.lat + d},${near.lng + d},${near.lat - d}`);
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

/** Find a specific restaurant by name (optionally with an address / city hint). */
export async function findRestaurant(name, { address, city, near } = {}) {
  const tries = [];
  if (address) tries.push(address.includes(name) ? address : `${name}, ${address}`, address);
  if (city) tries.push(`${name}, ${city}`);
  tries.push(name);
  for (const q of [...new Set(tries)]) {
    try {
      const hits = await search(q, { near });
      const best = hits.find((h) => h.isFood) || (q === address ? hits[0] : null);
      if (best) return best;
    } catch { /* geocoder hiccup: try the next phrasing */ }
  }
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
