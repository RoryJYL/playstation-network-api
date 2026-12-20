import {
  getProfileFromUserName,
  getTitleTrophies,
  getUserTitles,
  getUserTrophiesEarnedForTitle,
  getUserTrophyProfileSummary,
} from "psn-api";
import type { PSNProfileData } from "../types";
import { getHeaderOverrides } from "../utils/header-overrides";
import { sleep } from "../utils/rate-limiter";
import { getValidAccessToken } from "./auth";
import { libraryByTrophySet } from "./game-library";
import {
  getPlatinumGamesIndex,
  getTrophyDetails,
  type PlatinumGameIndexEntry,
  saveTrophyDetails,
  type TrophyDetails,
  updatePlatinumGamesIndex,
} from "./trophy-cache";

/**
 * Refresh trophy details for games whose cached data is stale (incremental update)
 *
 * A game is stale when it's new to the index, or when PSN's
 * lastUpdatedDateTime differs from the cached earnedDate — e.g. DLC
 * trophies earned after the platinum made the cached details outdated.
 */
async function refreshStalePlatinumGamesTrophies(
  kv: KVNamespace,
  accessToken: string,
  currentGames: PlatinumGameIndexEntry[],
): Promise<Map<string, TrophyDetails>> {
  const fresh = new Map<string, TrophyDetails>();
  const headerOverrides = getHeaderOverrides();
  const index = await getPlatinumGamesIndex(kv);
  const previous = new Map(index.games.map((g) => [g.npCommunicationId, g]));
  const staleGames = currentGames.filter((game) => {
    const cached = previous.get(game.npCommunicationId);
    return (
      !cached ||
      new Date(cached.earnedDate).getTime() !==
        new Date(game.earnedDate).getTime()
    );
  });

  if (staleGames.length === 0) {
    // 游戏库可以单独改名、换图，不需要重新抓奖杯。
    const changed = currentGames.some((game) => {
      const old = previous.get(game.npCommunicationId);
      return old?.title !== game.title || old?.iconUrl !== game.iconUrl;
    });
    if (changed || index.games.length !== currentGames.length)
      await updatePlatinumGamesIndex(kv, currentGames);
    return fresh;
  }

  console.log(`发现 ${staleGames.length} 个游戏需要更新奖杯详情...`);
  const failedGames: string[] = [];

  for (const game of staleGames) {
    try {
      console.log(`正在获取 ${game.title} 的奖杯详情...`);

      // Fetch both trophy metadata and user's earned status
      const [titleTrophies, userTrophies] = await Promise.all([
        getTitleTrophies({ accessToken }, game.npCommunicationId, "all", {
          npServiceName: game.npServiceName,
          headerOverrides,
        }),
        getUserTrophiesEarnedForTitle(
          { accessToken },
          "me",
          game.npCommunicationId,
          "all",
          {
            npServiceName: game.npServiceName,
            headerOverrides,
          },
        ),
      ]);

      // Merge trophy metadata with earned status
      const completeTrophies = titleTrophies.trophies.map((titleTrophy) => {
        const userTrophy = userTrophies.trophies.find(
          (ut) => ut.trophyId === titleTrophy.trophyId,
        );
        return {
          ...titleTrophy, // trophyName, trophyDetail, trophyIconUrl, trophyType
          ...userTrophy, // earned, earnedDateTime, trophyEarnedRate, trophyRare
        };
      });

      const details: TrophyDetails = {
        trophies: completeTrophies,
        gameInfo: {
          title: game.title,
          iconUrl: game.iconUrl || "",
          earnedDate: game.earnedDate,
        },
        updatedAt: new Date().toISOString(),
      };

      await saveTrophyDetails(kv, game.npCommunicationId, details);
      fresh.set(game.npCommunicationId, details);

      // Rate limiting: 300ms delay between requests
      if (staleGames.indexOf(game) < staleGames.length - 1) {
        await sleep(300);
      }
    } catch {
      console.error("PSN trophy details unavailable");
      failedGames.push(game.npCommunicationId);
    }
  }

  // Update index with all current games (excluding failed ones).
  // Failed games are dropped from the index so they get retried on the
  // next run — keeping their stale entry would hide the change forever.
  const successGames = currentGames.filter(
    (game) => !failedGames.includes(game.npCommunicationId),
  );
  await updatePlatinumGamesIndex(kv, successGames);
  console.log(
    `索引已更新，共 ${successGames.length} 个白金游戏，失败 ${failedGames.length} 个`,
  );
  return fresh;
}

export async function fetchPSNProfile(
  kv: KVNamespace,
  npsso: string,
): Promise<PSNProfileData> {
  const accessToken = await getValidAccessToken(kv, npsso);
  let stage = "upstream";
  try {
    const headerOverrides = getHeaderOverrides();

    const [{ profile: userProfile }, trophySummary, titlesResponse] =
      await Promise.all([
        getProfileFromUserName({ accessToken }, "me"),
        getUserTrophyProfileSummary({ accessToken }, "me", { headerOverrides }),
        getUserTitles({ accessToken }, "me", {
          limit: 800,
          headerOverrides,
        }),
      ]);

    const platinums = titlesResponse.trophyTitles.filter(
      (title) => title.earnedTrophies.platinum > 0 && !title.hiddenFlag,
    );
    const library = platinums.length
      ? await libraryByTrophySet(kv, accessToken).catch(() => {
          console.warn("PSN library unavailable, using trophy metadata");
          return null;
        })
      : null;
    const platinumGames = platinums.map((title) => {
      const game = library?.get(title.npCommunicationId);
      return {
        title: game?.name?.trim() || title.trophyTitleName,
        iconUrl: game?.image?.url?.trim() || title.trophyTitleIconUrl,
        earnedDate: title.lastUpdatedDateTime,
        earnedTrophies: title.earnedTrophies,
        platform: title.trophyTitlePlatform,
        progress: title.progress,
        npCommunicationId: title.npCommunicationId,
        npServiceName: title.npServiceName,
      };
    });

    // Incremental update: detect and fetch new platinum games' trophy details
    const currentGames: PlatinumGameIndexEntry[] = platinumGames.map(
      (game) => ({
        npCommunicationId: game.npCommunicationId,
        title: game.title,
        iconUrl: game.iconUrl,
        earnedDate: game.earnedDate,
        npServiceName: game.npServiceName,
      }),
    );

    stage = "trophy cache";
    const fresh = await refreshStalePlatinumGamesTrophies(
      kv,
      accessToken,
      currentGames,
    );

    // KV may still return the old value immediately after a successful write.
    const platinumGamesWithDetails = await Promise.all(
      platinumGames.map(async (game) => {
        const details =
          fresh.get(game.npCommunicationId) ??
          (await getTrophyDetails(kv, game.npCommunicationId));
        return {
          ...game,
          trophyDetails: details
            ? {
                trophies: details.trophies.filter((trophy) => trophy.earned),
                updatedAt: details.updatedAt,
              }
            : undefined,
        };
      }),
    );

    stage = "profile data";
    // avatar url is http, need to convert to https
    const avatarUrl = userProfile.avatarUrls[0].avatarUrl.replace(
      "http://",
      "https://",
    );

    return {
      onlineId: userProfile.onlineId || "Unknown",
      avatarUrl,
      totalTrophies:
        trophySummary.earnedTrophies.bronze +
        trophySummary.earnedTrophies.silver +
        trophySummary.earnedTrophies.gold +
        trophySummary.earnedTrophies.platinum,
      bronzeTrophies: trophySummary.earnedTrophies.bronze,
      silverTrophies: trophySummary.earnedTrophies.silver,
      goldTrophies: trophySummary.earnedTrophies.gold,
      platinumTrophies: trophySummary.earnedTrophies.platinum,
      platinumGames: platinumGamesWithDetails,
    };
  } catch {
    throw new Error(`PSN profile collection failed (${stage})`);
  }
}
