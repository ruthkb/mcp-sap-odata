# Design notes

This document explains why `mcp-sap-odata` is built the way it is. For setup and usage, see the [README](../README.md).

## Goal and scope

A **minimal, secure-by-default and readable** MCP server that exposes **one** SAP OData service (V2 or V4) to AI agents over stdio.

In scope:

- Discovery driven by `$metadata`: entity sets, fields, keys, navigation.
- Reads: `$filter`, `$select`, `$expand`, `$orderby`, `$top`, `$skip`, `$count`, and read by key.
- Create, update and delete, **off by default**, enabled only explicitly and only for listed entity sets.
- Authentication from environment variables: none, basic, OAuth 2.0 client credentials, API key.
- Row and byte limits with paging hints.
- One response shape for V2 and V4.

Out of scope for now: function imports and actions, `$batch`, deep inserts, several services per instance, HTTP transport and SAP BTP deployment (destinations, principal propagation), Gateway service catalog.

## Landscape

Several OData MCP servers already exist (December 2026). The main approaches are:

- **One generated tool per entity set and operation**, such as `oisee/odata_mcp_go` (Go, V2/V4, with an optional "universal" mode) and `lemaiwo/odata-mcp-proxy` (TypeScript, V2, config-driven, aimed at SAP BTP).
- **A fixed set of generic tools**, such as `GutjahrAI/sap-odata-mcp-server` and `lemaiwo/btp-sap-odata-to-mcp-server`.
- **Managed offerings**, such as the AWS for SAP MCP Server.

This project does not try to cover more of OData than those. Its angle is the combination below, in a codebase small enough to read in an afternoon.

## Design decisions

### 1. Few generic tools instead of generated ones

SAP services often have dozens or hundreds of entity sets. A tool per set and operation inflates the tool list that the agent carries in context. Five read tools plus three opt-in write tools stay constant whatever the service size. The agent discovers the structure with `odata_list_entity_sets` and `odata_describe_entity`.

### 2. Validate against `$metadata` before calling the service

Agents guess field names. Gateway answers a wrong guess with an HTTP 400 that often does not say which field was wrong. Before any request, the server:

- resolves the entity set (with suggestions on typos and respecting `ODATA_ENTITY_SETS`);
- walks every `select`, `expand` and `orderby` path through navigation and complex properties;
- tokenizes `$filter` with a small lexer that separates literals, keywords, functions and lambda variables from property paths, and checks each path;
- honours SAP V2 annotations (`sap:filterable`, `sap:sortable`, `sap:creatable`, `sap:updatable`, `sap:deletable`).

All problems are reported in one message with "did you mean" suggestions, so the agent can fix everything in one retry. The lexer is not a full OData parser: the service remains the final validator.

### 3. One path syntax for V2 and V4

Agents write `select: ["OrderID", "Customer/CompanyName"]` for both versions:

- **V2:** the navigation is added to `$expand`, and expanded navigations are added to `$select` (otherwise V2 omits them).
- **V4:** the paths become nested options, e.g. `$expand=Customer($select=CompanyName)`.

Responses are normalized: `d.results` / `value` are unwrapped, and `__metadata`, `__deferred` and `@odata.*` annotations are removed. V2 `/Date(…)/` values become ISO 8601, and V2 expanded collections (`{ results: [...] }`) become arrays.

Key predicates are built by the server with the right literal for each EDM type and version (`guid'…'`, `datetime'…'`, `10L`, `1.5M`, composite keys, quote escaping). When writing to V2, dates are converted to `/Date(ms)/` and Int64/Decimal numbers to strings.

### 4. Context budget

Each `odata_query` asks for `top + 1` rows. The extra row tells whether more data exists without a separate count. The result is then cut:

1. by rows (`ODATA_MAX_ROWS`, default 50, hard maximum 500);
2. by serialized size (`ODATA_MAX_RESPONSE_BYTES`, default 40,000), with a binary search for the largest prefix that fits. If a single row is too large, long strings are shortened.

The result always says what happened: `hasMore`, `nextSkip`, `totalCount` (when requested) and `notes`. Separately, any HTTP body above 20 MB is discarded before parsing.

### 5. Security model

- **Read-only by default.** Write tools are only registered with `ODATA_ALLOW_WRITE=true`. Enabling writes without `ODATA_WRITE_ENTITY_SETS` makes the server refuse to start. Every write call is checked again against the list and the SAP annotations.
- **No free-form URLs.** The agent never supplies a URL or path, only names that are validated against `$metadata` and values that the server escapes.
- **Transport rules.** HTTPS is required (plain HTTP only for localhost), for both the service and the OAuth token URL. Credentials and query strings in `ODATA_SERVICE_URL` are rejected. Redirects are handled manually: same origin, reads only, at most 3 hops, so headers such as an API key never reach another host.
- **Secrets.** They are read only from environment variables. Logs go to stderr (stdout carries the MCP protocol) and are redacted: known secrets, their Basic-auth encodings and OAuth tokens obtained at runtime are masked, as are header-like patterns. The audit log records tool, entity set, method, status and duration, never business data.
- **SAP specifics.** Writes fetch the `x-csrf-token` first, keep session cookies, and refresh the token once when Gateway answers `403` with `x-csrf-token: Required`. After a 401, OAuth tokens are renewed once. An HTML response (typically a login page) is reported as an authentication problem.
- **The backend is the real boundary.** The server can only narrow what the technical user is allowed to do in SAP. Use a dedicated user with minimal authorizations.

### 6. Lazy metadata

The server starts without contacting SAP. `$metadata` is loaded on the first tool call and cached. A failed load is retried on the next call. `odata_service_info` answers even when `$metadata` is unreachable, which makes connection problems easy to diagnose from the agent.

## Code map

| Module                          | Responsibility                                                         |
| ------------------------------- | ---------------------------------------------------------------------- |
| `src/config.ts`                 | Environment variables, defaults, safety rules                          |
| `src/auth.ts`                   | Auth providers; OAuth token cache shared by concurrent calls           |
| `src/http.ts`                   | Timeouts, size cap, redirects, cookies, CSRF, SAP error messages       |
| `src/metadata/`                 | CSDL V2/V4 → version-neutral model (aliases, inheritance, labels)      |
| `src/query/`                    | `$filter` lexer, path validation and suggestions, query building, keys |
| `src/normalize.ts`              | V2/V4 responses → one compact shape                                    |
| `src/limits.ts`                 | Row and byte budget                                                    |
| `src/tools/`                    | MCP tool definitions                                                   |
| `src/server.ts`, `src/index.ts` | `createServer(config, { fetch })` and the stdio entry point            |

## Testing strategy

- `createServer` receives `fetch` by injection. Tests use a fake `fetch` driven by handlers, and an unexpected request fails the test. A setup file also replaces the global `fetch` so that any real network call fails.
- The fixtures describe a fictional plant-maintenance service in V2 (with `sap:` annotations) and V4 (with aliases, navigation bindings and inline and external labels). They were written for this project.
- Unit tests cover configuration rules, log redaction, metadata parsing, the filter lexer, validation messages, key literals, normalization, limits, authentication, CSRF and error mapping.
- End-to-end tests connect a real MCP `Client` to the server through an in-memory transport and exercise every tool, including write refusals.
- `npm run smoke` is a manual check against the public Northwind service and is not part of `npm test`.
