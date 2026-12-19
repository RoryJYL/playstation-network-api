import { WorkerEntrypoint } from "cloudflare:workers";
import {
  getPurchasedGames,
  getUserPlayedGames,
  getUserTitles,
  getUserTrophiesEarnedForTitle,
} from "psn-api";
import { allPages } from "./context-pages";
import { getValidAccessToken } from "./services/auth";
import { getHeaderOverrides } from "./utils/header-overrides";

function seconds(duration?: string) {
  const m = duration?.match(
    /^P(?:(\d+)D)?T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+(?:\.\d+)?)S)?$/,
  );
  if (!m || !m.slice(1).some(Boolean)) return null;
  return Math.floor(
    Number(m[1] || 0) * 86400 +
      Number(m[2] || 0) * 3600 +
      Number(m[3] || 0) * 60 +
      Number(m[4] || 0),
  );
}

async function played(accessToken: string) {
  const titles = await allPages(
    100,
    async (offset, limit) => {
      const { titles, totalItemCount, nextOffset } = await getUserPlayedGames(
        { accessToken },
        "me",
        // PSN includes media apps in play history unless categories are specified.
        { limit, offset, categories: "ps5_native_game,ps4_game,pspc_game" },
      );
      return { items: titles, totalItemCount, nextOffset };
    },
    (g) => g.titleId,
  );
  if (!titles?.length) return null;
  return titles.map((g) => ({
    id: g.titleId,
    title: g.localizedName || g.name,
    seconds: seconds(g.playDuration),
    first: Date.parse(g.firstPlayedDateTime) || null,
    last: Date.parse(g.lastPlayedDateTime) || null,
    launches: g.playCount,
  }));
}

async function awards(accessToken: string, since: number) {
  const trophyTitles = await allPages(
    800,
    async (offset, limit) => {
      const { trophyTitles, totalItemCount, nextOffset } = await getUserTitles(
        { accessToken },
        "me",
        { limit, offset, headerOverrides: getHeaderOverrides() },
      );
      return { items: trophyTitles, totalItemCount, nextOffset };
    },
    (t) => t.npCommunicationId,
  );
  if (!trophyTitles?.length) return null;
  // A newly started game can earn several trophies before the next sample.
  // Only ask for timestamps on titles that changed since our last success.
  const changed = trophyTitles.filter(
    (t) =>
      since > 0 && !t.hiddenFlag && Date.parse(t.lastUpdatedDateTime) > since,
  );
  const times = new Map<string, number[]>();
  for (const t of changed) {
    const result = await getUserTrophiesEarnedForTitle(
      { accessToken },
      "me",
      t.npCommunicationId,
      "all",
      {
        npServiceName: t.npServiceName,
        headerOverrides: getHeaderOverrides(),
      },
    ).catch(() => null);
    if (result?.trophies)
      times.set(
        t.npCommunicationId,
        result.trophies.flatMap((x) =>
          x.earned && x.earnedDateTime ? [Date.parse(x.earnedDateTime)] : [],
        ),
      );
  }
  return trophyTitles
    .filter((t) => !t.hiddenFlag)
    .map((t) => ({
      id: t.npCommunicationId,
      title: t.trophyTitleName,
      unlocked: times.get(t.npCommunicationId),
      earned: Object.values(t.earnedTrophies).reduce((sum, n) => sum + n, 0),
      total: Object.values(t.definedTrophies).reduce((sum, n) => sum + n, 0),
      platinum: t.earnedTrophies.platinum,
      last: Date.parse(t.lastUpdatedDateTime) || null,
    }));
}

// This list contains entitlements, including subscriptions and preorders.
// The order is activation date descending. Never interpret it as a payment.
async function library(accessToken: string) {
  const games = await allPages(
    100,
    async (start, size) => {
      const { data } = await getPurchasedGames(
        { accessToken },
        { start, size },
      );
      return { items: data.purchasedTitlesRetrieve.games };
    },
    (g) => g.entitlementId || g.productId || g.titleId,
  );
  if (!games?.length) return null;
  return games.map((g) => ({
    id: g.entitlementId || g.productId || g.titleId,
    title: g.name,
    kind: g.isPreOrder
      ? "预购"
      : g.membership === "PS_PLUS"
        ? "PS Plus"
        : "授权",
  }));
}

// Named entrypoint only. The public Hono router never exposes this snapshot.
export class GameContext extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const token = await getValidAccessToken(
      this.env.PSN_CACHE,
      this.env.PSN_NPSSO,
    );
    const [games, progress, catalog] = await Promise.all([
      played(token).catch(() => null),
      awards(token, Number(request.headers.get("X-Awards-Since"))).catch(
        () => null,
      ),
      library(token).catch(() => null),
    ]);
    return Response.json({ games, awards: progress, library: catalog });
  }
}
