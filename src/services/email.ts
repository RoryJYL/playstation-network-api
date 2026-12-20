import { Resend } from "resend";

export async function sendAuthAlert(
  apiKey: string,
  recipientEmail: string,
): Promise<void> {
  const resend = new Resend(apiKey);

  const { error } = await resend.emails.send(
    {
      from: "PlayStation Network Monitor <playstation-network-alter@rorytech.com>",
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
