import { WorkerEntrypoint } from "cloudflare:workers";
import { getCachedProfile } from "./services/cache";
import { refreshPSNProfile } from "./services/profile";
import type { PSNProfileData } from "./types";

function summary(profile: PSNProfileData, refreshedAt: number) {
  const games = profile.platinumGames;
  return Response.json({
    refreshedAt,
    latestTitle: games[0]?.title ?? null,
    records: games.map((g) => [
      g.npCommunicationId,
      g.completedAt,
      Object.values(g.earnedTrophies).reduce((total, n) => total + n, 0),
    ]),
  });
}

// Only the GameAdmin service binding can reach this entrypoint.
export class GameAdmin extends WorkerEntrypoint<Env> {
  async fetch(request: Request) {
    const path = new URL(request.url).pathname;
    if (request.method === "GET" && path === "/summary") {
      const cache = await getCachedProfile(this.env.PSN_CACHE);
      return cache ? summary(cache.data, cache.timestamp) : Response.json(null);
    }
    if (request.method !== "POST" || path !== "/refresh")
      return new Response(null, { status: 404 });
    if (!this.env.PSN_NPSSO) return new Response(null, { status: 503 });
    const profile = await refreshPSNProfile(this.env);
    return summary(profile, Date.now());
  }
}
