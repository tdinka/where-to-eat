import express from 'express';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
if (fs.existsSync(path.join(here, '.env'))) process.loadEnvFile(path.join(here, '.env'));

const db = await import('./lib/db.js');
const geo = await import('./lib/geo.js');
const ai = await import('./lib/ai.js');
const work = await import('./lib/ingest.js');
const auth = await import('./lib/auth.js');

// Never run on the public internet without sign-in.
if (process.env.RAILWAY_ENVIRONMENT && !auth.authOn()) {
  console.error('SESSION_SECRET is not set. Refusing to start without sign-in.');
  process.exit(1);
}

const app = express();
app.set('trust proxy', 1); // behind Railway's proxy: lets us see https and the visitor's address
app.use(express.json({ limit: '2mb' }));
app.get('/healthz', (_req, res) => res.json({ ok: true }));

// --- Sign-in -----------------------------------------------------------------
app.get('/api/session', (req, res) => {
  const id = auth.sessionEmail(req);
  res.json({ auth: auth.authOn(), email: auth.isGuest(id) ? null : id, guest: auth.isGuest(id), guestAccess: auth.guestOn() });
});
app.post('/api/auth/request-code', async (req, res) => {
  const out = await auth.requestCode(req);
  res.status(out.status).json(out.error ? { error: out.error } : { ok: true });
});
app.post('/api/auth/verify', (req, res) => {
  const out = auth.verifyCode(req, res);
  res.status(out.status).json(out.error ? { error: out.error } : { ok: true, email: out.email });
});

// Guest access: a private copy of the owner's list, set to GUEST_LOCATION, cleared after a week.
let guestSpot; // GUEST_LOCATION looked up on the map once
async function guestSettings() {
  const label = (process.env.GUEST_LOCATION || '').trim();
  if (!guestSpot) {
    try { const hit = await geo.geocodePlace(label); if (hit) guestSpot = { lat: hit.lat, lng: hit.lng }; } catch { /* guests can set it themselves */ }
  }
  return guestSpot ? { locationLabel: label, ...guestSpot } : {};
}
app.post('/api/auth/guest', async (req, res) => {
  const out = auth.startGuest(req, res);
  if (out.error) return res.status(out.status).json({ error: out.error });
  db.ensureUser(out.id);
  const owner = auth.ownerEmail();
  db.saveSettings(out.id, await guestSettings());
  if (owner) db.copyListForGuest(owner, out.id);
  res.json({ ok: true });
});
const sweepGuests = () => { try { db.clearOldGuests(); } catch (err) { console.error('[guests]', err.message); } };
sweepGuests();
setInterval(sweepGuests, 6 * 60 * 60 * 1000).unref();

// Guests use the owner's AI key, so they get a small allowance.
const GUEST_LOOKUPS = 5;        // per guest
const GUEST_LOOKUPS_DAY = 40;   // all guests together, per day
const GUEST_PLACES = 60;        // most places on one guest list
const guestUse = new Map();
let guestDay = { day: '', n: 0 };
function guestLimit(req, res, next) {
  if (!req.guest) return next();
  const day = new Date().toISOString().slice(0, 10);
  if (guestDay.day !== day) { guestDay = { day, n: 0 }; guestUse.clear(); }
  const used = guestUse.get(req.userId) || 0;
  if (used >= GUEST_LOOKUPS) return res.status(429).json({ error: `Guest access includes ${GUEST_LOOKUPS} lookups a day, and you've used them. Everything already on the list still works.` });
  if (guestDay.n >= GUEST_LOOKUPS_DAY) return res.status(429).json({ error: 'Guest lookups are used up for today. Everything already on the list still works.' });
  if (db.countRestaurants(req.userId) >= GUEST_PLACES) return res.status(429).json({ error: 'This guest list is full. Remove a place to add another.' });
  guestUse.set(req.userId, used + 1); guestDay.n += 1;
  next();
}

app.post('/api/auth/signout', (req, res) => { auth.signOut(req, res); res.json({ ok: true }); });

// --- Who is asking -----------------------------------------------------------
// Everything below is scoped by req.userId: the signed-in email, or the single
// local user "me" when sign-in is off (your own computer).
app.use('/api', (req, res, next) => {
  req.userId = auth.authOn() ? auth.sessionEmail(req) : 'me';
  if (!req.userId) return res.status(401).json({ error: 'Please sign in.' });
  req.guest = auth.isGuest(req.userId);
  db.ensureUser(req.userId);
  next();
});

// --- Background jobs (AI research takes 20-90s) ------------------------------
const jobs = new Map();
let jobSeq = 0;
function startJob(userId, label, fn) {
  const id = String(++jobSeq);
  const job = { id, userId, label, status: 'running', progress: label, message: null, ok: null };
  jobs.set(id, job);
  fn((p) => { job.progress = p; })
    .then((out) => { job.status = 'done'; job.ok = out.ok !== false; job.message = out.message; })
    .catch((err) => { job.status = 'done'; job.ok = false; job.message = err.message || 'Something went wrong.'; console.error(`[job ${label}]`, err); })
    .finally(() => setTimeout(() => jobs.delete(id), 10 * 60 * 1000));
  return job;
}
const publicJob = ({ id, label, status, progress, message, ok }) => ({ id, label, status, progress, message, ok });

// --- API ---------------------------------------------------------------------
const api = express.Router();

api.get('/state', (req, res) => {
  res.json({
    settings: db.getSettings(req.userId),
    restaurants: db.listRestaurants(req.userId).map((r) => (work.researching.has(r.id) ? { ...r, researching: true } : r)),
    ai: ai.aiEnabled(),
    importResearch: work.IMPORT_RESEARCH,
    bulkLookup: ai.aiEnabled() && canBulk(req), // may this account look up every place at once
    // Only public (pk.) tokens are ever sent to the page.
    mapboxToken: /^pk\./.test(process.env.MAPBOX_TOKEN || '') ? process.env.MAPBOX_TOKEN : null,
    email: auth.authOn() && !req.guest ? req.userId : null,
    guest: req.guest,
    jobs: [...jobs.values()].filter((j) => j.userId === req.userId && j.status === 'running').map(publicJob),
  });
});

api.put('/settings', async (req, res) => {
  const patch = { ...req.body };
  try {
    if (patch.locationQuery) {
      const hit = await geo.geocodePlace(String(patch.locationQuery).slice(0, 200));
      if (!hit) return res.status(422).json({ error: `Couldn't find "${patch.locationQuery}". Try a neighborhood, city, or zip code.` });
      patch.lat = hit.lat; patch.lng = hit.lng;
      patch.locationLabel = String(patch.locationQuery).trim();
    } else if (patch.useCoords && patch.lat != null && patch.lng != null) {
      patch.locationLabel = (await geo.reverse(patch.lat, patch.lng)) || 'Current location';
    }
  } catch {
    return res.status(502).json({ error: 'The map lookup is unavailable right now. Try again shortly.' });
  }
  res.json({ settings: db.saveSettings(req.userId, patch) });
});

api.post('/ingest', guestLimit, (req, res) => {
  const input = String(req.body?.input || '').trim().slice(0, 8000);
  if (!input) return res.status(400).json({ error: 'Paste a link, a caption, or a restaurant name.' });
  const job = startJob(req.userId, 'Adding…', (progress) => work.ingest(req.userId, input, progress, req.guest ? { maxPlaces: 3 } : {}));
  res.status(202).json({ job: publicJob(job) });
});

api.post('/discover', guestLimit, (req, res) => {
  const job = startJob(req.userId, 'Scouting trends…', (progress) => work.discover(req.userId, progress));
  res.status(202).json({ job: publicJob(job) });
});

api.post('/restaurants/:id/enrich', guestLimit, (req, res) => {
  const id = Number(req.params.id);
  if (!db.getRestaurant(req.userId, id)) return res.status(404).json({ error: 'Not found' });
  const job = startJob(req.userId, 'Refreshing…', (progress) => work.enrich(req.userId, id, progress));
  res.status(202).json({ job: publicJob(job) });
});

// Look up every place that has never been researched. One AI lookup per place, so on the
// hosted site only the owner may start it; everyone else looks places up one at a time.
const canBulk = (req) => !auth.authOn() || (!req.guest && req.userId === auth.ownerEmail());
api.post('/enrich-all', (req, res) => {
  if (!canBulk(req)) return res.status(403).json({ error: 'Only the owner of this site can look up every place at once. Open a place and tap “Refresh info” instead.' });
  try { res.json(work.enrichAll(req.userId)); } catch (err) { res.status(400).json({ error: err.message }); }
});
api.post('/enrich-all/stop', (req, res) => res.json(work.stopResearch(req.userId)));

api.get('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.userId !== req.userId) return res.status(404).json({ error: 'Not found' });
  res.json({ job: publicJob(job) });
});

api.get('/export', (req, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="where-to-eat-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(db.exportData(req.userId));
});

api.post('/import', (req, res) => {
  if (req.guest) return res.status(403).json({ error: 'Restoring a backup needs an account.' });
  if (!Array.isArray(req.body?.restaurants)) return res.status(400).json({ error: 'That file isn\'t a Where to Eat backup.' });
  res.json({ added: db.importData(req.userId, req.body) });
});

// Places exported from Google Maps (parsed in the browser from the Takeout files).
api.post('/import-places', (req, res) => {
  if (req.guest) return res.status(403).json({ error: 'Importing from Google Maps needs an account.' });
  if (!Array.isArray(req.body?.places) || !req.body.places.length) return res.status(400).json({ error: 'No places found in that file.' });
  res.json(work.importPlaces(req.userId, req.body.places, { research: req.body.research === true }));
});

api.patch('/restaurants/:id', (req, res) => {
  const id = Number(req.params.id);
  const before = db.getRestaurant(req.userId, id);
  if (!before) return res.status(404).json({ error: 'Not found' });
  const patch = { ...req.body };
  if (patch.status === 'been' && before.status !== 'been' && !patch.last_visited) patch.last_visited = new Date().toISOString().slice(0, 10);
  res.json({ restaurant: db.updateRestaurant(req.userId, id, patch) });
});

api.delete('/restaurants/:id', (req, res) => {
  res.json({ ok: db.deleteRestaurant(req.userId, Number(req.params.id)) });
});

app.use('/api', api);
app.use('/vendor/leaflet', express.static(path.join(here, 'node_modules', 'leaflet', 'dist'), { maxAge: '7d' })); // the map library
app.use(express.static(path.join(here, 'public'), { extensions: ['html'] }));
app.use((err, _req, res, _next) => {
  console.error(err);
  res.status(500).json({ error: 'Something went wrong.' });
});

const PORT = Number(process.env.PORT) || 4173;
app.listen(PORT, () => {
  console.log(`Where to Eat → http://localhost:${PORT}`);
  console.log(auth.authOn() ? 'Sign-in: on' : 'Sign-in: off (single local user)');
  console.log(ai.aiEnabled() ? 'AI research: on' : 'AI research: off (add ANTHROPIC_API_KEY to .env to enable link reading, pricing/booking research and trend discovery)');
});
