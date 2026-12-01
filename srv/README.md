# Wisdom Quote Server

A Node.js server that serves daily quotes from Merlin Mann's [Wisdom Project](http://wisdom.limo).

## Features

- Parses quotes from the official wisdom.md source
- Serves one quote per day, cycling through all quotes before repeating
- Handles "Related:" quote chains and other follow-ups (serves them on consecutive days)
- API key authentication
- Automatic daily sync from GitHub source
- SQLite database for tracking

## Quick Start

```bash
# Install dependencies (Yarn 4, vendored in .yarn/releases; Node version in .nvmrc)
nvm use
yarn install

# Initialize database and generate admin API key
yarn setup

# Start the server
yarn dev
```

The setup script will display your admin API key. **Save it securely** - it won't be shown again.

## Scripts

| Command | Description |
|---------|-------------|
| `yarn dev` | Start with hot reload (development) |
| `yarn build` | Compile TypeScript |
| `yarn start` | Run compiled version (production) |
| `yarn setup` | Initialize DB and create admin key |
| `yarn sync` | Manually sync quotes from source |
| `yarn generate-key` | Generate a new API key |
| `yarn test` | Run the tests (Node test runner, in-memory database) |
| `yarn deploy` | Build, test and deploy to production (see [Deploying](#deploying)) |
| `yarn deploy:dry-run` | Show what a deploy would change, without changing anything |

### Generate API Key Options

```bash
yarn generate-key --name "My App" --admin
```

- `--name <name>` - Description for the key
- `--admin` - Create an admin key

## API Endpoints

### Public (no authentication)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/v1/health` | Health check |
| GET | `/api/v1/quote/public` | Get today's quote (server UTC date) |
| GET | `/api/v1/quote/public?date=YYYY-MM-DD` | Get the quote for the client's local date |
| GET | `/api/v1/quotes/public/history?date=YYYY-MM-DD&days=7` | Get the stored quotes for the days before `date` (read only) |

The public endpoints share one rate limit per client IP (`PUBLIC_RATE_LIMIT_MAX_REQUESTS`, default 10/min) and are not counted against the API key limit.

**Dates.** `date` is the client's local date. A quote is only picked and stored for a date within one day of the server's UTC date (UTC yesterday, today or tomorrow), which covers every time zone. A date outside that window returns its stored quote if it has one, and otherwise `404` with error code `NO_QUOTE_FOR_DATE`. A missing or malformed `date` falls back to the server's UTC date. The same rules apply to the authenticated `/api/v1/quote`.

**History.** `/api/v1/quotes/public/history` returns the stored quotes for `date - 1` back to `date - days`, newest first. `date` itself is not included (get today from `/quote/public`), and days with no stored quote are left out. It never picks or stores a quote.

- `date` (required): the client's local date. Must be within one day of the server's UTC date, otherwise `400` `INVALID_DATE`.
- `days` (optional, default 7): must be a whole number, otherwise `400` `INVALID_DAYS`. Values outside 1 to `PUBLIC_HISTORY_MAX_DAYS` (default 7) are clamped.
- Responses are cacheable for an hour (`Cache-Control: public, max-age=3600`).

```json
{
  "success": true,
  "data": {
    "quotes": [
      { "date": "2026-11-30", "quote": "…markdown…", "quote_html": "…" },
      { "date": "2026-11-29", "quote": "…markdown…", "quote_html": "…" }
    ]
  },
  "meta": { "timestamp": "2026-12-01T18:00:00.000Z" }
}
```

`quote` is the Markdown source. `quote_html` is the same text with HTML escaped and the inline Markdown (bold, italic, code, strikethrough) converted to tags, so it is safe to insert as HTML.

### Authenticated (requires API key)

| Method | Endpoint | Description |
|--------|----------|-------------|
| GET | `/api/v1/quote` | Get today's quote (full response) |
| GET | `/api/v1/quote?date=YYYY-MM-DD` | Get specific date's quote (full response) |
| GET | `/api/v1/quote/random` | Get a random quote |

### Admin (requires admin API key)

In production nginx blocks these from the internet (see `deploy/nginx-wisdom.conf`); call them over SSH against `http://127.0.0.1:3001`.

| Method | Endpoint | Description |
|--------|----------|-------------|
| POST | `/api/v1/admin/keys` | Generate new API key |
| GET | `/api/v1/admin/keys` | List all API keys |
| DELETE | `/api/v1/admin/keys/:id` | Invalidate an API key |
| POST | `/api/v1/admin/sync` | Force re-sync from source |
| GET | `/api/v1/admin/stats` | Get quote statistics |
| POST | `/api/v1/admin/reset-cycle` | Reset served quotes cycle (also deletes all stored daily picks, which empties the history) |
| GET | `/api/v1/admin/rate-limits/keys` | View API key rate limit status |
| GET | `/api/v1/admin/rate-limits/public` | View public IP rate limit status |

## Usage Examples

### Get today's quote

```bash
curl -H "X-API-Key: YOUR_API_KEY" http://localhost:3000/api/v1/quote
```

Response:
```json
{
  "success": true,
  "data": {
    "quote": "Never organize anything you should discard.",
    "quote_html": "Never organize anything you should discard.",
    "id": 42,
    "date": "2026-01-29",
    "is_related": false,
    "chain_info": null,
    "cycle_progress": {
      "served": 156,
      "total": 377
    }
  },
  "meta": {
    "timestamp": "2026-01-29T14:30:00Z",
    "cache_until": "2026-01-30T00:00:00Z"
  }
}
```

### Generate a new API key (admin)

```bash
curl -X POST \
  -H "X-API-Key: YOUR_ADMIN_KEY" \
  -H "Content-Type: application/json" \
  -d '{"name": "Web Client", "is_admin": false}' \
  http://localhost:3000/api/v1/admin/keys
```

### Force sync quotes

```bash
curl -X POST \
  -H "X-API-Key: YOUR_ADMIN_KEY" \
  http://localhost:3000/api/v1/admin/sync
```

## Configuration

Copy `.env.example` to `.env` and configure:

```bash
# Server
NODE_ENV=development
PORT=3000
HOST=127.0.0.1

# Database
DATABASE_PATH=./data/wisdom.db

# Source
WISDOM_SOURCE_URL=https://raw.githubusercontent.com/merlinmann/wisdom/master/wisdom.md

# Sync Schedule (hour in 24h format)
SYNC_HOUR=3

# Security
API_KEY_HEADER=X-API-Key
RATE_LIMIT_WINDOW_MS=60000
RATE_LIMIT_MAX_REQUESTS=60

# Public endpoint rate limiting (stricter, by IP)
PUBLIC_RATE_LIMIT_WINDOW_MS=60000
PUBLIC_RATE_LIMIT_MAX_REQUESTS=10

# Most days /quotes/public/history returns per request
PUBLIC_HISTORY_MAX_DAYS=7

# CORS (comma-separated origins, or * for all)
ALLOWED_ORIGINS=http://localhost:3000,http://127.0.0.1:3000

# Production (behind nginx)
TRUST_PROXY=false
```

## Deploying

`yarn deploy` (or `./deploy.sh` from the repository root) deploys the server and the web client. There is no git checkout on the server; the files are copied with rsync.

One-time setup on your machine:

```bash
cp deploy.config.example.sh deploy.config.sh   # in the repository root; gitignored
```

Set `DEPLOY_HOST` (an ssh target or alias) and `DEPLOY_PATH` (e.g. `/srv/wisdom`) in it.

A deploy:

1. Runs `yarn install --immutable`, `yarn build` and `yarn test` locally and stops if anything fails.
2. Removes what is left of an old git checkout on the server (`.git`, `.gitignore`, `.nvmrc`, `ReadMe.md`, `screenshot.png` and `trmnl/` in `DEPLOY_PATH`). This only does anything the first time.
3. rsyncs `web/` to `DEPLOY_PATH/web` (the nginx root) and `srv/` to `DEPLOY_PATH/srv`, deleting files that no longer exist locally. The server's own `srv/.env`, `srv/data/` (the database) and `srv/node_modules/` are never touched. `srv/test/` and the TRMNL plugin are not shipped; TRMNL loads the plugin from its own site.
4. On the server, installs dependencies with the Node version in `.nvmrc`, restarts the app under pm2 (`ecosystem.config.cjs`) on that same Node, saves the pm2 process list and checks that `/api/v1/health` answers.

Options: `--dry-run` shows what would change and which Node and pm2 the server has, without writing anything; `--debug` traces every command, locally and on the server. Pass them after `yarn deploy`, or use `yarn deploy:dry-run`.

The server needs nvm, the `.nvmrc` Node version (`nvm install`), and pm2 on nvm's default Node. The app runs on the `.nvmrc` Node even when pm2's daemon runs on another; better-sqlite3 is a native module and has to run on the Node it was installed with. A deploy restarts the app (a second or two of downtime).

The nginx config is not deployed automatically. Changes to `deploy/nginx-wisdom.conf` are applied by hand:

```bash
sudo cp /srv/wisdom/srv/deploy/nginx-wisdom.conf /etc/nginx/sites-enabled/wisdom
sudo nginx -t && sudo systemctl reload nginx
```

## Production with nginx

Example nginx configuration:

```nginx
server {
    listen 443 ssl http2;
    server_name wisdom-api.example.com;

    ssl_certificate /path/to/cert.pem;
    ssl_certificate_key /path/to/key.pem;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_http_version 1.1;
        proxy_set_header Host $host;
        proxy_set_header X-Real-IP $remote_addr;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto $scheme;
    }
}
```

Set `TRUST_PROXY=true` in `.env` when running behind a proxy, and have the proxy set `X-Forwarded-For` to the client address (`$remote_addr`) rather than appending to it, so clients can't spoof their IP for rate limiting. Set `NODE_ENV=production` so internal error messages are not returned to clients.

The production config for wisdom.visualyeti.com is in `deploy/nginx-wisdom.conf`. It serves the web client from `../web` with security headers, proxies `/quotes/` to the server, and blocks the admin endpoints.

## How Quote Selection Works

1. The first request for a date (inside the one-day window) picks that date's quote and stores it in `daily_quote`. Every later request for that date, from any client, gets the same quote, and stored picks are kept, so they can be shown as history.
2. If the previous date's quote (the requested date minus one day, in plain UTC date arithmetic) has "Related:" quotes, or was part of a chain that isn't finished, the next quote in that chain is picked. So a parent served on day N is followed by its first "Related:" quote on day N+1, whichever time zone asks for day N+1 first.
3. Otherwise a random quote that hasn't been served this cycle is picked. Quotes that only appear as "Related:" follow-ups are never picked at random.

A follow-up is a bullet that continues the quote above it rather than standing on its own. The parser treats a bullet as a follow-up when it starts with one of these prefixes (any letter case): `Related:`, `Related.`, `Relatedly related:`, `Related corollary:`, `Corollary:`, `Unrelated:`, `Relatedly unrelated:`, `Thus:`, `But:`, `Except:` or `Alternatively:`. Follow-ups attach, in order, to the nearest bullet above them that isn't one. So "Close the door behind you." is followed the next day by "Except: Always hold the door."
4. Once every active quote has been served, the cycle resets (`served_quotes` is cleared; `daily_quote` is kept).
5. The admin `reset-cycle` endpoint clears both `served_quotes` and `daily_quote`. That also deletes every stored past pick, so history views will be empty until new days are served.

## Sync

The server fetches `WISDOM_SOURCE_URL` on startup (if the last sync was more than 24 hours ago) and daily at `SYNC_HOUR`. Quotes are the bullet lines under "The Wisdom so far"; HTML comments and raw HTML lines are ignored. Quotes no longer in the source are marked inactive rather than deleted. Chain links (`quote_relations`) are rebuilt to match the source on every sync; stored `daily_quote` rows are not touched. A sync is refused (and logged as failed) if the fetch takes longer than 15 seconds, if the source parses to no quotes, or if it would deactivate more than half of the active quotes, which protects against an upstream format change or an error page.

## Database

SQLite database stored at `./data/wisdom.db` with tables:

- `quotes` - All parsed quotes
- `quote_relations` - Links from a quote to its follow-ups ("Related:" chains), rebuilt on each sync
- `served_quotes` - Tracks which quotes have been served
- `daily_quote` - The quote picked for each date (kept; this is what history returns)
- `api_keys` - Hashed API keys
- `sync_log` - Sync operation history

## License

MIT
