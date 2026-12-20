import { getBasicPresence, getUserPlayedGames } from "psn-api";
import type { PSNPresenceData } from "../types";
import { getValidAccessToken } from "./auth";

const PRESENCE_KEY = "psn:presence:snapshot";
const RECENT_KEY = "psn:recent:game";

/** 在线状态快照最长复用时间：5 分钟内不重复打 PSN */
const PRESENCE_TTL_MS = 5 * 60 * 1000;
/** 最近玩的游戏变化慢，30 分钟够了 */
const RECENT_TTL_MS = 30 * 60 * 1000;
/** 拉取失败后的冷却时间，避免把 PSN 打到 429 */
const FAIL_COOLDOWN_MS = 5 * 60 * 1000;
/**
 * 在线状态的最大可信年龄。
 *
 * 「正在玩」是此刻发生的事，不是历史。PSN 挂了或 NPSSO 过期后如果一直把
 * 上一份快照当现状展示，博客就会长期挂着一个假的状态，比不显示糟得多。
 */
const PRESENCE_STALE_MS = 15 * 60 * 1000;

// 两份快照独立刷新，版本 ID 只在服务端用于匹配。
interface PSNPresenceCore {
  onlineStatus: "online" | "offline";
  game: {
    titleId: string | null;
    title: string;
    platform: string | null;
    imageUrl: string | null;
  } | null;
}

interface PSNRecentGame {
  titleId: string;
  imageUrl: string | null;
  playDuration: string | null;
}

interface Snapshot<T> {
  data: T | null;
  fetchedAt: number;
  failUntil?: number;
}

async function readSnapshot<T>(
  kv: KVNamespace,
  key: string,
): Promise<Snapshot<T> | null> {
  return kv.get<Snapshot<T>>(key, "json");
}

async function writeSnapshot<T>(
  kv: KVNamespace,
  key: string,
  snapshot: Snapshot<T>,
): Promise<void> {
  try {
    await kv.put(key, JSON.stringify(snapshot), { expirationTtl: 3600 });
  } catch {
    // 写入失败也要使用已取得的最新状态，不能把之前的游戏重新公开。
    console.error("Failed to cache PSN presence snapshot");
  }
}

/** 拉取失败：保留旧数据，但写入冷却期，避免把 PSN 打到 429 */
async function markFailed<T>(
  kv: KVNamespace,
  key: string,
  previous: Snapshot<T> | null,
  now: number,
): Promise<Snapshot<T>> {
  const next: Snapshot<T> = {
    data: previous?.data ?? null,
    fetchedAt: previous?.fetchedAt ?? 0,
    failUntil: now + FAIL_COOLDOWN_MS,
  };
  await writeSnapshot(kv, key, next);
  return next;
}

/** 快照过期、或从未成功拉取过，都需要刷新 */
function needsRefresh<T>(
  snapshot: Snapshot<T> | null,
  ttl: number,
  now: number,
): boolean {
  if (!snapshot) return true;
  if (snapshot.failUntil && now < snapshot.failUntil) return false;
  return now - snapshot.fetchedAt >= ttl;
}

function normalizePlatform(platform?: string): "PS5" | "PS4" | null {
  if (!platform) return null;
  const key = platform.toUpperCase().replace(/\s/g, "");
  if (key === "PS5") return "PS5";
  if (key === "PS4") return "PS4";
  return null;
}

function toCore(
  raw: Awaited<ReturnType<typeof getBasicPresence>>,
): PSNPresenceCore {
  const presence = raw?.basicPresence;
  const status =
    presence?.primaryPlatformInfo?.onlineStatus ?? presence?.onlineStatus;
  if (status !== "online") return { onlineStatus: "offline", game: null };
  const playing = presence?.gameTitleInfoList?.[0];

  return {
    onlineStatus: "online",
    game: playing
      ? {
          title: playing.titleName,
          imageUrl: playing.conceptIconUrl ?? playing.npTitleIconUrl ?? null,
          platform:
            normalizePlatform(playing.launchPlatform ?? playing.format) ?? null,
          titleId: playing.npTitleId ?? null,
        }
      : null,
  };
}

function toRecentGame(
  raw: Awaited<ReturnType<typeof getUserPlayedGames>>,
): PSNRecentGame | null {
  const game = raw?.titles?.[0];
  if (!game?.titleId) return null;

  // 按展示效果排序取图：16:9 宽幅 > 4:3 banner > 方形图标
  const images = game.concept?.media?.images ?? [];
  const artwork =
    images.find((image) => image.type === "SIXTEEN_BY_NINE_BANNER") ??
    images.find((image) => image.type === "FOUR_BY_THREE_BANNER");

  return {
    titleId: game.titleId,
    imageUrl: artwork?.url ?? game.imageUrl ?? null,
    playDuration: game.playDuration ?? null,
  };
}

function publicPresence(
  { onlineStatus, game }: PSNPresenceCore,
  recent: PSNRecentGame | null,
): PSNPresenceData {
  if (onlineStatus !== "online" || !game) return { onlineStatus, game: null };

  // 同一 concept 下可有多个版本。旧快照只有 titleIds，无法确认时长属于哪个版本。
  const match =
    game.titleId && game.titleId === recent?.titleId ? recent : null;
  return {
    onlineStatus,
    game: {
      title: game.title,
      platform: game.platform,
      imageUrl: match?.imageUrl ?? game.imageUrl,
      playDuration: match?.playDuration ?? null,
    },
  };
}

async function refreshPresence(
  kv: KVNamespace,
  accessToken: string,
  previous: Snapshot<PSNPresenceCore> | null,
  now: number,
): Promise<Snapshot<PSNPresenceCore>> {
  try {
    const data = toCore(await getBasicPresence({ accessToken }, "me"));
    const next: Snapshot<PSNPresenceCore> = { data, fetchedAt: now };
    await writeSnapshot(kv, PRESENCE_KEY, next);
    return next;
  } catch {
    console.error("Failed to fetch PSN presence");
    return markFailed(kv, PRESENCE_KEY, previous, now);
  }
}

async function refreshRecentGame(
  kv: KVNamespace,
  accessToken: string,
  previous: Snapshot<PSNRecentGame> | null,
  now: number,
): Promise<Snapshot<PSNRecentGame>> {
  try {
    const data = toRecentGame(
      await getUserPlayedGames({ accessToken }, "me", { limit: 1, offset: 0 }),
    );
    const next: Snapshot<PSNRecentGame> = { data, fetchedAt: now };
    await writeSnapshot(kv, RECENT_KEY, next);
    return next;
  } catch {
    // 最近玩的游戏只是锦上添花，失败不影响在线状态
    console.error("Failed to fetch recently played games");
    return markFailed(kv, RECENT_KEY, previous, now);
  }
}

/**
 * 返回在线状态和当前游戏。命中缓存直接返回，否则向 PSN 拉取。
 *
 * 任何一次失败（包括拿不到令牌）都会进入冷却期，保证访客量不会把 PSN 打到
 * 429；数据太旧或压根拿不到时返回 null，让前端把整块藏起来。
 */
export async function getPresence(
  kv: KVNamespace,
  npsso: string,
): Promise<PSNPresenceData | null> {
  const now = Date.now();
  let presenceSnapshot = await readSnapshot<PSNPresenceCore>(kv, PRESENCE_KEY);
  let recentSnapshot = await readSnapshot<PSNRecentGame>(kv, RECENT_KEY);

  const refreshPresenceNeeded = needsRefresh(
    presenceSnapshot,
    PRESENCE_TTL_MS,
    now,
  );
  const refreshRecentNeeded = needsRefresh(recentSnapshot, RECENT_TTL_MS, now);

  if (refreshPresenceNeeded || refreshRecentNeeded) {
    const accessToken = await getValidAccessToken(kv, npsso).catch(() => {
      console.error("Failed to obtain PSN access token");
      return null;
    });

    if (accessToken) {
      if (refreshPresenceNeeded) {
        presenceSnapshot = await refreshPresence(
          kv,
          accessToken,
          presenceSnapshot,
          now,
        );
      }
      if (refreshRecentNeeded) {
        recentSnapshot = await refreshRecentGame(
          kv,
          accessToken,
          recentSnapshot,
          now,
        );
      }
    } else {
      // 令牌拿不到也要进冷却期：否则 fetchedAt 原地不动，每个访客都会把 PSN
      // 的 auth 端点再打一遍，正是我们想避免的那种流量。
      presenceSnapshot = await markFailed(
        kv,
        PRESENCE_KEY,
        presenceSnapshot,
        now,
      );
      recentSnapshot = await markFailed(kv, RECENT_KEY, recentSnapshot, now);
    }
  }

  if (!presenceSnapshot?.data) return null;

  if (now - presenceSnapshot.fetchedAt > PRESENCE_STALE_MS) {
    console.warn("PSN presence data is stale, hiding it");
    return null;
  }

  return publicPresence(presenceSnapshot.data, recentSnapshot?.data ?? null);
}
