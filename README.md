# PlayStation Network API Worker

Cloudflare Worker for fetching PSN profile data with caching support.

## Features

- Fetch PSN user profile and trophy statistics
- **Incremental trophy details caching** - Fetches new and changed platinum games
- KV-based caching (configured for 12 hours)
- Manual refresh via `POST /admin/refresh` in Swagger UI
- Auto-refresh via Cron Triggers (every 6 hours)
- Configurable CORS for public reads and Cloudflare Access for administration
- OpenAPI 3.1 documentation

## Setup

### 1. Install dependencies

```bash
pnpm install
```

### 2. Configure secrets and environment variables

#### For local development

Create `.dev.vars` file:

```bash
PSN_NPSSO=your_npsso_token_here
ALLOWED_DOMAINS=localhost:3000,localhost:5173
```

#### For production

Set secrets and environment variables using Wrangler:

```bash
# Secret: PSN NPSSO token
wrangler secret put PSN_NPSSO

# Public var: Allowed domains (can also be set in wrangler.jsonc)
wrangler secret put ALLOWED_DOMAINS
# Or in Cloudflare Dashboard: Workers & Pages > your-worker > Settings > Variables
```

Update `ALLOWED_DOMAINS` in [wrangler.jsonc](wrangler.jsonc:15) for production:

```jsonc
"vars": {
  "CACHE_TTL_SECONDS": "43200",
  "ADMIN_ACCESS_AUD": "<Access application audience tag>",
  "ALLOWED_DOMAINS": "yourblog.com,anotherdomain.com"
}
```

### 3. Create KV namespace

```bash
wrangler kv:namespace create PSN_CACHE
```

Update `wrangler.jsonc` with the returned KV namespace ID.

### 4. Deploy

```bash
wrangler deploy
```

## Access Control

Open `/admin/docs` after signing in to Cloudflare Access. In Swagger UI, select **POST /admin/refresh** and use **Try it out** to refresh the profile and see the result. The request must come from the same origin. The schemas are served at `/admin/openapi.json` and `/admin/openapi.yaml`. ReDoc is disabled.

The self-hosted Access application **PlayStation API Admin** covers `/admin` and its descendants. It uses the **Cloudflare account members** policy and a 24-hour session. If you recreate it, set `ADMIN_ACCESS_AUD` in `wrangler.jsonc` to its new audience tag. Without a matching Access context the Worker denies access. Version URLs are disabled to prevent access to old handlers. The production `/api/*` routes remain public.

### Browser access to public data

CORS controls which origins can read public API responses in browsers.

**Configuration options:**

- `ALLOWED_DOMAINS="*"` - **Public mode**: Allow all origins (no restrictions)
- `ALLOWED_DOMAINS="yourblog.com,anotherdomain.com"` - **Restricted mode**: Only allow specific domains
- Not configured - **Secure default**: Reject all cross-origin requests

**How it works:**

- Uses standard CORS mechanism with `Access-Control-Allow-Origin` headers
- Browsers automatically enforce the policy
- Only requests from allowed origins can access the API
- Preflight (OPTIONS) requests are handled automatically

**Example configurations:**

```bash
# Public API (no restrictions)
ALLOWED_DOMAINS=*

# Single domain
ALLOWED_DOMAINS=yourblog.com

# Multiple domains
ALLOWED_DOMAINS=yourblog.com,www.yourblog.com,localhost:3000
```

**Note:** CORS is enforced by browsers. Tools like curl or Postman can bypass this by setting custom headers. For production APIs requiring strict security, consider adding Cloudflare Access or API key authentication.

## API Endpoints

### GET /api/presence

Only the current game is public. The Worker caches presence for five minutes and recent metadata for 30 minutes. It uses the recent artwork and duration only when the current `npTitleId` exactly matches the played edition's `titleId`. If the editions differ or either ID is unavailable, the Worker keeps the current game's icon and returns `null` for the duration. A list of related editions in an older snapshot cannot establish a match.

```json
{
  "onlineStatus": "online",
  "game": {
    "title": "Game Title",
    "imageUrl": "https://example.org/banner.jpg",
    "platform": "PS5",
    "playDuration": "PT172H21M41S"
  }
}
```

When offline or idle, `game` is `null`. Unavailable presence or a snapshot older than 15 minutes returns `null`. Failed reads have a five-minute cooldown. Clients read the resolved artwork and duration directly from `game`. The response omits title IDs, recent history and activity timestamps.

### GET /api/profile-summary

Fetch PSN profile with trophy statistics and platinum games list.

The Worker refreshes titles and covers from the 100 most recently played PS4/PS5 games in the account library. Trophy metadata fills missing fields and unmatched games. Trophy progress, platform and unlock times always come from PSN trophies.

KV key `psn:library:trophy-sets` links library `titleId` values to trophy set IDs. Each refresh makes at most one lookup for up to five new IDs. Empty sets are checked again after another play session. Failed lookups keep existing links and retry on a later refresh. The trophy detail endpoint reads the current title and cover from the published profile so artwork changes need no new trophy downloads.

Query parameters cannot force a refresh. Requests use the cache through its TTL. On expiry or a cache miss, the Worker requests new data. If the platform fails, public reads return the last snapshot or 502 when no snapshot exists. A failed manual refresh returns 502.

**Response:**

```json
{
  "onlineId": "string",
  "avatarUrl": "string",
  "totalTrophies": 1234,
  "bronzeTrophies": 800,
  "silverTrophies": 300,
  "goldTrophies": 100,
  "platinumTrophies": 34,
  "platinumGames": [
    {
      "title": "Game Title",
      "iconUrl": "https://...",
      "earnedDate": "2024-01-01T00:00:00.000Z",
      "earnedTrophies": {
        "bronze": 20,
        "silver": 10,
        "gold": 5,
        "platinum": 1
      },
      "platform": "PS5",
      "progress": 100,
      "npCommunicationId": "NPWR12345_00"
    }
  ]
}
```

### GET /api/trophy-details/:npCommunicationId

Only games in the published platinum list can return details. Invalid IDs return 400. Missing or unpublished games return 404 even if historic details or an old sync index remain in KV.

Visibility follows the last successful refresh and KV propagation. After hiding a game, verify the new profile and rebuild any prerendered blog pages. Profile and detail responses send `Cache-Control: no-store`.

**Parameters:**

- `npCommunicationId`: The game's unique identifier from the profile response

**Response:**

```json
{
  "trophies": {
    // Full trophy data from PSN API
    // Contains all trophies (bronze, silver, gold, platinum)
  },
  "gameInfo": {
    "title": "Game Title",
    "iconUrl": "https://...",
    "earnedDate": "2024-01-01T00:00:00.000Z"
  },
  "updatedAt": "2024-01-01T00:00:00.000Z"
}
```

**Example:**

```bash
# First, get the profile to obtain npCommunicationId
curl http://localhost:8787/api/profile-summary

# Then, fetch trophy details for a specific game
curl http://localhost:8787/api/trophy-details/NPWR12345_00
```

## Development

Start local dev server:

```bash
pnpm dev
```

Run `pnpm typecheck` after installing dependencies and whenever Wrangler bindings change. It generates the ignored `worker-configuration.d.ts` before running TypeScript. `src/global.d.ts` declares secrets for checkouts without a local `.dev.vars`.

Run `pnpm test` with Node.js 24 to test the bundled Worker against mock platform responses and in-memory KV. No production credentials are required.

## Cache Configuration

- Configured TTL is 12 hours (43200 seconds). Without a configured TTL the fallback is 24 hours.
- Auto-refresh: Every 6 hours via Cron Trigger
- Storage: Cloudflare KV

Modify `CACHE_TTL_SECONDS` in [wrangler.jsonc](wrangler.jsonc) to change cache duration.

### Trophy Details Caching

Cron and the Access-protected manual refresh update new or changed trophy sets. The sync index omits failed downloads so the next run can retry them. Large initial imports must fit the Worker request budget.

### Authorization alerts

Every six hours, Cron checks the refresh token's expiry reported by PSN. At the first check with seven days or less remaining, it emails instructions in Chinese for updating `PSN_NPSSO`. The deadline uses Hong Kong time. PSN does not provide an NPSSO expiry date. Existing KV entries learn the refresh deadline on the next successful token exchange.

Reminders use `RESEND_API_KEY` and go to `NPSSO_REMINDER_EMAIL` if configured, otherwise `ALERT_EMAIL`. After Resend accepts a reminder, KV records the expiry date for eight days. Retries use the same Resend idempotency key. Failed deliveries are retried on the next scheduled check while the token remains valid. Manual refreshes and public requests never trigger reminders.

With `RESEND_API_KEY` and `ALERT_EMAIL` configured, a profile refresh that cannot obtain an authorization redirect from PSN sends an alert. The SDK cannot confirm why the redirect was absent. Check service status before replacing `PSN_NPSSO`. Messages share a Resend idempotency key per six-hour UTC window. Transport exceptions, profile failures and KV failures do not trigger a credential alert.
