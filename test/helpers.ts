import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FetchLike } from "../src/auth.js";
import { type Config, loadConfig } from "../src/config.js";
import { silentLogger, type Logger } from "../src/log.js";
import { parseMetadata } from "../src/metadata/parse.js";
import { createServer } from "../src/server.js";

export const SERVICE_URL = "https://odata.example.com/sap/opu/odata/sap/DEMO_MAINT_SRV/";

export function fixture(path: string): string {
  return readFileSync(fileURLToPath(new URL(`./fixtures/${path}`, import.meta.url)), "utf8");
}

export const v2Metadata = () => fixture("v2/metadata.xml");
export const v4Metadata = () => fixture("v4/metadata.xml");
export const v2Model = () => parseMetadata(v2Metadata());
export const v4Model = () => parseMetadata(v4Metadata());

export function testConfig(env: Record<string, string> = {}): Config {
  return loadConfig({ ODATA_SERVICE_URL: SERVICE_URL, ...env });
}

export interface FakeRequest {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body?: string;
}

export type Handler = (req: FakeRequest) => Response | undefined;

/** A fetch replacement driven by handlers; unexpected requests throw. */
export function fakeFetch(handlers: Handler[]): { fetch: FetchLike; calls: FakeRequest[] } {
  const calls: FakeRequest[] = [];
  const fetch: FetchLike = async (input, init = {}) => {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries((init.headers ?? {}) as Record<string, string>)) {
      headers[k.toLowerCase()] = v;
    }
    const req: FakeRequest = { method: init.method ?? "GET", url: new URL(String(input)), headers };
    if (typeof init.body === "string") req.body = init.body;
    calls.push(req);
    for (const handler of handlers) {
      const response = handler(req);
      if (response) return response;
    }
    throw new Error(`Unexpected request: ${req.method} ${req.url}`);
  };
  return { fetch, calls };
}

/** Matches a request by method and path relative to the service root (query ignored). */
export function route(
  method: string,
  path: string | RegExp,
  respond: (req: FakeRequest) => Response,
): Handler {
  const base = new URL(SERVICE_URL).pathname;
  return (req) => {
    if (req.method !== method) return undefined;
    const relative = decodeURIComponent(req.url.pathname).slice(base.length);
    const ok = typeof path === "string" ? relative === path : path.test(relative);
    return ok ? respond(req) : undefined;
  };
}

export const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json", ...headers },
  });

export const xml = (body: string, status = 200) =>
  new Response(body, { status, headers: { "content-type": "application/xml" } });

export const metadataRoute = (version: "v2" | "v4") =>
  route("GET", "$metadata", () => xml(version === "v2" ? v2Metadata() : v4Metadata()));

export interface ToolResult {
  isError: boolean;
  text: string;
  json: any;
}

/** Starts the real MCP server and a real MCP client connected in memory. */
export async function connect(config: Config, fetch: FetchLike, logger: Logger = silentLogger) {
  const { server } = createServer(config, { fetch, logger });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await client.connect(clientTransport);

  const call = async (name: string, args: Record<string, unknown> = {}): Promise<ToolResult> => {
    const result = await client.callTool({ name, arguments: args });
    const content = result.content as { type: string; text: string }[];
    const text = content[0]?.text ?? "";
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      parsed = undefined;
    }
    return { isError: result.isError === true, text, json: parsed };
  };
  const toolNames = async () => (await client.listTools()).tools.map((t) => t.name).sort();
  return { client, call, toolNames, close: () => client.close() };
}
