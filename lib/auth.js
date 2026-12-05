// Sign-in by emailed 6-digit code, with a signed session cookie. Turned on by
// setting SESSION_SECRET (always set in production). Without it the app runs
// as a single local user, which is what you want on your own computer.
import crypto from 'node:crypto';
import * as db from './db.js';

const SECRET = process.env.SESSION_SECRET || '';
const COOKIE = 'wte_s';
const SESSION_DAYS = 90;
const CODE_MINUTES = 10;
const MAX_TRIES = 5;
const GUEST_DAYS = 7;

export const authOn = () => Boolean(SECRET);

// ALLOWED_EMAILS: comma-separated list of who may sign in. "*" lets anyone in.
const allowed = () => (process.env.ALLOWED_EMAILS || '').split(',').map((s) => s.trim().toLowerCase()).filter(Boolean);
export const isAllowed = (email) => { const a = allowed(); return a.includes('*') || a.includes(email); };

// Guest access: anyone can try the app on a private copy of the owner's list,
// with no account. On when GUEST_LOCATION (a zip code or place) is set.
export const guestOn = () => authOn() && Boolean((process.env.GUEST_LOCATION || '').trim());
export const isGuest = (id) => typeof id === 'string' && id.startsWith('guest:') && !id.includes('@');
/** The list guests get a copy of: the first address in ALLOWED_EMAILS. */
export const ownerEmail = () => allowed().find((e) => e.includes('@')) || null;

export function normEmail(v) {
  const s = String(v || '').trim().toLowerCase();
  return s.length <= 200 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(s) ? s : null;
}

const sign = (v) => crypto.createHmac('sha256', SECRET).update(v).digest('base64url');
const same = (a, b) => a.length === b.length && crypto.timingSafeEqual(Buffer.from(a), Buffer.from(b));

function makeSession(email, days = SESSION_DAYS) {
  const body = Buffer.from(JSON.stringify({ e: email, x: Date.now() + days * 864e5 })).toString('base64url');
  return `${body}.${sign(body)}`;
}
function readSession(token) {
  const [body, mac] = String(token || '').split('.');
  if (!body || !mac || !same(mac, sign(body))) return null;
  try {
    const { e, x } = JSON.parse(Buffer.from(body, 'base64url').toString());
    return x > Date.now() && (isGuest(e) ? guestOn() : isAllowed(e)) ? e : null;
  } catch { return null; }
}

const cookieOf = (req) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === COOKIE)?.[1];
export const sessionEmail = (req) => (authOn() ? readSession(cookieOf(req)) : null);

function setCookie(req, res, value, maxAge) {
  const secure = req.secure ? '; Secure' : '';
  res.setHeader('Set-Cookie', `${COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secure}`);
}
export const signOut = (req, res) => setCookie(req, res, '', 0);

// Simple in-memory limits so the code email can't be used to spam someone.
const hits = new Map();
function limited(key, max, minutes) {
  const now = Date.now();
  const recent = (hits.get(key) || []).filter((t) => now - t < minutes * 60000);
  if (recent.length >= max) { hits.set(key, recent); return true; }
  recent.push(now); hits.set(key, recent);
  if (hits.size > 5000) hits.clear();
  return false;
}

/** Start a guest session. Returns the new guest id, or an error. */
export function startGuest(req, res) {
  if (!guestOn()) return { status: 404, error: 'Guest access is off.' };
  if (limited(`guest:${req.ip}`, 6, 60 * 24)) return { status: 429, error: 'Too many guest sessions from here today. Try again tomorrow.' };
  const id = `guest:${crypto.randomBytes(12).toString('base64url')}`;
  setCookie(req, res, makeSession(id, GUEST_DAYS), GUEST_DAYS * 86400);
  return { status: 200, id };
}

async function sendCode(email, code) {
  const key = process.env.RESEND_API_KEY;
  if (!key) { console.log(`[sign-in] code for ${email}: ${code} (RESEND_API_KEY is not set, so it was not emailed)`); return; }
  const res = await fetch('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${key}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      from: process.env.EMAIL_FROM || 'Where to Eat <onboarding@resend.dev>',
      to: email,
      subject: `${code} is your Where to Eat sign-in code`,
      text: `Your sign-in code is ${code}\n\nIt works for ${CODE_MINUTES} minutes. If you didn't ask for it, you can ignore this email.`,
    }),
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) throw new Error(`Email service returned ${res.status}`);
}

/** Step 1: email a code. Always answers the same way, whether or not the address is allowed. */
export async function requestCode(req) {
  const email = normEmail(req.body?.email);
  if (!email) return { status: 400, error: 'Enter a valid email address.' };
  if (limited(`ip:${req.ip}`, 20, 15) || limited(`to:${email}`, 4, 15)) return { status: 429, error: 'Too many tries. Wait a few minutes and try again.' };
  if (isAllowed(email)) {
    const code = String(crypto.randomInt(0, 1e6)).padStart(6, '0');
    db.saveLoginCode(email, sign(`code:${email}:${code}`), Date.now() + CODE_MINUTES * 60000);
    try { await sendCode(email, code); } catch (err) { console.error('[sign-in]', err.message); return { status: 502, error: 'Couldn\'t send the email just now. Try again shortly.' }; }
  }
  return { status: 200 };
}

/** Step 2: check the code and start a session. */
export function verifyCode(req, res) {
  const email = normEmail(req.body?.email);
  const code = String(req.body?.code || '').replace(/\D/g, '');
  const bad = { status: 401, error: 'That code isn\'t right or has expired. Ask for a new one.' };
  if (!email || code.length !== 6) return bad;
  const row = db.getLoginCode(email);
  if (!row || row.expires_at < Date.now() || row.tries >= MAX_TRIES) return bad;
  if (!same(row.code_hash, sign(`code:${email}:${code}`))) { db.bumpLoginTries(email); return bad; }
  db.clearLoginCode(email);
  setCookie(req, res, makeSession(email), SESSION_DAYS * 86400);
  return { status: 200, email };
}
