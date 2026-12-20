import { OpenAPIRoute } from "chanfana";
import type { Context } from "hono";
import { z } from "zod";
import { getPresence } from "../services/presence";
import { PSNPresence } from "../types";

export class PSNPresenceGet extends OpenAPIRoute {
  schema = {
    tags: ["PSN"],
    summary: "Get PSN online status and currently playing game",
    responses: {
      "200": {
        description: "Presence snapshot (cached up to 5 minutes)",
        content: {
          "application/json": {
            schema: PSNPresence.nullable(),
          },
        },
      },
      "500": {
        description: "PSN_NPSSO not configured",
        content: {
          "application/json": {
            schema: z.object({ error: z.string() }),
          },
        },
      },
    },
  };

  async handle(c: Context<{ Bindings: Env }>) {
    const npsso = c.env.PSN_NPSSO;
    if (!npsso) {
      return c.json({ error: "PSN_NPSSO not configured" }, 500);
    }

    const presence = await getPresence(c.env.PSN_CACHE, npsso);

    // 数据本身就有 5 分钟 KV 窗口，再叠一层缓存只会让状态更陈旧。
    // workers.dev 也没有可供 Cache-Control 命中的共享缓存层。
    c.header("Cache-Control", "no-store");

    // schema 不只是写给 OpenAPI 看的：它能拓住从 psn-api 一路传下来的 any。
    // 校验不过只降级为 null（前端藏掉卡片），不该把整页拖下水。
    const parsed = PSNPresence.nullable().safeParse(presence);
    if (!parsed.success) {
      console.error("PSN presence shape mismatch", parsed.error);
      return c.json(null);
    }

    return c.json(parsed.data);
  }
}
