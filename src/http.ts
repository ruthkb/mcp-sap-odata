import type { AuthProvider, FetchLike } from "./auth.js";
import { describeFetchError } from "./auth.js";
import type { Config } from "./config.js";
import { ODataServiceError } from "./errors.js";
import type { Logger } from "./log.js";

/** Hard cap on bytes read from any single HTTP response (before trimming for the agent). */
export const MAX_HTTP_BODY_BYTES = 20 * 1024 * 1024;
const MAX_REDIRECTS = 3;

export interface HttpResponse {
  status: number;
  headers: Headers;
  text: string;
}

export interface RequestOptions {
  method?: "GET" | "POST" | "PATCH" | "MERGE" | "DELETE";
  /** Query options, e.g. { $filter: "Price gt 5" }. Values are URL-encoded here. */
  query?: Record<string, string>;
  /** JSON body for write requests. */
  body?: unknown;
  accept?: string;
}

/**
 * Thin HTTP client for one OData service. It owns everything protocol-level
 * that the tools should not care about: authentication, sap-client, cookies,
 * CSRF tokens, redirects, timeouts, response size and SAP error messages.
 */
export class ODataHttpClient {
  private readonly origin: string;
  private readonly cookies = new Map<string, string>();
  private csrfToken?: string;

  constructor(
    private readonly config: Config,
    private readonly auth: AuthProvider,
    private readonly fetchImpl: FetchLike,
    private readonly logger: Logger,
  ) {
    this.origin = new URL(config.serviceUrl).origin;
  }

  /** Builds an absolute URL for a path relative to the service root. */
  buildUrl(path: string, query: Record<string, string> = {}): string {
    const params: [string, string][] = Object.entries(query);
    if (this.config.sapClient) params.push(["sap-client", this.config.sapClient]);
    if (this.config.sapLanguage) params.push(["sap-language", this.config.sapLanguage]);
    // URLSearchParams would encode spaces as "+", which some OData servers do not accept.
    const qs = params.map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("&");
    return this.config.serviceUrl + path + (qs ? `?${qs}` : "");
  }

  async request(path: string, options: RequestOptions = {}): Promise<HttpResponse> {
    const method = options.method ?? "GET";
    const isWrite = method !== "GET";
    if (isWrite && this.csrfToken === undefined) await this.fetchCsrfToken();

    let response = await this.send(this.buildUrl(path, options.query), method, options);
    if (response.status === 401 && this.auth.canRefresh) {
      this.auth.invalidate();
      response = await this.send(this.buildUrl(path, options.query), method, options);
    }
    if (
      isWrite &&
      response.status === 403 &&
      response.headers.get("x-csrf-token")?.toLowerCase() === "required"
    ) {
      await this.fetchCsrfToken();
      response = await this.send(this.buildUrl(path, options.query), method, options);
    }
    if (response.status >= 400) throw toServiceError(response);
    if (isHtml(response)) {
      throw new ODataServiceError(
        "The service returned an HTML page instead of OData. This is usually a login page: check ODATA_AUTH and the credentials.",
        response.status,
      );
    }
    return response;
  }

  async getJson(path: string, query: Record<string, string> = {}): Promise<unknown> {
    const response = await this.request(path, { query });
    return parseJson(response.text);
  }

  private async fetchCsrfToken(): Promise<void> {
    const response = await this.send(this.buildUrl(""), "GET", {}, { "x-csrf-token": "Fetch" });
    const token = response.headers.get("x-csrf-token");
    // Services without CSRF protection simply do not return a token.
    this.csrfToken = token && token.toLowerCase() !== "required" ? token : "";
  }

  private async send(
    url: string,
    method: string,
    options: RequestOptions,
    extraHeaders: Record<string, string> = {},
  ): Promise<HttpResponse> {
    const headers: Record<string, string> = {
      accept: options.accept ?? "application/json",
      ...(await this.auth.headers()),
      ...extraHeaders,
    };
    if (this.cookies.size > 0) {
      headers.cookie = [...this.cookies].map(([k, v]) => `${k}=${v}`).join("; ");
    }
    let body: string | undefined;
    if (options.body !== undefined) {
      body = JSON.stringify(options.body);
      headers["content-type"] = "application/json";
    }
    if (method !== "GET" && this.csrfToken) headers["x-csrf-token"] = this.csrfToken;

    const started = Date.now();
    let current = url;
    for (let hop = 0; ; hop++) {
      let response: Response;
      try {
        response = await this.fetchImpl(current, {
          method,
          headers,
          body,
          redirect: "manual",
          signal: AbortSignal.timeout(this.config.timeoutMs),
        });
      } catch (error) {
        throw new ODataServiceError(
          `Request to the OData service failed: ${describeFetchError(error)}`,
        );
      }
      this.storeCookies(response.headers);

      const location = response.headers.get("location");
      if (response.status >= 300 && response.status < 400 && location) {
        const next = new URL(location, current);
        // Only follow same-origin redirects for reads: credentials must never leave the service host.
        if (method !== "GET" || next.origin !== this.origin || hop >= MAX_REDIRECTS) {
          throw new ODataServiceError(
            `The service redirected to ${next.origin}${next.pathname}, which is not followed for security reasons. ` +
              "Check ODATA_SERVICE_URL and the authentication settings.",
            response.status,
          );
        }
        await response.body?.cancel();
        current = next.toString();
        continue;
      }

      const text = await readLimited(response, MAX_HTTP_BODY_BYTES);
      this.logger.info("odata http", {
        method,
        status: response.status,
        durationMs: Date.now() - started,
      });
      this.logger.debug("odata http detail", { url: stripQuery(current) });
      return { status: response.status, headers: response.headers, text };
    }
  }

  private storeCookies(headers: Headers): void {
    for (const cookie of headers.getSetCookie?.() ?? []) {
      const pair = cookie.split(";", 1)[0] ?? "";
      const eq = pair.indexOf("=");
      if (eq > 0) this.cookies.set(pair.slice(0, eq).trim(), pair.slice(eq + 1).trim());
    }
  }
}

async function readLimited(response: Response, limit: number): Promise<string> {
  if (!response.body) return "";
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel();
      throw new ODataServiceError(
        `The response exceeded ${Math.round(limit / 1024 / 1024)} MB and was discarded. Narrow the request with $select, $filter or $top.`,
      );
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function isHtml(response: HttpResponse): boolean {
  return (response.headers.get("content-type") ?? "").toLowerCase().includes("text/html");
}

function stripQuery(url: string): string {
  const i = url.indexOf("?");
  return i === -1 ? url : url.slice(0, i);
}

export function parseJson(text: string): unknown {
  if (text.trim() === "") return undefined;
  try {
    return JSON.parse(text);
  } catch {
    throw new ODataServiceError("The service returned a response that is not valid JSON.");
  }
}

/** Turns an OData V2/V4 (JSON or XML) error payload into a short message. */
export function toServiceError(response: HttpResponse): ODataServiceError {
  const { status, text } = response;
  let code: string | undefined;
  let message: string | undefined;
  const details: string[] = [];

  try {
    const json = JSON.parse(text) as {
      error?: {
        code?: string;
        message?: string | { value?: string };
        details?: { message?: string }[];
        innererror?: { errordetails?: { message?: string }[] };
      };
    };
    const err = json.error;
    if (err) {
      code = err.code;
      message = typeof err.message === "string" ? err.message : err.message?.value;
      const extra = err.details ?? err.innererror?.errordetails ?? [];
      for (const d of extra) if (d.message && d.message !== message) details.push(d.message);
    }
  } catch {
    const xmlMessage = /<(?:\w+:)?message[^>]*>([\s\S]*?)<\/(?:\w+:)?message>/i.exec(text);
    const xmlCode = /<(?:\w+:)?code[^>]*>([\s\S]*?)<\/(?:\w+:)?code>/i.exec(text);
    message = xmlMessage?.[1]?.trim();
    code = xmlCode?.[1]?.trim();
  }

  if (!message) {
    message = defaultMessage(status);
  }
  const unique = [...new Set(details)].slice(0, 3);
  const suffix = unique.length > 0 ? ` Details: ${unique.join(" | ")}` : "";
  const prefix = `The OData service returned HTTP ${status}${code ? ` (${code})` : ""}: `;
  return new ODataServiceError(truncate(prefix + message + suffix, 600), status, code);
}

function defaultMessage(status: number): string {
  switch (status) {
    case 401:
      return "authentication failed. Check ODATA_AUTH and the credentials.";
    case 403:
      return "access denied. The technical user lacks authorization for this request.";
    case 404:
      return "not found.";
    default:
      return "request failed.";
  }
}

function truncate(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max - 1)}…`;
}
