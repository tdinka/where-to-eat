# Where to Eat

A ranked list of restaurants to try and go back to. See README.md for how it works.

## Stack
- Node (>=24), Express 5, built-in `node:sqlite`; no build step. Frontend is plain JS in `public/` (DOM built with `h()`, text only, never innerHTML).
- Different from Tsega's other apps (Next.js + Postgres + Prisma): here the data is one SQLite file.
- Sign-in: emailed 6-digit codes via Resend, signed cookie (`lib/auth.js`). On when `SESSION_SECRET` is set; off on the local computer (single user `me`). Each signed-in email has its own list (`user_id` = email).
- Guest access: on when `GUEST_LOCATION` is set (Railway has it set to Tsega's zip). `POST /api/auth/guest` makes a `guest:<random>` user with a copy of the owner's list (first `ALLOWED_EMAILS` address; facts only). Limits live in `server.js` (`guestLimit`); guest lists are deleted after 7 days.
- Map tab: Leaflet from `node_modules` (served at `/vendor/leaflet`) code is `drawMap` in `public/app.js`. Map pictures come from Mapbox (Streets style greyed out with CSS, via its Static Tiles API) when `MAPBOX_TOKEN` (a public `pk.` token) is set; otherwise OpenStreetMap, greyed out with CSS.
- Google Maps import: Takeout files are parsed in the browser (`openImport` in `public/app.js`) and sent to `POST /api/import-places` (`importPlaces` in `lib/ingest.js`; max 500 places, AI research for the first 30). Also reads `.kml`/`.kmz` from Google My Maps or Earth (`placesFromKml`, `kmlFromKmz`). Places with no coordinates in the file get a rough pin read from their Google Maps link (`pointInLink` in `lib/geo.js`, no fetch), then a lookup by name within about 2 miles of it, so lists from other cities land in the right city. Not yet tried with a real Takeout export or a real My Maps file.
- Settings has "Look them all up": `POST /api/enrich-all` researches every place never looked up (`enrichAll` in `lib/ingest.js`, 200 a run, three at a time; `POST /api/enrich-all/stop` clears the ones still waiting). On the hosted site only the owner (first `ALLOWED_EMAILS` address) can use it.
- AI research (`lib/ai.js`) is optional and needs `ANTHROPIC_API_KEY`; it has not yet been run against the real API.

## Hosting (Railway project "where-to-eat", set up Dec 2026)
- Repo: GitHub `tdinka/where-to-eat` (public). Pushing to `main` deploys automatically.
- Live at https://where-to-eat-production.up.railway.app; custom address eat.tsegadinka.com (DNS at Squarespace: CNAME `eat` + TXT `_railway-verify.eat`).
- One service, `where-to-eat`, with a volume mounted at `/data`; the database is `/data/where-to-eat.db` (`WTE_DB`). There is no Postgres.
- Variables: `SESSION_SECRET`, `ALLOWED_EMAILS` (comma list, `*` = anyone), `WTE_DB`, `PORT=8080`, `EMAIL_FROM`, `RESEND_API_KEY`, optional `ANTHROPIC_API_KEY`, optional `GUEST_LOCATION`, optional `MAPBOX_TOKEN`.
- The server refuses to start on Railway without `SESSION_SECRET`.
- Settings has "Download a backup" and "Restore from a backup" (`/api/export`, `/api/import`); restore only adds places that aren't already on the list.

## Rules
- Never test against real data. Locally, port 4173 uses `data/where-to-eat.db` (Tsega's own list). For sample data run a second server: `WTE_DB=<temp file> PORT=<other port> node server.js`.
- Before any commit or push, say which files are included and the message. Never force-push.
- Explain steps in plain language; say clearly when Tsega needs to do something themselves (Squarespace DNS, Resend, pasting keys into Railway).
