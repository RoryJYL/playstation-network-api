import { OpenAPIRoute } from "chanfana";
import { getCachedProfile } from "../services/cache";
import { refreshPSNProfile } from "../services/profile";
import { type AppContext, PSNProfile, type PSNProfileData } from "../types";

const responses = {
  "200": {
    description: "PSN profile data",
    content: { "application/json": { schema: PSNProfile } },
  },
  "502": { description: "PSN profile unavailable" },
};

export class PSNProfileGet extends OpenAPIRoute {
  schema = {
    tags: ["PSN"],
    summary: "Get PSN profile with trophy statistics",
    responses,
  };

  async handle(c: AppContext) {
    c.header("Cache-Control", "no-store");
    const cached = await getCachedProfile(c.env.PSN_CACHE);
    const ttl = Number(c.env.CACHE_TTL_SECONDS) || 86400;
    if (cached && Date.now() - cached.timestamp <= ttl * 1000) {
      return c.json(cached.data);
    }
    return refresh(c, cached?.data);
  }
}

export class PSNProfileRefresh extends OpenAPIRoute {
  schema = {
    tags: ["Admin"],
    summary: "Refresh the cached PSN profile",
    responses,
  };

  handle(c: AppContext) {
    return refresh(c);
  }
}

async function refresh(c: AppContext, fallback?: PSNProfileData) {
  if (!c.env.PSN_NPSSO) {
    return c.json({ error: "PSN_NPSSO not configured" }, 500);
  }
  try {
    return c.json(await refreshPSNProfile(c.env));
  } catch (error) {
    console.error("Failed to fetch PSN profile", error);
    if (fallback) return c.json(fallback);
    return c.json({ error: "Failed to fetch PSN profile" }, 502);
  }
}
