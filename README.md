# Where to Eat

A ranked list of restaurants you want to try and ones worth going back to.
Paste a link (Instagram, TikTok, an article) or just a name; the app works out
the restaurant, where it is, what it costs, and how hard it is to get a table,
then ranks everything against your location and preferences.

## Run it

```bash
npm install
npm start
```

Open http://localhost:4173. Your data lives in `data/where-to-eat.db`.

## Turn on AI research

Without a key the app still works: names and restaurant-site links are located
on the map, and you fill in price and booking details yourself.

With a key, Claude reads whatever you share, identifies every restaurant in it,
and looks up price, booking difficulty, the reservation platform, and current
buzz on the web. It also powers the **Discover** tab (what's trending near you).

```bash
cp .env.example .env   # then paste your key after ANTHROPIC_API_KEY=
npm start
```

Web search must be enabled for your organisation in the Claude Console. Each
link or refresh costs a few cents; trend scouting a little more. The model is
`claude-opus-5-5` by default (`WTE_MODEL` to change). Requests opt into
Anthropic's server-side refusal fallback.

## How ranking works

Every restaurant gets a match score out of 10; open one and tap "Why it scores"
to see the breakdown.

| List | What counts |
|---|---|
| To try | how much you want it 40%, distance 22%, buzz 20%, budget fit 10%, times you saved it 8% |
| Go back | your rating 45%, distance 25%, time since last visit 20%, budget fit 10% |
| Discover | buzz 50%, distance 30%, budget fit 20% |

Sort options: Best match, Easy tonight (close and easy to get into), Nearest,
Price, Hardest to book, Recently added.

## Saving from your phone

- Copy the link from Instagram / your browser's share sheet and paste it in.
- Android: install the app (browser menu → Add to Home screen) and it appears
  in the system share menu.
- Any link of the form `/?url=<link>` saves that link (handy for an iOS
  Shortcut or the bookmarklet shown in settings).

To use it from your phone it needs to be reachable there: run it on a machine
on your network, or deploy it (any Node host with a persistent disk).

## Known limits

- **Reservation availability is researched, not live.** Resy, OpenTable and
  Tock have no public availability API, so the app reports how hard a table is
  to get plus booking tips, and links you straight to the booking page.
- Instagram and TikTok usually block automated reading. With AI on, Claude
  works from whatever is readable plus web search; if it can't tell, it asks
  you to paste the caption or the name.
- Map lookups use OpenStreetMap's free geocoder (1 request/second).

## Hosting

Runs on Railway from this GitHub repo; pushing to `main` deploys.

- Data is a SQLite file on a Railway volume mounted at `/data` (`WTE_DB=/data/where-to-eat.db`).
- Sign-in is by emailed 6-digit code (no passwords). It turns on when
  `SESSION_SECRET` is set; on your own computer it stays off.
- Variables on the Railway service: `SESSION_SECRET`, `ALLOWED_EMAILS`,
  `WTE_DB`, `RESEND_API_KEY`, `EMAIL_FROM`, and optionally `ANTHROPIC_API_KEY`.
- Settings → "Download a backup" saves your list as a file; "Restore from a
  backup" adds its places to whichever account you're signed in to.

## Map and Google Maps import

- **Map tab**: every saved place as a pin (filled = to try, outlined = been
  there, number = match score). Tap a pin for a short card, then "Details".
  Uses Leaflet (served from `node_modules`) with OpenStreetMap tiles, or Mapbox's
  Streets style (greyed out) when `MAPBOX_TOKEN` (a public `pk.` token) is set.
- **Import from Google Maps** (in settings): export your saved lists at
  takeout.google.com ("Saved", plus "Maps (your places)" for starred places),
  unzip, and choose the list `.csv` files or `Saved Places.json`. You pick which
  places to add; they are placed on the map in the background, and the first 30
  can get AI research. A `.kml` or `.kmz` file from Google My Maps or Google
  Earth works too. Not available to guests.

## Opening it to other people

Each signed-in email already gets its own separate list.

**Guest access.** Set `GUEST_LOCATION` (a zip code or place) and the sign-in
screen gains a "Try it as a guest" button; a link ending in `/?guest` goes
straight in. Each guest gets a private copy of the owner's list (the first
`ALLOWED_EMAILS` address): the facts about each place only, never notes,
ratings, visit dates or saved links. Guests get 5 AI lookups a day (40 across
all guests), can't restore backups, and their copy is deleted after a week.
Remove the variable to turn guest access off.

- Add addresses to `ALLOWED_EMAILS` (comma-separated), or set it to `*` to let
  anyone sign up.
- Before real traffic: add per-user limits on `/api/ingest` and
  `/api/discover` (each call spends API credit), swap the free geocoder
  (`lib/geo.js`) for a paid Places API, and move SQLite (`lib/db.js`) to
  Postgres and the in-memory jobs (`server.js`) to a queue if you ever run
  more than one instance.

## Layout

```
server.js        routes, jobs, identity seam
lib/db.js        schema + queries
lib/ingest.js    link reading, extraction, dedupe
lib/ai.js        Claude research (web search + fetch)
lib/geo.js       geocoding
public/          the app (no build step)
```
