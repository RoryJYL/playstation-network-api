import { Resend } from "resend";
import { getRefreshExpiry } from "./auth";

const sender =
  "PlayStation Network Monitor <playstation-network-alter@rorytech.com>";
const day = 24 * 60 * 60 * 1000;

export async function remindBeforeExpiry(env: Env): Promise<void> {
  const recipient = env.NPSSO_REMINDER_EMAIL || env.ALERT_EMAIL;
  if (!env.RESEND_API_KEY || !recipient) return;

  const expiresAt = await getRefreshExpiry(env.PSN_CACHE);
  const now = Date.now();
  if (
    !Number.isFinite(expiresAt) ||
    expiresAt <= now ||
    expiresAt > now + 7 * day
  )
    return;

  // The remaining lifetime is rounded to seconds and varies slightly on refresh.
  const hkDate = new Date(expiresAt + 8 * 3600000).toISOString().slice(0, 10);
  const key = `psn-refresh-expiry-${hkDate}`;
  if (await env.PSN_CACHE.get(key)) return;

  const { data, error } = await new Resend(env.RESEND_API_KEY).emails.send(
    {
      from: sender,
      to: recipient,
      subject: `PSN 提醒 · 请在 ${hkDate} 前更新 NPSSO`,
      text: [
        `PSN 刷新令牌预计于 ${hkDate}（香港时间）到期。请提前更新 NPSSO，避免游戏日报和博客同步中断。已更新可忽略此邮件。`,
        "1. 登录 https://www.playstation.com/，用同一浏览器打开 https://ca.account.sony.com/api/v1/ssocookie 。",
        "2. 在 playstation-network-api 项目目录运行 pnpm exec wrangler secret put PSN_NPSSO",
        "3. 等终端提示输入密钥时，粘贴 npsso 的值（不含引号）并回车。请勿通过邮件或聊天发送该值。",
      ].join("\n\n"),
    },
    { idempotencyKey: key },
  );
  if (error || !data?.id) throw new Error("PSN expiry reminder not accepted");
  // Resend retains keys for only 24 hours. Cover the entire reminder window.
  await env.PSN_CACHE.put(key, "1", { expirationTtl: 8 * 86400 });
}

export async function sendAuthAlert(
  apiKey: string,
  recipientEmail: string,
): Promise<void> {
  const resend = new Resend(apiKey);

  const { error } = await resend.emails.send(
    {
      from: sender,
      to: recipientEmail,
      subject: "PlayStation Network authorization failed",
      text: "PSN did not return an authorization code. Check service availability first. If this persists, check the PSN_NPSSO secret in Cloudflare Workers.",
    },
    {
      // Repeated public cache misses can trigger the same failed refresh.
      idempotencyKey: `psn-auth-${Math.floor(Date.now() / (6 * 60 * 60 * 1000))}`,
    },
  );
  if (error) throw new Error("Failed to send PSN authorization alert");
}
