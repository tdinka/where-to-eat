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
app.get('/api/session', (req, res) => res.json({ auth: auth.authOn(), email: auth.sessionEmail(req) }));
app.post('/api/auth/request-code', async (req, res) => {
  const out = await auth.requestCode(req);
  res.status(out.status).json(out.error ? { error: out.error } : { ok: true });
});
app.post('/api/auth/verify', (req, res) => {
  const out = auth.verifyCode(req, res);
  res.status(out.status).json(out.error ? { error: out.error } : { ok: true, email: out.email });
});
app.post('/api/auth/signout', (req, res) => { auth.signOut(req, res); res.json({ ok: true }); });

// One-off: load a backup into someone's list. Only works while IMPORT_TOKEN is set.
app.post('/api/admin/import', (req, res) => {
  const token = process.env.IMPORT_TOKEN;
  const email = auth.normEmail(req.body?.email);
  if (!token || token.length < 24 || req.get('authorization') !== `Bearer ${token}`) return res.status(404).json({ error: 'Not found' });
  if (!email) return res.status(400).json({ error: 'email required' });
  res.json({ added: db.importData(email, req.body.data) });
});

// --- Who is asking -----------------------------------------------------------
// Everything below is scoped by req.userId: the signed-in email, or the single
// local user "me" when sign-in is off (your own computer).
app.use('/api', (req, res, next) => {
  req.userId = auth.authOn() ? auth.sessionEmail(req) : 'me';
  if (!req.userId) return res.status(401).json({ error: 'Please sign in.' });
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
    restaurants: db.listRestaurants(req.userId),
    ai: ai.aiEnabled(),
    email: auth.authOn() ? req.userId : null,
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

api.post('/ingest', (req, res) => {
  const input = String(req.body?.input || '').trim().slice(0, 8000);
  if (!input) return res.status(400).json({ error: 'Paste a link, a caption, or a restaurant name.' });
  const job = startJob(req.userId, 'Adding…', (progress) => work.ingest(req.userId, input, progress));
  res.status(202).json({ job: publicJob(job) });
});

api.post('/discover', (req, res) => {
  const job = startJob(req.userId, 'Scouting trends…', (progress) => work.discover(req.userId, progress));
  res.status(202).json({ job: publicJob(job) });
});

api.post('/restaurants/:id/enrich', (req, res) => {
  const id = Number(req.params.id);
  if (!db.getRestaurant(req.userId, id)) return res.status(404).json({ error: 'Not found' });
  const job = startJob(req.userId, 'Refreshing…', (progress) => work.enrich(req.userId, id, progress));
  res.status(202).json({ job: publicJob(job) });
});

api.get('/jobs/:id', (req, res) => {
  const job = jobs.get(req.params.id);
  if (!job || job.userId !== req.userId) return res.status(404).json({ error: 'Not found' });
  res.json({ job: publicJob(job) });
});

api.get('/export', (req, res) => {
  res.setHeader('Content-Disposition', `attachment; filename="where-to-eat-backup-${new Date().toISOString().slice(0, 10)}.json"`);
  res.json(db.exportData(req.userId));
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
