# PlayStation Network API Worker

Cloudflare Worker for fetching PSN profile data with caching support.

## Features

- Fetch PSN user profile and trophy statistics
- **Incremental trophy details caching** - Only fetches new platinum games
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

在线状态 + 最近玩的游戏。KV 快照缓存：在线状态 5 分钟、最近玩的游戏 30 分钟；
任何一次失败（含拿不到访问令牌）都进入 5 分钟冷却期，保证访客量不会把 PSN
打到 429。

在线状态超过 15 分钟没刷新成功就整体返回 `null`：「正在玩」是此刻的事，
一直挂着过期的状态比不显示更糟。

**Response:**

```json
{
  "onlineStatus": "online",
  "availability": "availableToPlay",
  "platform": "PS5",
  "lastOnlineDate": "2024-01-01T00:00:00.000Z",
  "game": {
    "title": "Game Title",
    "imageUrl": "https://...",
    "platform": "PS5",
    "titleId": "PPSA10409_00"
  },
  "recentGame": {
    "title": "Game Title",
    "imageUrl": "https://...",
    "platform": "PS5",
    "lastPlayedDateTime": "2024-01-01T00:00:00.000Z",
    "playDuration": "PT172H21M41S",
    "titleIds": ["PPSA10409_00"]
  },
  "fetchedAt": "2024-01-01T00:00:00.000Z"
}
```

`game` 为 `null` 表示没在玩游戏，`recentGame` 为 `null` 表示拿不到 gamelist，
在线状态本身拿不到（或已经过期）时整个响应为 `null`。

前端只在 `onlineStatus === "online"` 且 `game` 非空时展示卡片；`recentGame` 的作用
是给在线状态补两样 presence 给不了的东西：`SIXTEEN_BY_NINE_BANNER`（3840×2160）
原图和 `playDuration`。两者靠 `recentGame.titleIds` 与 `game.titleId` 关联（同一套
ID 体系）。游戏名一律用 presence 的本地化名——gamelist 接口不吃 locale 参数。

### GET /api/profile-summary

Fetch PSN profile with trophy statistics and platinum games list.

The Worker refreshes titles and covers from the 100 most recently played PS4/PS5 games in the account library. Trophy metadata fills missing fields and unmatched games. Trophy progress, platform and unlock times always come from PSN trophies.

KV key `psn:library:trophy-sets` links library `titleId` values to trophy set IDs. Each refresh makes at most one lookup for up to five new IDs. Empty sets are checked again after another play session. Failed lookups keep existing links and retry on a later refresh. The trophy detail endpoint reads the current title and cover from `platinum_games_index` so artwork changes need no new trophy downloads.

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

Get detailed trophy information for a specific platinum game.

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

Trophy details are cached incrementally to avoid PSN API rate limiting:

**How it works:**

1. **First-time setup**: Run the initialization script to populate trophy details for all existing platinum games
2. **Incremental updates**: The cron job (every 6 hours) automatically detects new platinum games and only fetches details for those
3. **Rate limiting**: 300ms delay between each trophy detail request to avoid being blocked by PSN

**Initial setup (one-time):**

The initial trophy cache population should be done manually to avoid timeout issues with Cloudflare Worker's free tier limits.

**Option A: Run as a local script (recommended)**

```bash
# Set your PSN_NPSSO environment variable
export PSN_NPSSO=your_npsso_token

# Configure wrangler to connect to remote KV
# Then run the initialization script (needs manual KV integration)
npx tsx scripts/init-trophy-cache.ts
```

**Option B: Trigger via scheduled event**

Let the first cron execution populate the cache naturally. This works if you have a small number of platinum games (<10).

**Option C: Manually add to KV**

Use `wrangler kv:key put` to manually populate the cache:

```bash
# Example: Add trophy details for a game
wrangler kv:key put --binding=PSN_CACHE "trophy_details:NPWR12345_00" '{"trophies":{...},"gameInfo":{...},"updatedAt":"..."}'

# Add the index
wrangler kv:key put --binding=PSN_CACHE "platinum_games_index" '{"games":[...],"lastUpdated":"..."}'
```

**After initialization:**

The cron job will automatically maintain the cache:
- Detects new platinum games every 6 hours
- Only fetches trophy details for new games (not existing ones)
- Updates the index to track all platinum games

**Monitoring:**

Check Worker logs to see incremental updates:

```bash
wrangler tail
```

You should see messages like:
```
发现 2 个新白金游戏，开始获取详情...
正在获取 Game Title 的奖杯详情...
索引已更新，共 34 个白金游戏
```

## Project Structure

```text
src/
├── index.ts                    # Main router with CORS configuration
├── types.ts                    # Type definitions
├── endpoints/
│   ├── psn-profile.ts         # PSN profile summary endpoint
│   └── trophy-details.ts      # Trophy details endpoint
├── services/
│   ├── psn.ts                 # PSN data fetching with incremental updates
│   ├── cache.ts               # KV cache layer
│   ├── trophy-cache.ts        # Trophy details KV operations
│   └── email.ts               # Email alert service
└── utils/
    └── rate-limiter.ts        # Rate limiting utilities

scripts/
└── init-trophy-cache.ts       # One-time trophy cache initialization
```
