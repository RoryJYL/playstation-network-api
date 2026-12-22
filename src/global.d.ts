// Secret names are also needed when type-checking without a local .dev.vars.
interface Env {
  PSN_NPSSO: string;
  RESEND_API_KEY?: string;
  ALERT_EMAIL?: string;
  NPSSO_REMINDER_EMAIL?: string;
}
