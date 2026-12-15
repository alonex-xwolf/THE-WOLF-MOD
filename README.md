# THE WOLF MOD — Cloud Edition

Android-installable PWA dashboard + Cloudflare Worker scheduled poller + D1 database.

## Features in this source package
- Cloud Worker scheduled every minute (`* * * * *` UTC schedule; each invocation polls the configured WinGo history endpoint).
- D1 storage for live results and immutable predictions, plus settlement fields.
- BIG/SMALL predictions and two suggested digits using a transparent multi-signal heuristic.
- Adaptive weights for frequency, momentum, transition and streak signals, adjusted after each settled live prediction.
- WIN/LOSE counts for BIG/SMALL; JACKPOT is counted separately when the actual digit matches either suggested digit and can overlap a WIN or LOSE.
- History search by partial round ID, date range, arbitrary 24-hour time, status and predicted size.
- Overnight time range support when the selected date range includes the following day.
- IST display and CSV / Excel-compatible `.xls` export.
- Simulated walk-forward backtest, clearly separated from saved live predictions.
- PWA manifest and service worker for Android home-screen installation.

## Important limitations
- This repository is source code, not a deployed service. Complete the setup below before expecting cloud monitoring.
- The source endpoint and its JSON fields can change or block requests. The Worker logs a visible error if it cannot parse results.
- If the source provides a draw timestamp, it is stored as `source` time. If not, the system stores first-observed time and labels it `observed`; it never invents an official draw time.
- Period increment is used to identify the next target period. If the provider changes its period format, predictions may pause rather than guess.
- Signal score is not a calibrated probability. WinGo may be random; no accuracy or profit is guaranteed.
- Cloudflare free-plan quotas and scheduled-trigger limits apply. Check current Cloudflare limits before relying on continuous operation.

## Deploy on Cloudflare
1. Create a D1 database named `the-wolf-mod-db` in Cloudflare Dashboard > Workers & Pages > D1.
2. Copy its database ID and replace `REPLACE_WITH_YOUR_D1_DATABASE_ID` in `wrangler.toml`.
3. In D1 > your database > Console, run the SQL in `migrations/0001_init.sql`.
4. Upload the contents of this project folder to the root of your GitHub repository (the root should contain `wrangler.toml`, `package.json`, `src/`, `public/`, and `migrations/`).
5. In Cloudflare Dashboard > Workers & Pages, create a Worker and connect it to the GitHub repository using Workers Builds. Set the build command to `npm run deploy`. The `package.json` installs Wrangler and the deployment reads `wrangler.toml`.
6. Enable the `workers.dev` subdomain for your Cloudflare account if prompted. The free address will look like `the-wolf-mod.<your-account>.workers.dev`. This is the free Worker subdomain; Pages-only deployment would not run the scheduled monitoring Worker.

### Alternative deployment using Wrangler CLI
From a computer or cloud development environment:
```bash
npm install
npx wrangler login
npx wrangler d1 create the-wolf-mod-db
# Update database_id in wrangler.toml with the returned ID
npx wrangler d1 execute the-wolf-mod-db --remote --file=migrations/0001_init.sql
npx wrangler deploy
```
The `wrangler.toml` assets binding serves `public/` through the Worker, while the cron trigger runs the background poller.

## Verify after deployment
- Open `/api/health` and confirm `ok: true`.
- Open `/api/status` and inspect `state.last_poll_status`.
- Wait for scheduled runs and inspect Worker Logs. If the endpoint schema is different, update `normalizeSource()` in `src/worker.js`.
- Open the dashboard and run History Search.
- Install from Android Chrome menu > Add to Home screen / Install app.

## Time handling
All dashboard date/time filters and displays use Asia/Kolkata (IST). Time range inputs accept the full 00:00–23:59 range. For overnight ranges, select a date range that includes the next day; e.g. start 22:30 and end 02:00.
