// Data layer. Every row is scoped to a user_id so the app can grow from
// "just me" to many accounts without a schema change.
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const DB_PATH = process.env.WTE_DB || path.join(process.cwd(), 'data', 'where-to-eat.db');
fs.mkdirSync(path.dirname(DB_PATH), { recursive: true });

const db = new DatabaseSync(DB_PATH);
db.exec(`
  PRAGMA journal_mode = WAL;
  PRAGMA foreign_keys = ON;
  CREATE TABLE IF NOT EXISTS users (
    id TEXT PRIMARY KEY,
    name TEXT,
    settings TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS restaurants (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    name TEXT NOT NULL,
    name_key TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'want',      -- want | been | suggested | dismissed
    cuisine TEXT, neighborhood TEXT, address TEXT, city TEXT,
    lat REAL, lng REAL,
    price_level INTEGER,                      -- 1..4
    price_note TEXT,                          -- e.g. "$45-70 per person"
    interest INTEGER NOT NULL DEFAULT 3,      -- 1..5 how much I want to go
    my_rating INTEGER,                        -- 1..5 once visited
    would_return INTEGER NOT NULL DEFAULT 1,
    last_visited TEXT,
    notes TEXT,
    summary TEXT,
    buzz INTEGER, buzz_note TEXT,             -- 0..100 how talked-about right now
    demand INTEGER, reservation_note TEXT,    -- 1..5 how hard to get a table
    booking_platform TEXT, booking_url TEXT, website TEXT,
    enriched_at TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now')),
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE INDEX IF NOT EXISTS idx_rest_user ON restaurants(user_id, name_key);
  CREATE TABLE IF NOT EXISTS sources (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    restaurant_id INTEGER NOT NULL REFERENCES restaurants(id) ON DELETE CASCADE,
    kind TEXT NOT NULL,                       -- instagram | tiktok | article | note | trend | manual
    url TEXT, title TEXT,
    created_at TEXT NOT NULL DEFAULT (datetime('now'))
  );
  CREATE TABLE IF NOT EXISTS login_codes (
    email TEXT PRIMARY KEY,
    code_hash TEXT NOT NULL,
    expires_at INTEGER NOT NULL,
    tries INTEGER NOT NULL DEFAULT 0
  );
`);

export const DEFAULT_SETTINGS = {
  locationLabel: '', lat: null, lng: null,
  travel: 5, units: 'mi', maxPrice: 3, partySize: 2,
};

const FIELDS = [
  'name', 'status', 'cuisine', 'neighborhood', 'address', 'city', 'lat', 'lng',
  'price_level', 'price_note', 'interest', 'my_rating', 'would_return', 'last_visited',
  'notes', 'summary', 'buzz', 'buzz_note', 'demand', 'reservation_note',
  'booking_platform', 'booking_url', 'website', 'enriched_at',
];
// Fields that describe the place itself (safe to fill in from research).
const FACT_FIELDS = [
  'cuisine', 'neighborhood', 'address', 'city', 'lat', 'lng', 'price_level', 'price_note',
  'summary', 'buzz', 'buzz_note', 'demand', 'reservation_note',
  'booking_platform', 'booking_url', 'website',
];

export const nameKey = (name) =>
  String(name || '').toLowerCase().normalize('NFKD').replace(/[̀-ͯ]/g, '')
    .replace(/\b(the|restaurant|ristorante|cafe|bar|kitchen|nyc)\b/g, ' ')
    .replace(/[^a-z0-9]+/g, '') || String(name || '').toLowerCase().trim();

const clampInt = (v, lo, hi) => {
  if (v === null || v === undefined || v === '') return null;
  const n = Math.round(Number(v));
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : null;
};
const num = (v) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? null : Number(v));
const str = (v, max = 2000) => (v === null || v === undefined ? null : String(v).trim().slice(0, max) || null);
const httpUrl = (v) => { const s = str(v, 1000); return s && /^https?:\/\//i.test(s) ? s : null; };

// Normalise anything coming from the browser or from AI research.
function clean(input) {
  const out = {};
  for (const k of FIELDS) {
    if (!(k in input)) continue;
    const v = input[k];
    switch (k) {
      case 'status': out[k] = ['want', 'been', 'suggested', 'dismissed'].includes(v) ? v : 'want'; break;
      case 'lat': { const n = num(v); out[k] = n !== null && Math.abs(n) <= 90 ? n : null; break; }
      case 'lng': { const n = num(v); out[k] = n !== null && Math.abs(n) <= 180 ? n : null; break; }
      case 'price_level': out[k] = clampInt(v, 1, 4); break;
      case 'interest': out[k] = clampInt(v, 1, 5) ?? 3; break;
      case 'my_rating': out[k] = clampInt(v, 1, 5); break;
      case 'demand': out[k] = clampInt(v, 1, 5); break;
      case 'buzz': out[k] = clampInt(v, 0, 100); break;
      case 'would_return': out[k] = v === false || v === 0 || v === '0' ? 0 : 1; break;
      case 'booking_url': case 'website': out[k] = httpUrl(v); break;
      case 'name': out[k] = str(v, 200); break;
      default: out[k] = str(v);
    }
  }
  return out;
}

export function ensureUser(id) {
  db.prepare('INSERT OR IGNORE INTO users (id, settings) VALUES (?, ?)').run(id, JSON.stringify(DEFAULT_SETTINGS));
}
export function getSettings(userId) {
  const row = db.prepare('SELECT settings FROM users WHERE id = ?').get(userId);
  return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.settings) : {}) };
}
export function saveSettings(userId, patch) {
  const cur = getSettings(userId);
  const next = { ...cur };
  if ('locationLabel' in patch) next.locationLabel = str(patch.locationLabel, 200) || '';
  if ('lat' in patch) next.lat = num(patch.lat);
  if ('lng' in patch) next.lng = num(patch.lng);
  if ('travel' in patch) next.travel = Math.min(100, Math.max(0.5, num(patch.travel) ?? cur.travel));
  if ('units' in patch) next.units = patch.units === 'km' ? 'km' : 'mi';
  if ('maxPrice' in patch) next.maxPrice = clampInt(patch.maxPrice, 1, 4) ?? cur.maxPrice;
  if ('partySize' in patch) next.partySize = clampInt(patch.partySize, 1, 20) ?? cur.partySize;
  db.prepare('UPDATE users SET settings = ? WHERE id = ?').run(JSON.stringify(next), userId);
  return next;
}

export function listRestaurants(userId) {
  const rows = db.prepare('SELECT * FROM restaurants WHERE user_id = ? ORDER BY created_at DESC').all(userId);
  const srcs = db.prepare(
    'SELECT s.* FROM sources s JOIN restaurants r ON r.id = s.restaurant_id WHERE r.user_id = ? ORDER BY s.created_at'
  ).all(userId);
  const byId = new Map(rows.map((r) => [r.id, { ...r, sources: [] }]));
  for (const s of srcs) byId.get(s.restaurant_id)?.sources.push(s);
  return [...byId.values()];
}
export function getRestaurant(userId, id) {
  const r = db.prepare('SELECT * FROM restaurants WHERE user_id = ? AND id = ?').get(userId, id);
  if (!r) return null;
  r.sources = db.prepare('SELECT * FROM sources WHERE restaurant_id = ? ORDER BY created_at').all(id);
  return r;
}

export function addSource(restaurantId, src) {
  if (!src) return;
  const url = httpUrl(src.url);
  if (url && db.prepare('SELECT 1 FROM sources WHERE restaurant_id = ? AND url = ?').get(restaurantId, url)) return;
  db.prepare('INSERT INTO sources (restaurant_id, kind, url, title) VALUES (?, ?, ?, ?)')
    .run(restaurantId, str(src.kind, 30) || 'note', url, str(src.title, 300));
}

export function updateRestaurant(userId, id, patch) {
  const c = clean(patch);
  if ('name' in c && !c.name) delete c.name;
  if (c.name) c.name_key = nameKey(c.name);
  const keys = Object.keys(c);
  if (keys.length) {
    db.prepare(`UPDATE restaurants SET ${keys.map((k) => `${k} = ?`).join(', ')}, updated_at = datetime('now') WHERE user_id = ? AND id = ?`)
      .run(...keys.map((k) => c[k]), userId, id);
  }
  return getRestaurant(userId, id);
}

/**
 * Insert a restaurant, or merge into an existing one with the same name.
 * `fromUser` = the user explicitly saved it (vs. a trend suggestion), which
 * promotes suggested/dismissed entries onto the to-try list.
 */
export function upsertRestaurant(userId, data, source, { fromUser = true } = {}) {
  const c = clean(data);
  if (!c.name) return null;
  const key = nameKey(c.name);
  const existing = db.prepare('SELECT * FROM restaurants WHERE user_id = ? AND name_key = ?').get(userId, key);
  if (existing) {
    const patch = {};
    for (const k of FACT_FIELDS) {
      if (c[k] !== null && c[k] !== undefined && (existing[k] === null || c.enriched_at)) patch[k] = c[k];
    }
    if (c.enriched_at) patch.enriched_at = c.enriched_at;
    if (fromUser && ['suggested', 'dismissed'].includes(existing.status)) patch.status = 'want';
    if (c.notes && !existing.notes) patch.notes = c.notes;
    updateRestaurant(userId, existing.id, patch);
    addSource(existing.id, source);
    return { restaurant: getRestaurant(userId, existing.id), created: false };
  }
  const row = { interest: 3, would_return: 1, status: 'want', ...c, name_key: key, user_id: userId };
  const keys = Object.keys(row);
  const info = db.prepare(`INSERT INTO restaurants (${keys.join(', ')}) VALUES (${keys.map(() => '?').join(', ')})`)
    .run(...keys.map((k) => row[k]));
  const id = Number(info.lastInsertRowid);
  addSource(id, source);
  return { restaurant: getRestaurant(userId, id), created: true };
}

export function deleteRestaurant(userId, id) {
  return db.prepare('DELETE FROM restaurants WHERE user_id = ? AND id = ?').run(userId, id).changes > 0;
}

// --- Guests ------------------------------------------------------------------
/**
 * Give a guest their own copy of someone's list: the facts about each place and
 * which tab it is on. Notes, ratings, visit dates and saved links stay private.
 */
export function copyListForGuest(fromUserId, guestId) {
  const rows = db.prepare("SELECT * FROM restaurants WHERE user_id = ? AND status IN ('want', 'been') ORDER BY created_at").all(fromUserId);
  for (const r of rows) {
    const row = { name: r.name, status: r.status, enriched_at: r.enriched_at };
    for (const k of FACT_FIELDS) row[k] = r[k];
    upsertRestaurant(guestId, row, null, { fromUser: false });
  }
  return rows.length;
}
export const countRestaurants = (userId) => db.prepare('SELECT COUNT(*) AS n FROM restaurants WHERE user_id = ?').get(userId).n;
/** Remove guest lists older than a week. */
export function clearOldGuests(days = 7) {
  return db.prepare("DELETE FROM users WHERE id LIKE 'guest:%' AND id NOT LIKE '%@%' AND created_at < datetime('now', ?)").run(`-${days} days`).changes;
}

// --- Sign-in codes -------------------------------------------------------------
export function saveLoginCode(email, hash, expiresAt) {
  db.prepare('INSERT OR REPLACE INTO login_codes (email, code_hash, expires_at, tries) VALUES (?, ?, ?, 0)').run(email, hash, expiresAt);
}
export const getLoginCode = (email) => db.prepare('SELECT * FROM login_codes WHERE email = ?').get(email) || null;
export const bumpLoginTries = (email) => { db.prepare('UPDATE login_codes SET tries = tries + 1 WHERE email = ?').run(email); };
export const clearLoginCode = (email) => { db.prepare('DELETE FROM login_codes WHERE email = ?').run(email); };

// --- Backup / restore ----------------------------------------------------------
export const exportData = (userId) => ({ exported_at: new Date().toISOString(), settings: getSettings(userId), restaurants: listRestaurants(userId) });

/** Add a backup's restaurants to a user's list. Places already on the list are left as they are. */
export function importData(userId, data) {
  ensureUser(userId);
  let added = 0;
  for (const r of Array.isArray(data?.restaurants) ? data.restaurants.slice(0, 5000) : []) {
    if (!r?.name || db.prepare('SELECT 1 FROM restaurants WHERE user_id = ? AND name_key = ?').get(userId, nameKey(r.name))) continue;
    const out = upsertRestaurant(userId, r, null, { fromUser: false });
    if (!out) continue;
    for (const src of Array.isArray(r.sources) ? r.sources.slice(0, 50) : []) addSource(out.restaurant.id, src);
    added += 1;
  }
  if (data?.settings && !getSettings(userId).locationLabel) saveSettings(userId, data.settings);
  return added;
}
