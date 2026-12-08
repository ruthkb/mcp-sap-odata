import type { LogLevel } from "./config.js";

/**
 * Minimal logger. MCP over stdio uses stdout for protocol messages, so every
 * log line goes to stderr. Known secrets are replaced with "***" before
 * anything is written.
 */
export interface Logger {
  error(message: string, details?: Record<string, unknown>): void;
  warn(message: string, details?: Record<string, unknown>): void;
  info(message: string, details?: Record<string, unknown>): void;
  debug(message: string, details?: Record<string, unknown>): void;
  /** Registers a secret obtained at runtime (e.g. an OAuth access token). */
  addSecret(secret: string): void;
}

const ORDER: Record<LogLevel, number> = { error: 0, warn: 1, info: 2, debug: 3 };

// Header-like patterns redacted even when the value is not a known secret.
const SENSITIVE_PATTERNS: RegExp[] = [
  /(authorization["']?\s*[:=]\s*["']?)(basic|bearer)\s+[^\s"',}]+/gi,
  /((?:password|client_secret|apikey|api_key|access_token)["']?\s*[:=]\s*["']?)[^\s"',}&]+/gi,
];

export function redact(text: string, secrets: Iterable<string>): string {
  let out = text;
  for (const secret of secrets) {
    if (secret.length >= 4) out = out.split(secret).join("***");
  }
  for (const pattern of SENSITIVE_PATTERNS) {
    out = out.replace(pattern, (_m, prefix: string) => `${prefix}***`);
  }
  return out;
}

export function createLogger(
  level: LogLevel,
  initialSecrets: string[] = [],
  write: (line: string) => void = (line) => process.stderr.write(line),
): Logger {
  const secrets = new Set(initialSecrets.filter((s) => s.length >= 4));
  const emit = (lvl: LogLevel, message: string, details?: Record<string, unknown>) => {
    if (ORDER[lvl] > ORDER[level]) return;
    const entry = { time: new Date().toISOString(), level: lvl, msg: message, ...details };
    write(redact(JSON.stringify(entry), secrets) + "\n");
  };
  return {
    error: (m, d) => emit("error", m, d),
    warn: (m, d) => emit("warn", m, d),
    info: (m, d) => emit("info", m, d),
    debug: (m, d) => emit("debug", m, d),
    addSecret: (s) => {
      if (s.length >= 4) secrets.add(s);
    },
  };
}

/** A logger that discards everything, handy for tests and embedding. */
export const silentLogger: Logger = {
  error: () => {},
  warn: () => {},
  info: () => {},
  debug: () => {},
  addSecret: () => {},
};
