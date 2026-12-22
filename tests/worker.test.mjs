import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { test } from "node:test";

// Exercise the Wrangler bundle. The named GameContext binding isn't used over HTTP.
registerHooks({
  resolve(name, context, next) {
    if (name === "cloudflare:workers") {
      return next(
        "data:text/javascript,export class WorkerEntrypoint {}",
        context,
      );
    }
    return next(name, context);
  },
});
globalThis.self = { fetch: (...args) => globalThis.fetch(...args) };
const { default: worker, GameAdmin } = await import(
  "../.wrangler/test-build/index.js"
);

const origin = "https://api.test";
const owner = { aud: "game-admin" };
const blog = "https://blog.example.org";

function fixture(t) {
  const entries = new Map();
  const kv = {
    async get(key) {
      return entries.get(key) ?? null;
    },
    async put(key, value) {
      entries.set(key, JSON.parse(value));
    },
  };
  const env = {
    ADMIN_ACCESS_AUD: owner.aud,
    ALLOWED_DOMAINS: "example.org",
    PSN_CACHE: kv,
    PSN_NPSSO: "mock",
    CACHE_TTL_SECONDS: "43200",
  };
  const upstream = t.mock.method(globalThis, "fetch", async () => {
    throw new Error("Unexpected external request");
  });
  function request(path, access, init) {
    return worker.fetch(new Request(origin + path, init), env, { access });
  }
  function refresh(access, source) {
    return request("/admin/refresh", access, {
      method: "POST",
      headers: source ? { Origin: source } : {},
    });
  }
  return { entries, env, upstream, request, refresh };
}

test("the old docs are gone and admin requires the correct Access application", async (t) => {
  const { env, request, refresh, upstream } = fixture(t);
  for (const path of ["/admin", "/admin/"]) {
    assert.equal((await request(path)).status, 403);
    const redirect = await request(path, owner);
    assert.equal(redirect.headers.get("Location"), "/admin/docs");
  }
  for (const path of [
    "/",
    "/redocs",
    "/docs",
    "/openapi.json",
    "/openapi.yaml",
  ]) {
    assert.equal((await request(path)).status, 404, path);
  }
  for (const path of [
    "/admin/docs",
    "/admin/openapi.json",
    "/admin/openapi.yaml",
  ]) {
    const res = await request(path, undefined, {
      headers: { "Cf-Access-Jwt-Assertion": "fake" },
    });
    assert.equal(res.status, 403);
    assert.equal((await request(path, { aud: "other" })).status, 403);
    const ok = await request(path, owner);
    assert.equal(ok.status, 200);
    assert.match(ok.headers.get("Cache-Control"), /no-store/);
  }
  const docs = await request("/admin/docs", owner);
  assert.match(await docs.text(), /\/admin\/openapi\.json/);
  const { paths } = await (await request("/admin/openapi.json", owner)).json();
  assert.ok(paths["/admin/refresh"].post);
  assert.equal(paths["/api/profile-summary"].get.parameters?.length ?? 0, 0);
  assert.equal((await request("/admin/refresh", owner)).status, 404);
  assert.equal((await refresh(undefined, origin)).status, 403);
  assert.equal((await refresh({ aud: "other" }, origin)).status, 403);
  assert.equal((await refresh(owner, blog)).status, 403);
  assert.equal((await refresh(owner)).status, 403);
  env.ADMIN_ACCESS_AUD = "";
  assert.equal((await refresh(owner, origin)).status, 403);
  assert.equal(upstream.mock.callCount(), 0);
});

test("blog reads remain public and refresh=true cannot bypass the cache", async (t) => {
  const { entries, request, upstream } = fixture(t);
  const timestamp = Date.now();
  const data = {
    platinumGames: [
      { npCommunicationId: "sample", title: "Sample", iconUrl: "img" },
    ],
  };
  entries.set("psn:profile:data", { timestamp, data });
  entries.set("psn:presence:snapshot", { data: null, fetchedAt: timestamp });
  entries.set("psn:recent:game", { data: null, fetchedAt: timestamp });
  entries.set("trophy_details:sample", {
    trophies: [],
    gameInfo: { title: "Sample", iconUrl: "img" },
  });
  for (const path of [
    "/api/profile-summary",
    "/api/profile-summary?refresh=true",
    "/api/presence",
    "/api/trophy-details/sample",
  ]) {
    const res = await request(path, undefined, { headers: { Origin: blog } });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("Access-Control-Allow-Origin"), blog);
    if (path.includes("profile-summary"))
      assert.deepEqual(await res.json(), data);
  }
  assert.equal(upstream.mock.callCount(), 0);
});

const ttl = 43200 * 1000;

function profileResponse() {
  return Response.json({
    profile: {
      onlineId: "new",
      avatarUrls: [{ avatarUrl: "https://example.org/a.png" }],
    },
    earnedTrophies: { bronze: 1, silver: 0, gold: 0, platinum: 0 },
    trophyTitles: [],
  });
}

function mockPSN({ upstream, entries }) {
  entries.set("psn_auth_tokens", {
    accessToken: "mock",
    expiresAt: Date.now() + 3600000,
  });
  upstream.mock.mockImplementation(async () => profileResponse());
}

test("the TTL is inclusive, expired profiles refresh and Cron updates the same cache", async (t) => {
  const f = fixture(t);
  const { entries, upstream, request, env } = f;
  t.mock.method(Date, "now", () => 1700000000000);
  mockPSN(f);
  entries.set("psn:profile:data", {
    timestamp: Date.now() - ttl,
    data: { onlineId: "old" },
  });
  const read = async () => (await request("/api/profile-summary")).json();
  assert.equal((await read()).onlineId, "old");
  assert.equal(upstream.mock.callCount(), 0);
  entries.get("psn:profile:data").timestamp--;
  assert.equal((await read()).onlineId, "new");
  assert.equal(entries.get("psn:profile:data").timestamp, Date.now());
  entries.clear();
  mockPSN(f);
  await worker.scheduled({}, env);
  const calls = upstream.mock.callCount();
  assert.ok(calls > 0);
  assert.equal((await read()).onlineId, "new");
  assert.equal(upstream.mock.callCount(), calls);
});

test("admin refresh overwrites a fresh snapshot and returns its new value", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  f.entries.set("psn:profile:data", {
    timestamp: Date.now(),
    data: { onlineId: "old" },
  });
  const res = await f.refresh(owner, origin);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).onlineId, "new");
  assert.equal(f.entries.get("psn:profile:data").data.onlineId, "new");
});

test("only public reads fall back to stale data, missing cache returns 502", async (t) => {
  const { entries, request, refresh } = fixture(t);
  t.mock.method(console, "error", () => {});
  entries.set("psn_auth_tokens", {
    accessToken: "mock",
    expiresAt: Date.now() + 3600000,
  });
  const read = () => request("/api/profile-summary");
  assert.equal((await read()).status, 502);
  entries.set("psn:profile:data", {
    timestamp: Date.now() - ttl - 1,
    data: { onlineId: "old" },
  });
  const res = await read();
  assert.equal(res.status, 200);
  assert.equal((await res.json()).onlineId, "old");
  assert.equal((await refresh(owner, origin)).status, 502);
});

function gameAdmin(env) {
  const entry = Object.assign(new GameAdmin(), { env });
  return (path, method = "GET") =>
    entry.fetch(new Request(`https://game.internal${path}`, { method }));
}

test("GameAdmin is private, reads without fetching, and rejects GET refresh", async (t) => {
  const { env, request, upstream } = fixture(t);
  const admin = gameAdmin(env);
  assert.equal(await (await admin("/summary")).json(), null);
  assert.equal((await admin("/refresh")).status, 404);
  assert.equal((await request("/summary")).status, 404);
  assert.equal(
    (await request("/refresh", owner, { method: "POST" })).status,
    404,
  );
  assert.equal(upstream.mock.callCount(), 0);
});

test("legacy cache orders by platinum unlock rather than a later DLC trophy", async (t) => {
  const { entries, request, env } = fixture(t);
  const gold = {
    earned: true,
    trophyType: "gold",
    earnedDateTime: "2026-10-20T00:00:00Z",
  };
  function game(id, date) {
    return {
      npCommunicationId: id,
      title: id,
      earnedTrophies: { platinum: 1, gold: 1 },
      earnedDate: gold.earnedDateTime,
      trophyDetails: date
        ? {
            trophies: [
              gold,
              { earned: true, trophyType: "platinum", earnedDateTime: date },
            ],
          }
        : undefined,
    };
  }
  const timestamp = Date.now();
  entries.set("psn:profile:data", {
    timestamp,
    data: {
      platinumGames: [
        game("unknown"),
        game("dlc", "2025-01-02T00:00:00Z"),
        game("latest", "2026-01-02T00:00:00Z"),
      ],
    },
  });
  const summary = await (await gameAdmin(env)("/summary")).json();
  assert.deepEqual(summary, {
    refreshedAt: timestamp,
    latestTitle: "latest",
    records: [
      ["latest", "2026-01-02T00:00:00.000Z", 2],
      ["dlc", "2025-01-02T00:00:00.000Z", 2],
      ["unknown", null, 2],
    ],
  });
  const { platinumGames } = await (
    await request("/api/profile-summary")
  ).json();
  assert.deepEqual(
    platinumGames.map((g) => g.title),
    ["latest", "dlc", "unknown"],
  );
  assert.equal(platinumGames[1].earnedDate, gold.earnedDateTime);
});

test("GameAdmin refresh updates the same blog cache and never returns credentials", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  const admin = gameAdmin(f.env);
  const data = await (await admin("/refresh", "POST")).json();
  assert.deepEqual(data.records, []);
  assert.equal(data.latestTitle, null);
  assert.equal(f.entries.get("psn:profile:data").data.onlineId, "new");
  assert.equal((await admin("/summary")).status, 200);
});

test("a newly earned platinum is dated before the KV detail write is visible", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  const earnedTrophies = { platinum: 1, gold: 0, silver: 0, bronze: 0 };
  f.upstream.mock.mockImplementation(async () =>
    Response.json({
      profile: {
        onlineId: "me",
        avatarUrls: [{ avatarUrl: "https://example.org/a.png" }],
      },
      earnedTrophies,
      trophyTitles: [
        {
          trophyTitleName: "New game",
          npCommunicationId: "NP01",
          npServiceName: "trophy2",
          trophyTitlePlatform: "PS5",
          earnedTrophies,
          lastUpdatedDateTime: "2026-11-28T10:00:00Z",
        },
      ],
      trophies: [
        {
          trophyType: "platinum",
          trophyId: 1,
          earned: true,
          earnedDateTime: "2026-11-27T08:00:00Z",
        },
      ],
    }),
  );
  const get = f.env.PSN_CACHE.get;
  f.env.PSN_CACHE.get = (key) =>
    key === "trophy_details:NP01" ? null : get(key);
  const summary = await (await gameAdmin(f.env)("/refresh", "POST")).json();
  assert.deepEqual(summary.records, [["NP01", "2026-11-27T08:00:00.000Z", 1]]);
  assert.ok(f.entries.has("trophy_details:NP01"));
});

const setsKey = "psn:library:trophy-sets";
const witcher = {
  titleId: "PPSA03977_00",
  name: "《巫师 3：狂猎》重制版",
  image: { url: "https://example.org/remastered.png" },
};
const trophySet = "NPWR24698_00";

function libraryFixture(t, games, lookup) {
  const f = fixture(t);
  mockPSN(f);
  const earnedDate = "2026-11-18T09:03:09Z";
  const gameInfo = { title: "巫师 3：狂猎", iconUrl: "old.png", earnedDate };
  const earnedTrophies = { platinum: 1, gold: 0, silver: 0, bronze: 0 };
  f.entries.set("platinum_games_index", {
    games: [
      { npCommunicationId: trophySet, title: gameInfo.title, earnedDate },
    ],
  });
  f.entries.set(`trophy_details:${trophySet}`, {
    gameInfo,
    updatedAt: earnedDate,
    trophies: [
      { trophyType: "platinum", earned: true, earnedDateTime: earnedDate },
    ],
  });
  const batches = [];
  f.upstream.mock.mockImplementation(async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (searchParams.get("operationName") === "getUserGameList") {
      return Response.json({
        data: { gameLibraryTitlesRetrieve: { games: games() } },
      });
    }
    if (pathname.endsWith("/titles/trophyTitles")) {
      const ids = searchParams.get("npTitleIds").split(",");
      batches.push(ids);
      return Response.json(lookup(ids));
    }
    return Response.json({
      profile: {
        onlineId: "me",
        avatarUrls: [{ avatarUrl: "https://example.org/a.png" }],
      },
      earnedTrophies,
      trophyTitles: [
        {
          npCommunicationId: trophySet,
          trophyTitleName: gameInfo.title,
          trophyTitleIconUrl: gameInfo.iconUrl,
          trophyTitlePlatform: "PS5",
          npServiceName: "trophy2",
          lastUpdatedDateTime: earnedDate,
          earnedTrophies,
        },
      ],
    });
  });
  async function refresh() {
    const res = await f.refresh(owner, origin);
    assert.equal(res.status, 200);
    return (await res.json()).platinumGames[0];
  }
  return { ...f, batches, refresh, gameInfo };
}

test("library metadata follows the trophy set ID even when results are reordered, and updates without new trophies", async (t) => {
  const other = {
    titleId: "CUSA00001_00",
    name: witcher.name,
    image: { url: "ps4.png" },
  };
  let game = witcher;
  const f = libraryFixture(
    t,
    () => [other, game],
    () => ({
      titles: [
        {
          npTitleId: witcher.titleId,
          trophyTitles: [{ npCommunicationId: trophySet }],
        },
        {
          npTitleId: other.titleId,
          trophyTitles: [{ npCommunicationId: "OTHER" }],
        },
      ],
    }),
  );
  const result = await f.refresh();
  assert.equal(result.title, witcher.name);
  assert.equal(result.iconUrl, witcher.image.url);
  assert.equal(result.npCommunicationId, trophySet);
  assert.equal(result.completedAt, "2026-11-18T09:03:09.000Z");
  game = { ...witcher, name: "Updated", image: { url: "updated.png" } };
  assert.equal((await f.refresh()).title, game.name);
  assert.deepEqual(f.batches, [[other.titleId, witcher.titleId]]);
  assert.equal(f.upstream.mock.callCount(), 9);
  const details = await (
    await f.request(`/api/trophy-details/${trophySet}`)
  ).json();
  assert.deepEqual(details.gameInfo, {
    ...f.gameInfo,
    title: game.name,
    iconUrl: game.image.url,
  });
  assert.equal(details.updatedAt, f.gameInfo.earnedDate);
});

test("fallback is independent per field, unmapped titles and library failures keep the trophies", async (t) => {
  t.mock.method(console, "warn", () => {});
  let games = [{ ...witcher, name: " " }];
  const f = libraryFixture(t, () => {
    if (!games) throw new Error("offline");
    return games;
  });
  f.entries.set(setsKey, { [witcher.titleId]: { ids: [trophySet] } });
  const coverOnly = await f.refresh();
  assert.equal(coverOnly.title, f.gameInfo.title);
  assert.equal(coverOnly.iconUrl, witcher.image.url);
  games = [{ ...witcher, image: null }];
  const titleOnly = await f.refresh();
  assert.equal(titleOnly.title, witcher.name);
  assert.equal(titleOnly.iconUrl, f.gameInfo.iconUrl);
  for (games of [[], null]) {
    const fallback = await f.refresh();
    assert.equal(fallback.title, f.gameInfo.title);
    assert.equal(fallback.iconUrl, f.gameInfo.iconUrl);
  }
  assert.deepEqual(f.batches, []);
});

test("each refresh links at most five games, retrying failures and replayed empty sets only", async (t) => {
  t.mock.method(console, "warn", () => {});
  const newGames = Array.from({ length: 6 }, (_, i) => ({
    titleId: `new-${i}`,
    lastPlayedDateTime: "2026-12-17T00:00:00Z",
  }));
  let fail = true;
  const f = libraryFixture(
    t,
    () => [witcher, ...newGames],
    (ids) => {
      if (fail) return { error: { code: 429 } };
      return {
        titles: ids.map((npTitleId) => ({ npTitleId, trophyTitles: [] })),
      };
    },
  );
  f.entries.set(setsKey, { [witcher.titleId]: { ids: [trophySet] } });
  assert.equal((await f.refresh()).title, witcher.name);
  fail = false;
  await f.refresh();
  await f.refresh();
  await f.refresh();
  newGames[3].lastPlayedDateTime = "2026-12-18T00:00:00Z";
  await f.refresh();
  const first = newGames.slice(0, 5).map((g) => g.titleId);
  assert.deepEqual(f.batches, [first, first, ["new-5"], ["new-3"]]);
});

test("only the published profile can authorize cached trophy details", async (t) => {
  const { entries, request, upstream } = fixture(t);
  const path = "/api/trophy-details/";
  entries.set("trophy_details:NP01", {
    trophies: [{ earned: true }],
    gameInfo: { title: "old" },
  });
  entries.set("platinum_games_index", {
    games: [{ npCommunicationId: "NP01", iconUrl: "old" }],
  });
  assert.equal((await request(`${path}NP01`)).status, 404);
  entries.set("psn:profile:data", {
    timestamp: Date.now(),
    data: {
      platinumGames: [
        { npCommunicationId: "NP01", title: "Game", iconUrl: "img" },
      ],
    },
  });
  const visible = await request(`${path}NP01`);
  assert.equal(visible.status, 200);
  assert.equal(visible.headers.get("Cache-Control"), "no-store");
  assert.equal((await visible.json()).gameInfo.title, "Game");
  for (const id of ["a".repeat(65), "NP%20ID", "NP:01"]) {
    assert.equal((await request(path + id)).status, 400);
  }
  entries.get("psn:profile:data").data.platinumGames = [];
  const hidden = await request(`${path}NP01`);
  assert.equal(hidden.status, 404);
  assert.deepEqual(
    await hidden.json(),
    await (await request(`${path}NP02`)).json(),
  );
  assert.equal(upstream.mock.callCount(), 0);
});

test("a hidden trophy set disappears after refresh without deleting its historical cache", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  f.entries.set("trophy_details:NP01", { trophies: [{ earned: true }] });
  f.upstream.mock.mockImplementation(async () =>
    Response.json({
      profile: {
        onlineId: "me",
        avatarUrls: [{ avatarUrl: "https://example.org/a.png" }],
      },
      earnedTrophies: { platinum: 1, gold: 0, silver: 0, bronze: 0 },
      trophyTitles: [
        {
          npCommunicationId: "NP01",
          hiddenFlag: true,
          earnedTrophies: { platinum: 1 },
        },
      ],
    }),
  );
  const res = await f.refresh(owner, origin);
  assert.deepEqual((await res.json()).platinumGames, []);
  assert.equal((await f.request("/api/trophy-details/NP01")).status, 404);
  assert.ok(f.entries.has("trophy_details:NP01"));
});

test("legacy title lists cannot authorize recent metadata, even during cooldown", async (t) => {
  const { entries, request, upstream } = fixture(t);
  const fetchedAt = Date.now();
  const game = {
    titleId: "A",
    title: "Game",
    platform: "PS5",
    imageUrl: "icon",
  };
  const data = {
    onlineStatus: "online",
    game,
    lastOnlineDate: "private",
    availability: "available",
    fetchedAt: "private",
  };
  const recent = {
    title: "old",
    firstPlayedDateTime: "private",
    lastPlayedDateTime: "private",
    titleIds: ["A", "B"],
    imageUrl: "wide",
    playDuration: "PT1H",
  };
  entries.set("psn:presence:snapshot", { fetchedAt, data });
  entries.set("psn:recent:game", {
    fetchedAt: fetchedAt - 31 * 60 * 1000,
    failUntil: fetchedAt + 60000,
    data: recent,
  });
  const read = async () => (await request("/api/presence")).json();
  assert.deepEqual(await read(), {
    onlineStatus: "online",
    game: {
      title: "Game",
      platform: "PS5",
      imageUrl: "icon",
      playDuration: null,
    },
  });
  data.onlineStatus = "offline";
  assert.deepEqual(await read(), { onlineStatus: "offline", game: null });
  assert.equal(upstream.mock.callCount(), 0);
});

test("PSN presence enriches only the exact edition, including after a console switch", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  const { entries, request, upstream } = f;
  const ps4 = "CUSA00001_00";
  const ps5 = "PPSA00001_00";
  const playing = {
    titleName: "当前游戏",
    npTitleId: ps4,
    launchPlatform: "PS4",
    npTitleIconUrl: "icon",
  };
  const recent = {
    titleId: ps4,
    name: "Previous title",
    playDuration: "PT90H",
    concept: {
      titleIds: [ps4, ps5],
      media: { images: [{ type: "SIXTEEN_BY_NINE_BANNER", url: "banner" }] },
    },
  };
  upstream.mock.mockImplementation(async (url) =>
    Response.json(
      url.includes("basicPresences")
        ? {
            basicPresence: {
              primaryPlatformInfo: { onlineStatus: "online" },
              gameTitleInfoList: [playing],
            },
          }
        : { titles: [recent] },
    ),
  );
  const read = async () => (await request("/api/presence")).json();
  const expected = {
    onlineStatus: "online",
    game: {
      title: "当前游戏",
      platform: "PS4",
      imageUrl: "banner",
      playDuration: "PT90H",
    },
  };
  assert.deepEqual(await read(), expected);
  assert.deepEqual(await read(), expected);
  assert.equal(upstream.mock.callCount(), 2);

  // Presence refreshes before the 30-minute recent game cache.
  playing.npTitleId = ps5;
  playing.launchPlatform = "PS5";
  entries.get("psn:presence:snapshot").fetchedAt -= 6 * 60 * 1000;
  assert.deepEqual(await read(), {
    onlineStatus: "online",
    game: {
      title: "当前游戏",
      platform: "PS5",
      imageUrl: "icon",
      playDuration: null,
    },
  });
  assert.equal(upstream.mock.callCount(), 3);
});

test("missing title IDs never match and idle presence has no game", async (t) => {
  const { entries, request } = fixture(t);
  const fetchedAt = Date.now();
  const game = {
    title: "Game",
    platform: null,
    imageUrl: "icon",
    titleId: null,
  };
  const data = { onlineStatus: "online", game };
  entries.set("psn:presence:snapshot", { fetchedAt, data });
  entries.set("psn:recent:game", {
    fetchedAt,
    data: { titleId: null, imageUrl: "private", playDuration: "PT1H" },
  });
  const read = async () => (await request("/api/presence")).json();
  assert.deepEqual(await read(), {
    onlineStatus: "online",
    game: {
      title: "Game",
      platform: null,
      imageUrl: "icon",
      playDuration: null,
    },
  });
  data.game = null;
  assert.deepEqual(await read(), { onlineStatus: "online", game: null });
});

test("a failed KV write cannot revive the previous PSN game after going offline", async (t) => {
  const f = fixture(t);
  mockPSN(f);
  const { entries, env, request, upstream } = f;
  t.mock.method(console, "error", () => {});
  const game = {
    title: "Game",
    titleId: "A",
    platform: "PS4",
    imageUrl: "icon",
  };
  entries.set("psn:presence:snapshot", {
    fetchedAt: Date.now() - 6 * 60 * 1000,
    data: { onlineStatus: "online", game },
  });
  entries.set("psn:recent:game", { fetchedAt: Date.now(), data: null });
  upstream.mock.mockImplementation(async () =>
    Response.json({ basicPresence: { onlineStatus: "offline" } }),
  );
  const put = t.mock.method(env.PSN_CACHE, "put");
  put.mock.mockImplementationOnce(async () => {
    throw new Error("KV unavailable");
  });
  const res = await request("/api/presence");
  assert.deepEqual(await res.json(), { onlineStatus: "offline", game: null });
  assert.equal(put.mock.callCount(), 1);
});

function alertFixture(t) {
  const f = fixture(t);
  f.env.RESEND_API_KEY = "mock";
  f.env.ALERT_EMAIL = "test@example.org";
  const emails = [];
  const logs = t.mock.method(console, "error", () => {});
  function respond(fn, send = () => Response.json({ id: "test" })) {
    f.upstream.mock.mockImplementation(async (url, init) => {
      if (new URL(url).hostname === "api.resend.com") {
        emails.push(init);
        return send();
      }
      return fn(url);
    });
  }
  return { ...f, respond, emails, logs };
}

test("transport, profile and KV failures do not trigger credential alerts or log raw errors", async (t) => {
  const { respond, refresh, entries, env, emails, logs } = alertFixture(t);
  respond(() => {
    throw new TypeError("private-token");
  });
  assert.equal((await refresh(owner, origin)).status, 502);
  entries.set("psn_auth_tokens", {
    accessToken: "mock",
    expiresAt: Date.now() + 3600000,
  });
  assert.equal((await refresh(owner, origin)).status, 502);
  entries.set("psn_auth_tokens", { refreshToken: "previous", expiresAt: 0 });
  env.PSN_CACHE.put = async () => {
    throw new Error("KV unavailable");
  };
  respond(() =>
    Response.json({ access_token: "a", refresh_token: "b", expires_in: 3600 }),
  );
  assert.equal((await refresh(owner, origin)).status, 502);
  assert.equal(emails.length, 0);
  assert.doesNotMatch(
    logs.mock.calls.flatMap((c) => c.arguments).join(" "),
    /private-token/,
  );
});

test("missing authorization redirect sends a neutral, deduplicated alert and preserves tokens", async (t) => {
  const { respond, refresh, emails, entries } = alertFixture(t);
  entries.set("psn_auth_tokens", { refreshToken: "previous", expiresAt: 0 });
  respond(() => Response.json({ error: "invalid_grant" }));
  assert.equal((await refresh(owner, origin)).status, 502);
  assert.equal(entries.get("psn_auth_tokens").refreshToken, "previous");
  assert.equal(emails.length, 1);
  assert.match(JSON.parse(emails[0].body).text, /PSN_NPSSO/);
  assert.match(
    new Headers(emails[0].headers).get("Idempotency-Key"),
    /^psn-auth-/,
  );
});

test("a valid token refresh persists the rotated credentials and only publishes the profile", async (t) => {
  const f = alertFixture(t);
  f.entries.set("psn_auth_tokens", { refreshToken: "old", expiresAt: 0 });
  f.respond((url) =>
    new URL(url).pathname.endsWith("/token")
      ? Response.json({
          access_token: "fresh",
          refresh_token: "rotated",
          expires_in: 3600,
        })
      : Response.json({
          profile: {
            onlineId: "me",
            avatarUrls: [{ avatarUrl: "https://example.org/a.png" }],
          },
          earnedTrophies: { platinum: 0, gold: 0, silver: 0, bronze: 0 },
          trophyTitles: [],
        }),
  );
  const res = await f.refresh(owner, origin);
  assert.equal(res.status, 200);
  assert.doesNotMatch(await res.text(), /rotated|fresh/);
  assert.equal(f.entries.get("psn_auth_tokens").refreshToken, "rotated");
  assert.equal(f.emails.length, 0);
});

const day = 86_400_000;

test("Cron reminds once at seven days, even after refresh or a retry beyond 24 hours", async (t) => {
  const f = alertFixture(t);
  const expiry = Date.parse("2027-02-20T00:00:00+08:00");
  let now = expiry - 7 * day - 1;
  t.mock.method(Date, "now", () => now);
  f.env.NPSSO_REMINDER_EMAIL = "daily@example.org";
  f.env.PSN_NPSSO = "private-npsso";
  f.entries.set("psn_auth_tokens", {
    accessToken: "private-access",
    refreshToken: "private-refresh",
    expiresAt: expiry,
    refreshExpiresAt: expiry,
  });
  f.respond(profileResponse);
  await worker.scheduled({}, f.env);
  now++;
  await f.refresh(owner, origin);
  assert.equal(f.emails.length, 0);
  await worker.scheduled({}, f.env);
  assert.equal(f.emails.length, 1);
  const [message] = f.emails;
  assert.equal(JSON.parse(message.body).to, "daily@example.org");
  assert.match(message.body, /2027-02-20/);
  assert.match(message.body, /wrangler secret put PSN_NPSSO/);
  assert.doesNotMatch(message.body, /private-/);
  assert.equal(
    new Headers(message.headers).get("Idempotency-Key"),
    "psn-refresh-expiry-2027-02-20",
  );

  now += 2 * day;
  const tokens = f.entries.get("psn_auth_tokens");
  tokens.expiresAt = now;
  f.respond((url) =>
    new URL(url).pathname.endsWith("/token")
      ? Response.json({
          access_token: "next",
          refresh_token: tokens.refreshToken,
          expires_in: 3600,
          refresh_token_expires_in: (expiry - now) / 1000 - 1,
        })
      : profileResponse(),
  );
  await worker.scheduled({}, f.env);
  assert.equal(f.entries.get("psn_auth_tokens").refreshExpiresAt, expiry);
  assert.equal(f.emails.length, 1);
});

test("new authorizations and rotated tokens get their own deadline and reminder", async (t) => {
  const f = alertFixture(t);
  let now = Date.parse("2026-12-22T12:00:00+08:00");
  t.mock.method(Date, "now", () => now);
  let token = "first";
  f.respond((url) => {
    const { pathname } = new URL(url);
    if (pathname.endsWith("/authorize"))
      return new Response(null, {
        status: 302,
        headers: { Location: "https://example.org/redirect/?code=test" },
      });
    if (!pathname.endsWith("/token")) return profileResponse();
    return Response.json({
      access_token: "test",
      refresh_token: token,
      expires_in: 3600,
      refresh_token_expires_in: 7 * 86400,
    });
  });
  await worker.scheduled({}, f.env);
  assert.equal(
    f.entries.get("psn_auth_tokens").refreshExpiresAt,
    now + 7 * day,
  );
  assert.equal(f.emails.length, 1);
  now += 60 * day;
  token = "second";
  await worker.scheduled({}, f.env);
  assert.equal(
    f.entries.get("psn_auth_tokens").refreshExpiresAt,
    now + 7 * day,
  );
  assert.equal(f.emails.length, 2);
});

test("legacy, invalid, expired and unconfigured reminders are skipped", async (t) => {
  const f = alertFixture(t);
  mockPSN(f);
  f.respond(profileResponse);
  const tokens = f.entries.get("psn_auth_tokens");
  for (const expiry of [
    undefined,
    NaN,
    Date.now(),
    Date.now() - 1,
    "invalid",
  ]) {
    tokens.refreshExpiresAt = expiry;
    await worker.scheduled({}, f.env);
  }
  tokens.refreshExpiresAt = Date.now() + day;
  delete f.env.ALERT_EMAIL;
  await worker.scheduled({}, f.env);
  f.env.ALERT_EMAIL = "test@example.org";
  delete f.env.RESEND_API_KEY;
  await worker.scheduled({}, f.env);
  assert.equal(f.emails.length, 0);
});

test("mail failure leaves the profile intact and retries the same reminder next Cron", async (t) => {
  const f = alertFixture(t);
  mockPSN(f);
  f.entries.get("psn_auth_tokens").refreshExpiresAt = Date.now() + 3 * day;
  f.respond(profileResponse, () =>
    Response.json({ message: "private-error" }, { status: 500 }),
  );
  await worker.scheduled({}, f.env);
  assert.ok(f.entries.has("psn:profile:data"));
  assert.equal(f.emails.length, 1);
  assert.doesNotMatch(
    JSON.stringify(f.logs.mock.calls.map((c) => c.arguments)),
    /private-error/,
  );
  f.respond(profileResponse);
  await worker.scheduled({}, f.env);
  await worker.scheduled({}, f.env);
  assert.equal(f.emails.length, 2);
  const keys = f.emails.map((m) =>
    new Headers(m.headers).get("Idempotency-Key"),
  );
  assert.ok(keys[0]);
  assert.equal(keys[0], keys[1]);
  assert.equal(f.emails[0].body, f.emails[1].body);
});

test("an unrelated profile failure does not suppress the reminder or mask the original error", async (t) => {
  const f = alertFixture(t);
  mockPSN(f);
  f.entries.get("psn_auth_tokens").refreshExpiresAt = Date.now() + day;
  f.respond(() => {
    throw new Error("offline");
  });
  await assert.rejects(worker.scheduled({}, f.env), /PSN profile/);
  assert.equal(f.emails.length, 1);
  assert.match(JSON.parse(f.emails[0].body).subject, /NPSSO/);
});
