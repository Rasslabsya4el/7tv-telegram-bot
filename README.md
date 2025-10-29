SevenTV Inline GIF Bot — Cloudflare Worker

What this is
- Minimal Cloudflare Worker that answers Telegram inline queries with SevenTV emote GIFs/photos.
- Keeps SevenTV’s order, prefers GIF; picks best variant (4x→3x→2x→1x) under 10 MB.
- Works without any server — just Cloudflare Workers + Telegram webhook.

Files
- `cf-worker/worker.js` — the Worker source.
- `cf-worker/wrangler.toml` — optional Wrangler config (you can also deploy from Dashboard).

Quick deploy (Dashboard)
1) Create Worker (Workers & Pages → Create → Worker → Quick edit).
2) Paste `cf-worker/worker.js` contents. Save & Deploy.
3) Add Variables (Settings → Variables → Add variable):
   - `BOT_TOKEN` (Secret) — from @BotFather.
   - `WEBHOOK_SECRET` (Var) — any random string; used as URL path: `/webhook/<SECRET>`.
   - Optional (Vars):
     - `RESULTS_LIMIT` (default 3) — results per page.
     - `GIF_MAX_BYTES` (default 10000000) — max GIF size.
     - `PHOTO_MAX_BYTES` (default 10000000).
     - `GIF_THUMB_MODE` (gif|png; default gif) — preview type.
     - `GIF_THUMB_VARIANT` (e.g. `2x`) — lighter GIF preview for Telegram Web.
     - `URL_BUSTING` (0|1; default 0) — append `?cb=` to media URLs to beat caches.
4) Set webhook:
   `https://api.telegram.org/bot<YOUR_TOKEN>/setWebhook?url=https://<your-worker>.workers.dev/webhook/<WEBHOOK_SECRET>`

Debug
- `GET /debug?q=<term>[&page=1][&limit=N][&v=1]` — returns the exact payload we send to Telegram.

Notes
- Telegram caches by media URL; enabling `URL_BUSTING=1` helps force fresh loads.
- Telegram Web can be stricter with previews. If you see fewer tiles on Web, set `GIF_THUMB_VARIANT=2x` or use `GIF_THUMB_MODE=png` for reliable previews. Mobile/Desktop clients generally load more aggressively.
- For maximum reliability, consider switching to cached media (InlineQueryResultCachedGif with file_id) via a KV cache — not included here.

