import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServiceContext } from "../context.js";
import { InvalidRequestError } from "../errors.js";
import { byteLength, fitToBudget, shortenStrings } from "../limits.js";
import type { EntitySet, Property, ServiceModel } from "../metadata/model.js";
import { entityTypeOf, shortName } from "../metadata/model.js";
import { normalizeCollection, normalizeEntity, type Row } from "../normalize.js";
import { keyPredicate } from "../query/url.js";
import {
  buildQueryOptions,
  buildSelectExpand,
  resolveEntitySet,
  visibleEntitySets,
} from "../query/validate.js";
import { compact, entitySetSchema, keySchema, pathListSchema, runTool } from "./common.js";

const READ_ONLY = { readOnlyHint: true, openWorldHint: true } as const;
const LIST_DEFAULT = 200;
const LIST_MAX = 1000;

export function registerReadTools(server: McpServer, ctx: ServiceContext): void {
  const { config } = ctx;

  server.registerTool(
    "odata_service_info",
    {
      title: "OData service info",
      description:
        "Shows the connected OData service: protocol version, number of entity sets, whether writing is allowed and the response limits. Call this first if you are unsure what the server can do.",
      annotations: READ_ONLY,
    },
    () =>
      runTool(ctx, "odata_service_info", undefined, async () => {
        const info: Record<string, unknown> = {
          serviceUrl: config.serviceUrl,
          authentication: config.auth.type,
          access: config.allowWrite
            ? { mode: "read + write", writableEntitySets: config.writeEntitySets }
            : { mode: "read-only" },
          limits: {
            maxRows: config.maxRows,
            maxResponseBytes: config.maxResponseBytes,
            timeoutMs: config.timeoutMs,
          },
        };
        if (config.sapClient) info.sapClient = config.sapClient;
        try {
          const model = await ctx.model();
          info.odataVersion = model.version;
          info.entitySets = visibleEntitySets(model, config.exposedEntitySets).length;
        } catch (error) {
          info.metadata = `unavailable: ${(error as Error).message}`;
        }
        return info;
      }),
  );

  server.registerTool(
    "odata_list_entity_sets",
    {
      title: "List entity sets",
      description:
        "Lists the entity sets (tables) of the service with their key fields and labels. Use search to filter by name or label.",
      inputSchema: {
        search: z
          .string()
          .max(100)
          .optional()
          .describe("Case-insensitive text matched against entity set names and labels."),
        top: z.number().int().min(1).max(LIST_MAX).optional().describe(`Default ${LIST_DEFAULT}.`),
        skip: z.number().int().min(0).optional(),
      },
      annotations: READ_ONLY,
    },
    ({ search, top, skip }) =>
      runTool(ctx, "odata_list_entity_sets", undefined, async () => {
        const model = await ctx.model();
        const needle = search?.trim().toLowerCase();
        const all = visibleEntitySets(model, config.exposedEntitySets)
          .filter(
            (s) =>
              !needle ||
              s.name.toLowerCase().includes(needle) ||
              (s.label ?? "").toLowerCase().includes(needle),
          )
          .sort((a, b) => a.name.localeCompare(b.name));
        const start = skip ?? 0;
        const page = all
          .slice(start, start + (top ?? LIST_DEFAULT))
          .map((s) => summarizeSet(model, s));
        const build = (items: unknown[]) => ({
          total: all.length,
          returned: items.length,
          entitySets: items,
        });
        const fit = fitToBudget(page, config.maxResponseBytes, build);
        const result: Record<string, unknown> = build(fit.items);
        const returnedEnd = start + fit.items.length;
        if (returnedEnd < all.length) result.nextSkip = returnedEnd;
        return result;
      }),
  );

  server.registerTool(
    "odata_describe_entity",
    {
      title: "Describe an entity set",
      description:
        "Describes one entity set: key, fields (type, max length, label, filter/sort restrictions) and navigation properties to related entity sets. Use it before querying to pick valid field names.",
      inputSchema: { entitySet: entitySetSchema },
      annotations: READ_ONLY,
    },
    ({ entitySet }) =>
      runTool(ctx, "odata_describe_entity", entitySet, async () => {
        const model = await ctx.model();
        const { set, type } = resolveEntitySet(model, entitySet, config.exposedEntitySets);
        const writable = config.allowWrite && config.writeEntitySets.includes(set.name);
        const properties = type.properties.map((p) => describeProperty(model, p));
        const navigation = type.navigation.map((n) =>
          compact({
            name: n.name,
            target: set.navigationTargets[n.name] ?? shortName(n.targetType),
            many: n.collection,
          }),
        );
        const build = (props: unknown[]) =>
          compact({
            entitySet: set.name,
            entityType: type.name,
            label: set.label ?? type.label,
            keys: type.keys,
            properties: props,
            navigation,
            access: {
              read: true,
              create: writable && set.creatable !== false,
              update: writable && set.updatable !== false,
              delete: writable && set.deletable !== false,
            },
            note: undefined as string | undefined,
          });
        const fit = fitToBudget(properties, config.maxResponseBytes, build);
        const result = build(fit.items);
        if (fit.dropped > 0) {
          result.note = `${fit.dropped} more fields were omitted to respect the response size limit.`;
        }
        return result;
      }),
  );

  server.registerTool(
    "odata_query",
    {
      title: "Query an entity set",
      description:
        `Reads rows from an entity set with OData query options. Field paths use "/" for navigation and work the same for OData V2 and V4 (e.g. select ["Name", "Supplier/CompanyName"]). ` +
        `Returns at most ${config.maxRows} rows and ${config.maxResponseBytes} bytes per call; when hasMore is true, call again with skip = nextSkip. ` +
        `Prefer select with only the fields you need. Filter examples: "Price gt 20 and Category eq 'Tools'", "startswith(Name,'A')" (V4) or "substringof('A',Name)" (V2).`,
      inputSchema: {
        entitySet: entitySetSchema,
        filter: z.string().max(2000).optional().describe("OData $filter expression."),
        select: pathListSchema("Fields to return. Omit for all fields.").optional(),
        expand: pathListSchema(
          'Navigation properties to include, e.g. ["Supplier"] or ["Items/Product"].',
        ).optional(),
        orderby: z.string().max(500).optional().describe('e.g. "CreatedAt desc, Name".'),
        top: z
          .number()
          .int()
          .min(1)
          .max(10_000)
          .optional()
          .describe(`Rows to return (capped at ${config.maxRows}).`),
        skip: z.number().int().min(0).optional().describe("Rows to skip, for paging."),
        count: z.boolean().optional().describe("Also return the total number of matching rows."),
      },
      annotations: READ_ONLY,
    },
    (input) =>
      runTool(ctx, "odata_query", input.entitySet, async () => {
        const model = await ctx.model();
        const resolved = resolveEntitySet(model, input.entitySet, config.exposedEntitySets);
        const notes: string[] = [];
        const limit = Math.min(input.top ?? config.maxRows, config.maxRows);
        if (input.top !== undefined && input.top > config.maxRows) {
          notes.push(`top was capped at ${config.maxRows} (ODATA_MAX_ROWS).`);
        }
        // Ask for one extra row to learn whether more data exists without a separate count.
        const params = buildQueryOptions(model, resolved, { ...input, top: limit + 1 });
        const body = await ctx.http.getJson(resolved.set.name, params);
        const normalized = normalizeCollection(body, model.version);

        let rows = normalized.rows;
        let hasMore = normalized.serverHasMore;
        if (rows.length > limit) {
          rows = rows.slice(0, limit);
          hasMore = true;
        }
        const skip = input.skip ?? 0;
        const build = (items: Row[], more: boolean) =>
          compact({
            entitySet: resolved.set.name,
            returned: items.length,
            hasMore: more,
            nextSkip: more ? skip + items.length : undefined,
            totalCount: normalized.totalCount,
            rows: items,
            notes: notes.length > 0 ? [...notes] : undefined,
          });
        // Reserve room for the paging fields and notes that may be added after the cut.
        const fit = fitToBudget(rows, config.maxResponseBytes - 400, (items) => build(items, true));
        if (rows.length > 0 && fit.items.length === 0) {
          throw new InvalidRequestError(
            "A single row is larger than the response size limit. Use select to request fewer fields.",
          );
        }
        if (fit.dropped > 0) {
          hasMore = true;
          notes.push(
            `Result cut to ${fit.items.length} rows to stay within ${config.maxResponseBytes} bytes (ODATA_MAX_RESPONSE_BYTES). Select fewer fields or use a smaller top.`,
          );
        }
        if (fit.squeezed) notes.push("Long text values were shortened.");
        const result = build(fit.items, hasMore);
        return result;
      }),
  );

  server.registerTool(
    "odata_get_entity",
    {
      title: "Read one entity by key",
      description:
        "Reads a single entity by its key. The server formats the key correctly for the OData version (strings, GUIDs, dates, composite keys).",
      inputSchema: {
        entitySet: entitySetSchema,
        key: keySchema,
        select: pathListSchema("Fields to return. Omit for all fields.").optional(),
        expand: pathListSchema("Navigation properties to include.").optional(),
      },
      annotations: READ_ONLY,
    },
    ({ entitySet, key, select, expand }) =>
      runTool(ctx, "odata_get_entity", entitySet, async () => {
        const model = await ctx.model();
        const resolved = resolveEntitySet(model, entitySet, config.exposedEntitySets);
        const params = buildSelectExpand(model, resolved, select, expand);
        const path = resolved.set.name + keyPredicate(resolved.type, key, model.version);
        const entity = normalizeEntity(await ctx.http.getJson(path, params), model.version);
        return fitEntity(entity, config.maxResponseBytes);
      }),
  );
}

export function fitEntity(entity: Row, maxBytes: number): Row {
  if (byteLength(entity) <= maxBytes) return entity;
  const shortened = shortenStrings(entity) as Row;
  if (byteLength(shortened) <= maxBytes)
    return { ...shortened, _note: "Long text values were shortened." };
  throw new InvalidRequestError(
    "The entity is larger than the response size limit. Use select to request fewer fields or fewer expands.",
  );
}

function summarizeSet(model: ServiceModel, set: EntitySet) {
  const type = entityTypeOf(model, set);
  return compact({ name: set.name, label: set.label ?? type.label, keys: type.keys });
}

function describeProperty(model: ServiceModel, p: Property) {
  const complex = model.complexTypes.get(p.type);
  return compact({
    name: p.name,
    type: complex ? shortName(p.type) : p.type.replace(/^Edm\./, ""),
    maxLength: p.maxLength,
    precision: p.precision,
    scale: p.scale,
    required: p.nullable ? undefined : true,
    label: p.label,
    filterable: p.filterable === false ? false : undefined,
    sortable: p.sortable === false ? false : undefined,
    fields: complex?.properties.map((c) => `${c.name}: ${c.type.replace(/^Edm\./, "")}`),
  });
}
