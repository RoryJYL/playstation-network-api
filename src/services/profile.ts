import { PSNAuthError } from "./auth";
import { orderPlatinums, setCachedProfile } from "./cache";
import { sendAuthAlert } from "./email";
import { fetchPSNProfile } from "./psn";

export async function refreshPSNProfile(env: Env) {
  try {
    const profile = orderPlatinums(
      await fetchPSNProfile(env.PSN_CACHE, env.PSN_NPSSO),
    );
    await setCachedProfile(env.PSN_CACHE, profile).catch(() => {
      throw new Error("PSN profile cache write failed");
    });
    return profile;
  } catch (error) {
    if (
      error instanceof PSNAuthError &&
      error.reason === "authorization" &&
      env.RESEND_API_KEY &&
      env.ALERT_EMAIL
    ) {
      await sendAuthAlert(env.RESEND_API_KEY, env.ALERT_EMAIL).catch(() =>
        console.error("Failed to send alert email"),
      );
    }
    throw error;
  }
}
