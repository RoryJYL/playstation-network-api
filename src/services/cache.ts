import type { PSNProfileData } from "../types";

const CACHE_KEY = "psn:profile:data";

interface CachedData {
  data: PSNProfileData;
  timestamp: number;
}

// earnedDate tracks trophy-set changes (including DLC) for the cache index.
// Only the platinum trophy itself tells us when this game was completed.
export function orderPlatinums(profile: PSNProfileData) {
  const games = profile.platinumGames ?? [];
  for (const game of games) {
    const trophies = game.trophyDetails?.trophies as
      | { earned?: boolean; trophyType?: string; earnedDateTime?: string }[]
      | undefined;
    const date = trophies?.find(
      (t) => t.earned && t.trophyType === "platinum",
    )?.earnedDateTime;
    game.completedAt =
      date && Date.parse(date) > 0 ? new Date(date).toISOString() : null;
  }
  games.sort(
    (a, b) =>
      (b.completedAt ?? "").localeCompare(a.completedAt ?? "") ||
      a.npCommunicationId.localeCompare(b.npCommunicationId),
  );
  return profile;
}

export async function getCachedProfile(
  kv: KVNamespace,
): Promise<CachedData | null> {
  const cached = await kv.get<CachedData>(CACHE_KEY, "json");

  if (!cached) {
    return null;
  }

  orderPlatinums(cached.data);
  return cached;
}

export async function setCachedProfile(
  kv: KVNamespace,
  data: PSNProfileData,
): Promise<void> {
  const cached: CachedData = {
    data,
    timestamp: Date.now(),
  };

  await kv.put(CACHE_KEY, JSON.stringify(cached));
}
