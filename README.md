# mcp-sap-odata

A minimal, secure-by-default [MCP](https://modelcontextprotocol.io) server that lets AI agents explore and query **SAP OData V2 and V4 services**.

Point it at one OData service and an agent such as Claude can discover the entity sets, read the metadata and run validated queries, without being able to change anything unless you explicitly allow it.

```text
You:    Which German customers placed the most expensive orders last quarter?
Claude: → odata_list_entity_sets   → odata_describe_entity("Orders")
        → odata_query(entitySet: "Orders", filter: "ShipCountry eq 'Germany' and …",
                      select: ["OrderID", "Freight", "Customer/CompanyName"], orderby: "Freight desc")
```

## Why this one

There are several OData MCP servers already (see [Alternatives](#alternatives)). This one is deliberately small and opinionated:

- **Read-only by default, for real.** Write tools are not even registered unless `ODATA_ALLOW_WRITE=true`, and then only for the entity sets you list. "Write to everything" is not an option.
- **Validated against `$metadata` before calling SAP.** If the agent invents a field, it gets `Unknown field "ShipCountri". Did you mean "ShipCountry"?` instead of an HTTP 400 from the gateway. This applies to `select`, `expand`, `orderby` and `filter`.
- **Context budget.** Every result is capped by rows _and_ bytes and says so (`hasMore`, `nextSkip`, notes), so a single call cannot flood the agent's context.
- **V2 and V4 look the same.** `__metadata`, `__deferred` and `@odata.*` noise is removed, `/Date(…)/` becomes ISO 8601, and key predicates are formatted for each version (`guid'…'`, `datetime'…'`, `10L`, composite keys). One path syntax (`Supplier/CompanyName`) works for both; for V4 it is turned into nested `$expand(...;$select=...)`.
- **Few, stable tools.** Five read tools (plus three opt-in write tools) instead of hundreds of generated per-entity tools.
- **Small and auditable.** About 2,000 lines of TypeScript, three runtime dependencies, and a test suite that runs fully offline.

## Quick start (2 minutes, no SAP account needed)

Requirements: Node.js 20 or later.

```bash
git clone https://github.com/<your-account>/mcp-sap-odata.git
cd mcp-sap-odata
npm ci
npm run build
```

The examples below use the public **Northwind** demo service from [odata.org](https://www.odata.org/odata-services/), which needs no credentials. Use `/V2/` or `/V4/` in the URL to try either protocol version.

### Claude Code

```bash
claude mcp add northwind \
  -e ODATA_SERVICE_URL=https://services.odata.org/V2/Northwind/Northwind.svc/ \
  -- node /absolute/path/to/mcp-sap-odata/dist/index.js
```

Then start `claude` and run `/mcp` to check that `northwind` is connected.

### Claude Desktop

Open **Settings → Developer → Edit Config** and add the server to `claude_desktop_config.json` (full example in [`examples/claude_desktop_config.json`](examples/claude_desktop_config.json)):

```json
{
  "mcpServers": {
    "northwind": {
      "command": "node",
      "args": ["/absolute/path/to/mcp-sap-odata/dist/index.js"],
      "env": {
        "ODATA_SERVICE_URL": "https://services.odata.org/V2/Northwind/Northwind.svc/"
      }
    }
  }
}
```

On Windows, write the path as `C:\\path\\to\\mcp-sap-odata\\dist\\index.js`. Restart Claude Desktop afterwards.

### Try these prompts

- "What data does the northwind service have?"
- "Describe the Orders entity. Which fields can I filter on?"
- "Show the 5 most recent orders shipped to Germany, only id, date, freight and customer name."
- "Which products are discontinued? Include the supplier's company name."
- "Open order 10248 and list its order lines with the product names."

To check the whole chain without an MCP client, run `npm run smoke`. It uses the network and calls every read tool against Northwind.

## Connect to SAP

The server talks to **one** OData service per instance. To expose several services, add several entries to your client configuration.

**SAP Business Accelerator Hub sandbox** (read-only sample data; log in to the Hub to get your API key):

```json
"env": {
  "ODATA_SERVICE_URL": "https://sandbox.api.sap.com/s4hanacloud/sap/opu/odata/sap/<SERVICE_NAME>/",
  "ODATA_AUTH": "apikey",
  "ODATA_API_KEY": "<your-api-key>"
}
```

Copy the exact service URL from the API's **Try Out** page on the Hub.

**SAP Gateway / S/4HANA on-premise** (basic authentication with a technical user):

```json
"env": {
  "ODATA_SERVICE_URL": "https://<gateway-host>:<port>/sap/opu/odata/sap/<SERVICE_NAME>/",
  "ODATA_AUTH": "basic",
  "ODATA_USERNAME": "<technical-user>",
  "ODATA_PASSWORD": "<password>",
  "ODATA_SAP_CLIENT": "100"
}
```

**SAP S/4HANA Cloud or a service on SAP BTP** (OAuth 2.0 client credentials):

```json
"env": {
  "ODATA_SERVICE_URL": "https://<api-host>/<path-to-service>/",
  "ODATA_AUTH": "oauth2",
  "ODATA_OAUTH_TOKEN_URL": "https://<subdomain>.authentication.<region>.hana.ondemand.com/oauth/token",
  "ODATA_OAUTH_CLIENT_ID": "<client-id>",
  "ODATA_OAUTH_CLIENT_SECRET": "<client-secret>"
}
```

V4 services such as those built with the SAP Cloud Application Programming Model work the same way. The protocol version is detected from `$metadata`, so there is nothing else to configure. A local CAP service can be used over plain HTTP: `http://localhost:4004/odata/v4/<service>/`.

## Configuration reference

All configuration comes from environment variables. The server refuses to start, with a clear message, when the configuration is incomplete or unsafe.

| Variable                                                                                           | Default         | Description                                                                                                 |
| -------------------------------------------------------------------------------------------------- | --------------- | ----------------------------------------------------------------------------------------------------------- |
| `ODATA_SERVICE_URL`                                                                                | **required**    | Service root URL. HTTPS only (plain HTTP is allowed for `localhost`). A pasted `$metadata` URL is accepted. |
| `ODATA_AUTH`                                                                                       | `none`          | `none`, `basic`, `oauth2` or `apikey`.                                                                      |
| `ODATA_USERNAME`, `ODATA_PASSWORD`                                                                 |                 | For `basic`.                                                                                                |
| `ODATA_OAUTH_TOKEN_URL`, `ODATA_OAUTH_CLIENT_ID`, `ODATA_OAUTH_CLIENT_SECRET`, `ODATA_OAUTH_SCOPE` |                 | For `oauth2` (client credentials grant). Tokens are cached and renewed automatically.                       |
| `ODATA_API_KEY`, `ODATA_API_KEY_HEADER`                                                            | `APIKey` header | For `apikey`.                                                                                               |
| `ODATA_SAP_CLIENT`, `ODATA_SAP_LANGUAGE`                                                           |                 | Sent as `sap-client` / `sap-language` on every request.                                                     |
| `ODATA_ENTITY_SETS`                                                                                | all             | Comma-separated entity sets the agent may see. Everything else is hidden, even for reading.                 |
| `ODATA_ALLOW_WRITE`                                                                                | `false`         | Registers the write tools.                                                                                  |
| `ODATA_WRITE_ENTITY_SETS`                                                                          |                 | Comma-separated entity sets that accept writes. Required when writes are enabled.                           |
| `ODATA_MAX_ROWS`                                                                                   | `50`            | Rows per call (1–500).                                                                                      |
| `ODATA_MAX_RESPONSE_BYTES`                                                                         | `40000`         | Maximum size of a tool result (≈10k tokens).                                                                |
| `ODATA_TIMEOUT_MS`                                                                                 | `30000`         | HTTP timeout.                                                                                               |
| `ODATA_LOG_LEVEL`                                                                                  | `info`          | `error`, `warn`, `info` or `debug`. Logs go to stderr.                                                      |

[`examples/.env.example`](examples/.env.example) lists them all with placeholders.

## Tools

| Tool                     | What it does                                                                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------- |
| `odata_service_info`     | Protocol version, number of entity sets, access mode and limits. It still answers when `$metadata` is unreachable, which helps diagnose connections. |
| `odata_list_entity_sets` | Entity sets with keys and labels, with optional `search`.                                                                                            |
| `odata_describe_entity`  | Fields (type, length, label, required, not filterable/sortable), keys, navigation targets and what this server allows on the set.                    |
| `odata_query`            | `filter`, `select`, `expand`, `orderby`, `top`, `skip`, `count`. Returns `rows`, `hasMore`, `nextSkip`, `totalCount`.                                |
| `odata_get_entity`       | One entity by key: a scalar for single keys, or an object for composite keys.                                                                        |
| `odata_create_entity` ⚠️ | Only with `ODATA_ALLOW_WRITE=true`, for sets in `ODATA_WRITE_ENTITY_SETS`.                                                                           |
| `odata_update_entity` ⚠️ | Partial update (`MERGE` in V2, `PATCH` in V4). Same rules.                                                                                           |
| `odata_delete_entity` ⚠️ | Same rules.                                                                                                                                          |

Write tools carry the MCP `destructiveHint` annotation so clients ask for confirmation. They also respect the SAP annotations `sap:creatable`, `sap:updatable` and `sap:deletable`, and they handle the `x-csrf-token` handshake and session cookies that SAP Gateway requires.

## Security model

- **Least privilege first.** The server never adds permissions: whatever the technical user can do in SAP is the upper bound. Use a dedicated technical user with read-only authorizations for the service. On top of that, this server narrows things further with read-only mode, `ODATA_ENTITY_SETS` and `ODATA_WRITE_ENTITY_SETS`.
- **No free-form URLs.** The agent only sends entity set names, field paths and values. These are checked against `$metadata`, and keys and literals are escaped by the server. The agent cannot make the server call other hosts or paths. Redirects are followed only to the same origin, and only for reads.
- **Secrets only in environment variables.** Nothing is read from project files. Your MCP client's configuration file holds the values, so keep it private and out of version control. Credentials in `ODATA_SERVICE_URL` are rejected.
- **Logs on stderr, redacted.** Passwords, client secrets, API keys, OAuth tokens and `Authorization` headers are masked. The audit log records tool, entity set, HTTP method, status and duration, but no business data.
- **Bounded responses.** HTTP bodies above 20 MB are discarded, and tool results are cut to `ODATA_MAX_RESPONSE_BYTES`.
- **Prompt injection.** Text fields in SAP data (descriptions, notes) can contain instructions. The server tells the agent to treat values as data, but you should still keep writes disabled unless you need them, and review write tool calls before approving them.

## Limits and paging

`odata_query` asks the service for one row more than it returns. This tells it whether more data exists without a separate count. When a result is cut, by `ODATA_MAX_ROWS` or by `ODATA_MAX_RESPONSE_BYTES`, the response contains:

```json
{
  "returned": 12,
  "hasMore": true,
  "nextSkip": 12,
  "notes": ["Result cut to 12 rows to stay within 40000 bytes ..."]
}
```

The agent continues with `skip: 12`. Selecting only the needed fields is the most effective way to get more rows per call.

## Development

```bash
npm test          # offline test suite (vitest); any real network call fails the run
npm run lint      # type check + prettier
npm run build     # compile to dist/
npm run smoke     # manual check against a live service (uses the network)
```

The tests run against fixtures of a fictional plant-maintenance service (`test/fixtures`), in V2 and V4 flavours. They include an end-to-end suite where a real MCP client talks to the server through an in-memory transport, with HTTP answered by a fake `fetch`.

```text
src/
  index.ts            stdio entry point
  server.ts           createServer(config, { fetch }) — registers the tools
  config.ts           environment variables and safety rules
  auth.ts             none / basic / OAuth client credentials / API key
  http.ts             timeouts, size cap, redirects, CSRF, cookies, SAP error messages
  metadata/           $metadata (CSDL V2/V4) → version-neutral model
  query/              $filter lexer, validation with suggestions, V2/V4 query building, key literals
  normalize.ts        V2/V4 responses → one compact shape
  limits.ts           row/byte budget
  tools/              MCP tool definitions
```

The reasoning behind the main design choices is in [docs/design.md](docs/design.md).

## Non-goals and roadmap

Not in scope today: function imports and actions, `$batch`, deep inserts, several services per instance, HTTP transport and BTP deployment (destinations, principal propagation). Contributions and issues are welcome.

## Alternatives

If you need broader coverage, these projects take different approaches:

- [oisee/odata_mcp_go](https://github.com/oisee/odata_mcp_go): Go, V2/V4, one generated tool per entity set and operation, with HTTP transport.
- [lemaiwo/odata-mcp-proxy](https://github.com/lemaiwo/odata-mcp-proxy) and [lemaiwo/btp-sap-odata-to-mcp-server](https://github.com/lemaiwo/btp-sap-odata-to-mcp-server): focused on deployment to SAP BTP with destinations.
- [marianfoo/sap-ai-mcp-servers](https://github.com/marianfoo/sap-ai-mcp-servers): a curated list of SAP-related MCP servers.

## License

[Apache-2.0](LICENSE)

SAP, S/4HANA and SAP BTP are trademarks of SAP SE. This project is not affiliated with or endorsed by SAP.
