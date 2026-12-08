import type { AuthConfig } from "./config.js";
import { ODataServiceError } from "./errors.js";
import type { Logger } from "./log.js";

export type FetchLike = (input: string | URL, init?: RequestInit) => Promise<Response>;

/** Produces the authentication headers for each request to the OData service. */
export interface AuthProvider {
  headers(): Promise<Record<string, string>>;
  /** Called after a 401 so the next `headers()` call obtains fresh credentials. */
  invalidate(): void;
  /** Whether retrying after `invalidate()` can help (true for OAuth tokens). */
  readonly canRefresh: boolean;
}

/** Tokens are renewed this many milliseconds before they expire. */
const TOKEN_EXPIRY_MARGIN_MS = 60_000;

export function createAuthProvider(
  auth: AuthConfig,
  fetchImpl: FetchLike,
  logger: Logger,
  timeoutMs: number,
  now: () => number = Date.now,
): AuthProvider {
  switch (auth.type) {
    case "none":
      return { headers: async () => ({}), invalidate: () => {}, canRefresh: false };
    case "basic": {
      const value = `Basic ${Buffer.from(`${auth.username}:${auth.password}`).toString("base64")}`;
      return {
        headers: async () => ({ authorization: value }),
        invalidate: () => {},
        canRefresh: false,
      };
    }
    case "apikey":
      return {
        headers: async () => ({ [auth.header]: auth.apiKey }),
        invalidate: () => {},
        canRefresh: false,
      };
    case "oauth2":
      return new ClientCredentialsProvider(auth, fetchImpl, logger, timeoutMs, now);
  }
}

class ClientCredentialsProvider implements AuthProvider {
  readonly canRefresh = true;
  private token?: { value: string; expiresAt: number };
  private pending?: Promise<string>;

  constructor(
    private readonly auth: Extract<AuthConfig, { type: "oauth2" }>,
    private readonly fetchImpl: FetchLike,
    private readonly logger: Logger,
    private readonly timeoutMs: number,
    private readonly now: () => number,
  ) {}

  async headers(): Promise<Record<string, string>> {
    return { authorization: `Bearer ${await this.accessToken()}` };
  }

  invalidate(): void {
    this.token = undefined;
  }

  private async accessToken(): Promise<string> {
    if (this.token && this.now() < this.token.expiresAt) return this.token.value;
    // Concurrent tool calls share a single token request.
    this.pending ??= this.fetchToken().finally(() => {
      this.pending = undefined;
    });
    return this.pending;
  }

  private async fetchToken(): Promise<string> {
    const body = new URLSearchParams({ grant_type: "client_credentials" });
    if (this.auth.scope) body.set("scope", this.auth.scope);
    const basic = Buffer.from(`${this.auth.clientId}:${this.auth.clientSecret}`).toString("base64");
    let response: Response;
    try {
      response = await this.fetchImpl(this.auth.tokenUrl, {
        method: "POST",
        headers: {
          authorization: `Basic ${basic}`,
          "content-type": "application/x-www-form-urlencoded",
          accept: "application/json",
        },
        body: body.toString(),
        redirect: "error",
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      throw new ODataServiceError(`OAuth token request failed: ${describeFetchError(error)}`);
    }
    if (!response.ok) {
      throw new ODataServiceError(
        `OAuth token request was rejected with HTTP ${response.status}. Check the client id, secret and token URL.`,
        response.status,
      );
    }
    const json = (await response.json().catch(() => undefined)) as
      { access_token?: unknown; expires_in?: unknown } | undefined;
    if (!json || typeof json.access_token !== "string") {
      throw new ODataServiceError("OAuth token response did not contain an access_token");
    }
    const expiresIn = Number(json.expires_in);
    const lifetimeMs = Number.isFinite(expiresIn) && expiresIn > 0 ? expiresIn * 1000 : 300_000;
    this.token = {
      value: json.access_token,
      expiresAt: this.now() + Math.max(lifetimeMs - TOKEN_EXPIRY_MARGIN_MS, lifetimeMs / 2),
    };
    this.logger.addSecret(json.access_token);
    this.logger.debug("Obtained OAuth access token", { expiresInSeconds: expiresIn });
    return json.access_token;
  }
}

export function describeFetchError(error: unknown): string {
  if (error instanceof Error) {
    if (error.name === "TimeoutError" || error.name === "AbortError") return "request timed out";
    const cause = (error as { cause?: { code?: string; message?: string } }).cause;
    if (cause?.code) return `${error.message} (${cause.code})`;
    return error.message;
  }
  return String(error);
}
