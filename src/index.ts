#!/usr/bin/env node
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { ConfigError, loadConfig } from "./config.js";
import { createServer } from "./server.js";
import { SERVER_VERSION } from "./version.js";

async function main(): Promise<void> {
  let config;
  try {
    config = loadConfig();
  } catch (error) {
    if (error instanceof ConfigError) {
      process.stderr.write(`mcp-sap-odata: configuration error: ${error.message}\n`);
      process.exit(1);
    }
    throw error;
  }

  const { server, context } = createServer(config);
  await server.connect(new StdioServerTransport());
  context.logger.info("mcp-sap-odata started", {
    version: SERVER_VERSION,
    serviceUrl: config.serviceUrl,
    auth: config.auth.type,
    mode: config.allowWrite ? `read + write (${config.writeEntitySets.join(", ")})` : "read-only",
    maxRows: config.maxRows,
    maxResponseBytes: config.maxResponseBytes,
  });
}

main().catch((error: unknown) => {
  process.stderr.write(`mcp-sap-odata: fatal error: ${(error as Error)?.stack ?? error}\n`);
  process.exit(1);
});
