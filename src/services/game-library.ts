import {
  getRecentlyPlayedGames,
  getUserTrophiesForSpecificTitle,
  type RecentlyPlayedGame,
} from "psn-api";

const LINKS_KEY = "psn:library:trophy-sets";
const BATCH_SIZE = 5;

type TrophySets = Record<string, { ids: string[]; lastPlayed?: string }>;

// 已匹配的 ID 不随封面变化。没有奖杯的游戏等再次游玩后再查。
// 每轮只请求一批，KV 为空也不会在 Worker 里全量扫描。
async function linkNewGames(
  kv: KVNamespace,
  accessToken: string,
  games: RecentlyPlayedGame[],
  links: TrophySets,
) {
  const pending = new Map<string, string>();
  for (const { titleId, lastPlayedDateTime } of games) {
    const known = links[titleId];
    if (!titleId || known?.ids.length) continue;
    if (known && known.lastPlayed === lastPlayedDateTime) continue;
    pending.set(titleId, lastPlayedDateTime);
    if (pending.size === BATCH_SIZE) break;
  }
  if (!pending.size) return;

  const { titles } = await getUserTrophiesForSpecificTitle(
    { accessToken },
    "me",
    {
      npTitleIds: [...pending.keys()].join(","),
    },
  );
  // PSN 不保证按请求顺序返回。缺失的结果不写入缓存。
  for (const { npTitleId, trophyTitles } of titles) {
    if (!pending.has(npTitleId)) continue;
    const ids = (trophyTitles ?? []).map((t) => t.npCommunicationId);
    links[npTitleId] = ids.length
      ? { ids }
      : { ids, lastPlayed: pending.get(npTitleId) };
  }
  if (titles.length) await kv.put(LINKS_KEY, JSON.stringify(links));
}

export async function libraryByTrophySet(kv: KVNamespace, accessToken: string) {
  // 游戏库的图和标题跟随账号语言。每次刷新都重新取，改名、换图不依赖新奖杯。
  const { data } = await getRecentlyPlayedGames(
    { accessToken },
    { limit: 100 },
  );
  const games = data.gameLibraryTitlesRetrieve.games;
  const links = (await kv.get<TrophySets>(LINKS_KEY, "json")) ?? {};
  await linkNewGames(kv, accessToken, games, links).catch(() =>
    console.warn("PSN library trophy lookup failed, using existing links"),
  );

  const library = new Map<string, RecentlyPlayedGame>();
  for (const game of games) {
    for (const id of links[game.titleId]?.ids ?? []) {
      // 多个版本共用同一奖杯组时优先最近玩的版本。
      if (!library.has(id)) library.set(id, game);
    }
  }
  return library;
}
