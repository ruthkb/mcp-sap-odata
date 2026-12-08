import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { ServiceContext } from "../context.js";
import { ForbiddenOperationError, InvalidRequestError } from "../errors.js";
import { parseJson } from "../http.js";
import type { EntityType, ODataVersion, ServiceModel } from "../metadata/model.js";
import { findNavigation, findProperty } from "../metadata/model.js";
import { normalizeEntity } from "../normalize.js";
import { didYouMean } from "../query/suggest.js";
import { keyPredicate } from "../query/url.js";
import { resolveEntitySet, type ResolvedSet } from "../query/validate.js";
import { entitySetSchema, keySchema, runTool } from "./common.js";
import { fitEntity } from "./read.js";

type Operation = "create" | "update" | "delete";

const dataSchema = z
  .record(z.string(), z.unknown())
  .describe(
    'Field values, e.g. {"Description": "Replace pump seal", "Priority": 2}. Dates as ISO 8601 strings.',
  );

/**
 * Write tools. They are only registered when ODATA_ALLOW_WRITE=true, and each
 * call is checked against ODATA_WRITE_ENTITY_SETS and the SAP annotations
 * (sap:creatable / sap:updatable / sap:deletable).
 */
export function registerWriteTools(server: McpServer, ctx: ServiceContext): void {
  const allowed = ctx.config.writeEntitySets.join(", ");

  server.registerTool(
    "odata_create_entity",
    {
      title: "Create an entity",
      description: `Creates a new entity. Only allowed for: ${allowed}.`,
      inputSchema: { entitySet: entitySetSchema, data: dataSchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      },
    },
    ({ entitySet, data }) =>
      runTool(ctx, "odata_create_entity", entitySet, async () => {
        const model = await ctx.model();
        const resolved = checkWritable(ctx, model, entitySet, "create");
        const body = toPayload(resolved.type, data, model.version, "create");
        const response = await ctx.http.request(resolved.set.name, { method: "POST", body });
        const parsed = parseJson(response.text);
        const created = parsed === undefined ? {} : normalizeEntity(parsed, model.version);
        return {
          created: fitEntity(created, ctx.config.maxResponseBytes),
          entitySet: resolved.set.name,
        };
      }),
  );

  server.registerTool(
    "odata_update_entity",
    {
      title: "Update an entity",
      description: `Updates only the given fields of an existing entity (PATCH in V4, MERGE in V2). Only allowed for: ${allowed}.`,
      inputSchema: { entitySet: entitySetSchema, key: keySchema, data: dataSchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ entitySet, key, data }) =>
      runTool(ctx, "odata_update_entity", entitySet, async () => {
        const model = await ctx.model();
        const resolved = checkWritable(ctx, model, entitySet, "update");
        const body = toPayload(resolved.type, data, model.version, "update");
        const path = resolved.set.name + keyPredicate(resolved.type, key, model.version);
        await ctx.http.request(path, { method: model.version === "2.0" ? "MERGE" : "PATCH", body });
        return { updated: true, entitySet: resolved.set.name, key };
      }),
  );

  server.registerTool(
    "odata_delete_entity",
    {
      title: "Delete an entity",
      description: `Deletes an entity by key. Only allowed for: ${allowed}.`,
      inputSchema: { entitySet: entitySetSchema, key: keySchema },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: true,
      },
    },
    ({ entitySet, key }) =>
      runTool(ctx, "odata_delete_entity", entitySet, async () => {
        const model = await ctx.model();
        const resolved = checkWritable(ctx, model, entitySet, "delete");
        const path = resolved.set.name + keyPredicate(resolved.type, key, model.version);
        await ctx.http.request(path, { method: "DELETE" });
        return { deleted: true, entitySet: resolved.set.name, key };
      }),
  );
}

export function checkWritable(
  ctx: ServiceContext,
  model: ServiceModel,
  entitySet: string,
  operation: Operation,
): ResolvedSet {
  const resolved = resolveEntitySet(model, entitySet, ctx.config.exposedEntitySets);
  if (!ctx.config.allowWrite || !ctx.config.writeEntitySets.includes(resolved.set.name)) {
    throw new ForbiddenOperationError(
      `Writing to "${resolved.set.name}" is not allowed by this server. Writable entity sets: ${
        ctx.config.writeEntitySets.join(", ") || "none"
      } (ODATA_WRITE_ENTITY_SETS).`,
    );
  }
  const flag = { create: "creatable", update: "updatable", delete: "deletable" } as const;
  if (resolved.set[flag[operation]] === false) {
    throw new ForbiddenOperationError(
      `The service metadata marks "${resolved.set.name}" as not ${flag[operation]}.`,
    );
  }
  return resolved;
}

/** Validates field names and converts values to what the OData version expects in JSON. */
export function toPayload(
  type: EntityType,
  data: Record<string, unknown>,
  version: ODataVersion,
  operation: "create" | "update",
): Record<string, unknown> {
  const entries = Object.entries(data);
  if (entries.length === 0) throw new InvalidRequestError("data must contain at least one field.");
  const errors: string[] = [];
  const payload: Record<string, unknown> = {};
  for (const [name, value] of entries) {
    if (findNavigation(type, name)) {
      errors.push(`"${name}" is a navigation property; deep inserts/updates are not supported.`);
      continue;
    }
    const prop = findProperty(type, name);
    if (!prop) {
      errors.push(
        `Unknown field "${name}".${didYouMean(
          name,
          type.properties.map((p) => p.name),
        )}`,
      );
      continue;
    }
    if (operation === "update" && type.keys.includes(name)) {
      errors.push(`"${name}" is part of the key and cannot be updated; pass it in key instead.`);
      continue;
    }
    if (operation === "create" && prop.creatable === false) {
      errors.push(`"${name}" is marked as not creatable in the metadata.`);
      continue;
    }
    if (operation === "update" && prop.updatable === false) {
      errors.push(`"${name}" is marked as not updatable in the metadata.`);
      continue;
    }
    payload[name] = version === "2.0" ? toV2Value(value, prop.type) : value;
  }
  if (errors.length > 0) {
    throw new InvalidRequestError(`Invalid data for ${type.name}:\n- ${errors.join("\n- ")}`);
  }
  return payload;
}

/** V2 JSON uses "/Date(ms)/" for dates and strings for Int64/Decimal values. */
function toV2Value(value: unknown, edmType: string): unknown {
  if (value === null || value === undefined) return value;
  if (
    (edmType === "Edm.DateTime" || edmType === "Edm.DateTimeOffset") &&
    typeof value === "string"
  ) {
    const time = new Date(value).getTime();
    if (Number.isNaN(time))
      throw new InvalidRequestError(`"${value}" is not an ISO 8601 date-time.`);
    return `/Date(${time})/`;
  }
  if ((edmType === "Edm.Decimal" || edmType === "Edm.Int64") && typeof value === "number") {
    return String(value);
  }
  return value;
}
