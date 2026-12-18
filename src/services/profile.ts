import { orderPlatinums, setCachedProfile } from "./cache";
import { sendNpssoExpiryAlert } from "./email";
import { fetchPSNProfile } from "./psn";

export async function refreshPSNProfile(env: Env) {
  try {
    const profile = orderPlatinums(
      await fetchPSNProfile(env.PSN_CACHE, env.PSN_NPSSO),
    );
    await setCachedProfile(env.PSN_CACHE, profile);
    return profile;
  } catch (error) {
    if (env.RESEND_API_KEY && env.ALERT_EMAIL) {
      await sendNpssoExpiryAlert(env.RESEND_API_KEY, env.ALERT_EMAIL).catch(
        () => console.error("Failed to send alert email"),
      );
    }
    throw error;
  }
}
