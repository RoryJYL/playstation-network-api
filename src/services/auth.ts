import {
  type AuthTokensResponse,
  exchangeAccessCodeForAuthTokens,
  exchangeNpssoForAccessCode,
  exchangeRefreshTokenForAuthTokens,
} from "psn-api";

interface AuthTokens {
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  refreshExpiresAt?: number;
}

const TOKEN_STORAGE_KEY = "psn_auth_tokens";
const TOKEN_EXPIRY_MARGIN_MS = 60 * 1000;

// Do not propagate raw SDK responses or credentials through errors.
export class PSNAuthError extends Error {
  constructor(
    readonly reason:
      | "authorization"
      | "transport"
      | "token-response"
      | "storage",
  ) {
    super(`PSN authentication failed (${reason})`);
  }
}

function refreshExpiry(
  tokens: AuthTokensResponse,
  now: number,
  previous?: AuthTokens,
) {
  const prior =
    previous?.refreshToken === tokens.refreshToken
      ? previous.refreshExpiresAt
      : undefined;
  const ttl = tokens.refreshTokenExpiresIn;
  if (ttl == null) return prior;
  if (!Number.isFinite(ttl) || ttl <= 0) return undefined;
  const deadline = now + ttl * 1000;
  // A rounded countdown must not move the same deadline across midnight.
  if (prior && Math.abs(prior - deadline) < 60_000) return prior;
  return deadline;
}

function toAuthTokens(
  tokens: AuthTokensResponse,
  previous?: AuthTokens,
): AuthTokens {
  // psn-api maps JSON error bodies to an object with missing token fields.
  if (
    typeof tokens.accessToken !== "string" ||
    !tokens.accessToken ||
    typeof tokens.refreshToken !== "string" ||
    !tokens.refreshToken ||
    !Number.isFinite(tokens.expiresIn) ||
    tokens.expiresIn <= 0
  ) {
    throw new PSNAuthError("token-response");
  }
  const now = Date.now();
  return {
    accessToken: tokens.accessToken,
    refreshToken: tokens.refreshToken,
    expiresAt: now + tokens.expiresIn * 1000,
    refreshExpiresAt: refreshExpiry(tokens, now, previous),
  };
}

export async function getRefreshExpiry(kv: KVNamespace) {
  const tokens = await kv.get<AuthTokens>(TOKEN_STORAGE_KEY, "json");
  return tokens?.refreshExpiresAt;
}

async function fromNpsso(npsso: string): Promise<AuthTokens> {
  const code = await exchangeNpssoForAccessCode(npsso).catch(
    (error: unknown) => {
      // psn-api 2.17 reports a missing authorization redirect with a plain
      // Error. It does not expose the HTTP status or establish token expiry.
      if (
        error instanceof Error &&
        error.message.includes("problem retrieving your PSN access code")
      )
        throw new PSNAuthError("authorization");
      throw new PSNAuthError("transport");
    },
  );
  if (!code) throw new PSNAuthError("authorization");
  const response = await exchangeAccessCodeForAuthTokens(code).catch(() => {
    throw new PSNAuthError("transport");
  });
  return toAuthTokens(response);
}

export async function getValidAccessToken(
  kv: KVNamespace,
  npsso: string,
): Promise<string> {
  const stored = await kv
    .get<AuthTokens>(TOKEN_STORAGE_KEY, "json")
    .catch(() => {
      throw new PSNAuthError("storage");
    });
  if (
    stored?.accessToken &&
    stored.expiresAt - TOKEN_EXPIRY_MARGIN_MS > Date.now()
  )
    return stored.accessToken;

  let tokens: AuthTokens | undefined;
  if (stored?.refreshToken) {
    try {
      tokens = toAuthTokens(
        await exchangeRefreshTokenForAuthTokens(stored.refreshToken),
        stored,
      );
    } catch {
      console.warn("PSN token refresh failed, trying NPSSO");
    }
  }

  tokens ??= await fromNpsso(npsso);
  // A storage failure must not cause another authorization attempt.
  await kv.put(TOKEN_STORAGE_KEY, JSON.stringify(tokens)).catch(() => {
    throw new PSNAuthError("storage");
  });
  return tokens.accessToken;
}
