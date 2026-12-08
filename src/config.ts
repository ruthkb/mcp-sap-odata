/**
 * Configuration is read exclusively from environment variables.
 * Secrets never live in files owned by this project, and invalid or unsafe
 * combinations make the server refuse to start with a clear message.
 */

export type AuthConfig =
  | { type: "none" }
  | { type: "basic"; username: string; password: string }
  | {
      type: "oauth2";
      tokenUrl: string;
      clientId: string;
      clientSecret: string;
      scope?: string;
    }
  | { type: "apikey"; apiKey: string; header: string };

export type LogLevel = "error" | "warn" | "info" | "debug";

export interface Config {
  /** Service root URL, always ending with "/". */
  serviceUrl: string;
  auth: AuthConfig;
  sapClient?: string;
  sapLanguage?: string;
  /** Entity sets the agent may see. `undefined` means all of them. */
  exposedEntitySets?: string[];
  allowWrite: boolean;
  /** Entity sets that accept create/update/delete (only when `allowWrite`). */
  writeEntitySets: string[];
  maxRows: number;
  maxResponseBytes: number;
  timeoutMs: number;
  logLevel: LogLevel;
}

export class ConfigError extends Error {
  override name = "ConfigError";
}

export const LIMITS = {
  maxRows: { default: 50, min: 1, max: 500 },
  maxResponseBytes: { default: 40_000, min: 1_000, max: 1_000_000 },
  timeoutMs: { default: 30_000, min: 1_000, max: 300_000 },
} as const;

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

export function isLocalHost(url: URL): boolean {
  return LOCAL_HOSTS.has(url.hostname);
}

type Env = Record<string, string | undefined>;

export function loadConfig(env: Env = process.env): Config {
  const get = (name: string): string | undefined => {
    const value = env[name]?.trim();
    return value ? value : undefined;
  };
  const require = (names: string[], context: string): string[] => {
    const missing = names.filter((n) => !get(n));
    if (missing.length > 0) {
      throw new ConfigError(`${context} requires: ${missing.join(", ")}`);
    }
    return names.map((n) => get(n) as string);
  };

  const serviceUrl = parseServiceUrl(get("ODATA_SERVICE_URL"));
  const auth = parseAuth(get, require);

  const exposedEntitySets = parseList(get("ODATA_ENTITY_SETS"));
  const allowWrite = parseBoolean(get("ODATA_ALLOW_WRITE"), "ODATA_ALLOW_WRITE");
  const writeEntitySets = parseList(get("ODATA_WRITE_ENTITY_SETS")) ?? [];

  if (allowWrite && writeEntitySets.length === 0) {
    throw new ConfigError(
      "ODATA_ALLOW_WRITE=true requires ODATA_WRITE_ENTITY_SETS (comma-separated entity sets). " +
        "Writing to every entity set is intentionally not supported.",
    );
  }
  if (allowWrite && exposedEntitySets) {
    const hidden = writeEntitySets.filter((s) => !exposedEntitySets.includes(s));
    if (hidden.length > 0) {
      throw new ConfigError(
        `ODATA_WRITE_ENTITY_SETS contains entity sets not listed in ODATA_ENTITY_SETS: ${hidden.join(", ")}`,
      );
    }
  }

  const config: Config = {
    serviceUrl,
    auth,
    allowWrite,
    writeEntitySets: allowWrite ? writeEntitySets : [],
    maxRows: parseInteger(get("ODATA_MAX_ROWS"), "ODATA_MAX_ROWS", LIMITS.maxRows),
    maxResponseBytes: parseInteger(
      get("ODATA_MAX_RESPONSE_BYTES"),
      "ODATA_MAX_RESPONSE_BYTES",
      LIMITS.maxResponseBytes,
    ),
    timeoutMs: parseInteger(get("ODATA_TIMEOUT_MS"), "ODATA_TIMEOUT_MS", LIMITS.timeoutMs),
    logLevel: parseLogLevel(get("ODATA_LOG_LEVEL")),
  };
  const sapClient = get("ODATA_SAP_CLIENT");
  if (sapClient) {
    if (!/^\d{3}$/.test(sapClient)) {
      throw new ConfigError("ODATA_SAP_CLIENT must be a three-digit client number, e.g. 100");
    }
    config.sapClient = sapClient;
  }
  const sapLanguage = get("ODATA_SAP_LANGUAGE");
  if (sapLanguage) config.sapLanguage = sapLanguage;
  if (exposedEntitySets) config.exposedEntitySets = exposedEntitySets;
  return config;
}

function parseServiceUrl(raw: string | undefined): string {
  if (!raw) {
    throw new ConfigError(
      "ODATA_SERVICE_URL is required, e.g. https://<host>/sap/opu/odata/sap/<SERVICE_NAME>/",
    );
  }
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`ODATA_SERVICE_URL is not a valid URL: ${raw}`);
  }
  if (url.username || url.password) {
    throw new ConfigError(
      "ODATA_SERVICE_URL must not contain credentials. Use ODATA_AUTH and the matching variables.",
    );
  }
  if (url.search || url.hash) {
    throw new ConfigError(
      "ODATA_SERVICE_URL must not contain a query string or fragment. " +
        "Use ODATA_SAP_CLIENT / ODATA_SAP_LANGUAGE for sap-client and sap-language.",
    );
  }
  assertSecureUrl(url, "ODATA_SERVICE_URL");
  // Accept a pasted $metadata URL and normalise it to the service root.
  let path = url.pathname.replace(/\/\$metadata\/?$/, "");
  if (!path.endsWith("/")) path += "/";
  url.pathname = path;
  return url.toString();
}

export function assertSecureUrl(url: URL, name: string): void {
  if (url.protocol === "https:") return;
  if (url.protocol === "http:" && isLocalHost(url)) return;
  throw new ConfigError(`${name} must use https:// (plain http is only allowed for localhost)`);
}

function parseAuth(
  get: (name: string) => string | undefined,
  require: (names: string[], context: string) => string[],
): AuthConfig {
  const type = (get("ODATA_AUTH") ?? "none").toLowerCase();
  switch (type) {
    case "none":
      return { type: "none" };
    case "basic": {
      const [username, password] = require([
        "ODATA_USERNAME",
        "ODATA_PASSWORD",
      ], "ODATA_AUTH=basic");
      return { type: "basic", username: username!, password: password! };
    }
    case "oauth2": {
      const [tokenUrl, clientId, clientSecret] = require([
        "ODATA_OAUTH_TOKEN_URL",
        "ODATA_OAUTH_CLIENT_ID",
        "ODATA_OAUTH_CLIENT_SECRET",
      ], "ODATA_AUTH=oauth2");
      let parsed: URL;
      try {
        parsed = new URL(tokenUrl!);
      } catch {
        throw new ConfigError(`ODATA_OAUTH_TOKEN_URL is not a valid URL: ${tokenUrl}`);
      }
      assertSecureUrl(parsed, "ODATA_OAUTH_TOKEN_URL");
      const auth: AuthConfig = {
        type: "oauth2",
        tokenUrl: parsed.toString(),
        clientId: clientId!,
        clientSecret: clientSecret!,
      };
      const scope = get("ODATA_OAUTH_SCOPE");
      if (scope) auth.scope = scope;
      return auth;
    }
    case "apikey": {
      const [apiKey] = require(["ODATA_API_KEY"], "ODATA_AUTH=apikey");
      const header = get("ODATA_API_KEY_HEADER") ?? "APIKey";
      if (!/^[A-Za-z0-9-]+$/.test(header)) {
        throw new ConfigError("ODATA_API_KEY_HEADER must be a valid HTTP header name");
      }
      return { type: "apikey", apiKey: apiKey!, header };
    }
    default:
      throw new ConfigError(
        `ODATA_AUTH must be one of none, basic, oauth2, apikey (got "${type}")`,
      );
  }
}

function parseList(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined;
  const items = raw
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  return items.length > 0 ? [...new Set(items)] : undefined;
}

function parseBoolean(raw: string | undefined, name: string): boolean {
  if (raw === undefined) return false;
  const value = raw.toLowerCase();
  if (["true", "1", "yes"].includes(value)) return true;
  if (["false", "0", "no"].includes(value)) return false;
  throw new ConfigError(`${name} must be true or false (got "${raw}")`);
}

function parseInteger(
  raw: string | undefined,
  name: string,
  range: { default: number; min: number; max: number },
): number {
  if (raw === undefined) return range.default;
  const value = Number(raw);
  if (!Number.isInteger(value) || value < range.min || value > range.max) {
    throw new ConfigError(
      `${name} must be an integer between ${range.min} and ${range.max} (got "${raw}")`,
    );
  }
  return value;
}

function parseLogLevel(raw: string | undefined): LogLevel {
  const value = (raw ?? "info").toLowerCase();
  if (value === "error" || value === "warn" || value === "info" || value === "debug") return value;
  throw new ConfigError(`ODATA_LOG_LEVEL must be one of error, warn, info, debug (got "${raw}")`);
}

/** Every secret value in the configuration, used by the logger for redaction. */
export function secretsOf(config: Config): string[] {
  const { auth } = config;
  switch (auth.type) {
    case "basic":
      return [auth.password, Buffer.from(`${auth.username}:${auth.password}`).toString("base64")];
    case "oauth2":
      return [
        auth.clientSecret,
        Buffer.from(`${auth.clientId}:${auth.clientSecret}`).toString("base64"),
      ];
    case "apikey":
      return [auth.apiKey];
    default:
      return [];
  }
}
