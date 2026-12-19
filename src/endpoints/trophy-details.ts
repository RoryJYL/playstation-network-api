import { OpenAPIRoute } from "chanfana";
import { z } from "zod";
import { getCachedProfile } from "../services/cache";
import { getTrophyDetails } from "../services/trophy-cache";
import type { AppContext } from "../types";

const idSchema = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);

export class TrophyDetailsGet extends OpenAPIRoute {
  schema = {
    tags: ["PSN Trophy"],
    summary: "Get detailed trophy information for a specific game",
    request: {
      params: z.object({
        npCommunicationId: idSchema,
      }),
    },
    responses: {
      "400": { description: "Invalid game identifier" },
      "200": {
        description: "Trophy details retrieved successfully",
        content: {
          "application/json": {
            schema: z.object({
              trophies: z.any().describe("Full trophy data from PSN API"),
              gameInfo: z.object({
                title: z.string(),
                iconUrl: z.string(),
                earnedDate: z.string(),
              }),
              updatedAt: z.string(),
            }),
          },
        },
      },
      "404": {
        description: "Trophy details not found",
        content: {
          "application/json": {
            schema: z.object({
              error: z.string(),
            }),
          },
        },
      },
    },
  };

  async handle(c: AppContext) {
    c.header("Cache-Control", "no-store");
    const id = idSchema.safeParse(c.req.param("npCommunicationId"));
    if (!id.success) return c.json({ error: "Invalid game identifier" }, 400);

    // The published profile controls visibility. Detail caches and sync indexes
    // can outlive a game or be updated independently of the profile.
    const kv = c.env.PSN_CACHE;
    const profile = await getCachedProfile(kv);
    const npCommunicationId = id.data;
    const game = profile?.data.platinumGames?.find(
      (g) => g.npCommunicationId === npCommunicationId,
    );
    if (!game) return c.json({ error: "Details not found" }, 404);
    const details = await getTrophyDetails(kv, npCommunicationId);
    if (!details) return c.json({ error: "Details not found" }, 404);
    return c.json({
      ...details,
      gameInfo: {
        ...details.gameInfo,
        title: game.title,
        iconUrl: game.iconUrl || details.gameInfo.iconUrl,
      },
    });
  }
}
