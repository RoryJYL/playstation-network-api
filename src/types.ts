import type { Context } from "hono";
import { z } from "zod";

export type AppContext = Context<{ Bindings: Env }>;

export const PSNProfile = z.object({
  onlineId: z.string(),
  avatarUrl: z.string(),
  totalTrophies: z.number(),
  bronzeTrophies: z.number(),
  silverTrophies: z.number(),
  goldTrophies: z.number(),
  platinumTrophies: z.number(),
  platinumGames: z.array(
    z.object({
      title: z.string(),
      iconUrl: z.string(),
      earnedDate: z.string(),
      completedAt: z.string().nullable().optional(),
      earnedTrophies: z.object({
        bronze: z.number(),
        silver: z.number(),
        gold: z.number(),
        platinum: z.number(),
      }),
      platform: z.string(),
      progress: z.number(),
      npCommunicationId: z.string(),
      trophyDetails: z
        .object({
          trophies: z.array(z.unknown()),
          gameInfo: z.object({
            title: z.string(),
            iconUrl: z.string(),
            earnedDate: z.string(),
          }),
          updatedAt: z.string(),
        })
        .optional(), // Optional: may not be cached yet
    }),
  ),
});

export type PSNProfileData = z.infer<typeof PSNProfile>;

export const PSNPresence = z.object({
  onlineStatus: z.string(),
  availability: z.string(),
  platform: z.string().nullable(),
  lastOnlineDate: z.string().nullable(),
  game: z
    .object({
      title: z.string(),
      imageUrl: z.string().nullable(),
      platform: z.string().nullable(),
      titleId: z.string().nullable(),
    })
    .nullable(),
  recentGame: z
    .object({
      title: z.string(),
      imageUrl: z.string().nullable(),
      platform: z.string().nullable(),
      lastPlayedDateTime: z.string(),
      firstPlayedDateTime: z.string(),
      playDuration: z.string().nullable(),
      titleIds: z.array(z.string()),
    })
    .nullable(),
  fetchedAt: z.string(),
});

export type PSNPresenceData = z.infer<typeof PSNPresence>;

/** 在线状态部分（不含最近玩的游戏，两者缓存周期不同） */
export type PSNPresenceCore = Omit<PSNPresenceData, "recentGame">;
export type PSNRecentGame = NonNullable<PSNPresenceData["recentGame"]>;
