import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { z } from "zod";
import type { ServiceContext } from "../context.js";
import { UserFacingError } from "../errors.js";

export const entitySetSchema = z
  .string()
  .min(1)
  .max(128)
  .describe('Entity set name exactly as returned by odata_list_entity_sets, e.g. "Products".');

const scalar = z.union([z.string(), z.number(), z.boolean()]);
export const keySchema = z
  .union([scalar, z.record(z.string(), scalar)])
  .describe(
    'Entity key. A single value for single-key entities ("A100" or 42), or an object for composite keys ({"OrderId": "4500000001", "ItemNo": 10}).',
  );

export const pathListSchema = (what: string) =>
  z.array(z.string().min(1).max(256)).max(100).describe(what);

/**
 * Runs a tool body, turning its result into compact JSON text and its errors
 * into short messages the agent can act on. Every call is audit-logged
 * (tool, entity set, outcome, duration) without business data.
 */
export async function runTool(
  ctx: ServiceContext,
  tool: string,
  entitySet: string | undefined,
  body: () => Promise<unknown>,
): Promise<CallToolResult> {
  const started = Date.now();
  try {
    const result = await body();
    ctx.logger.info("tool call", { tool, entitySet, ok: true, durationMs: Date.now() - started });
    return { content: [{ type: "text", text: JSON.stringify(result) }] };
  } catch (error) {
    const known = error instanceof UserFacingError;
    const message = known ? error.message : `Internal error: ${(error as Error)?.message ?? error}`;
    ctx.logger[known ? "warn" : "error"]("tool call failed", {
      tool,
      entitySet,
      ok: false,
      error: (error as Error)?.name,
      durationMs: Date.now() - started,
      ...(known ? {} : { stack: (error as Error)?.stack }),
    });
    return { content: [{ type: "text", text: message }], isError: true };
  }
}

/** Removes undefined fields so results stay compact. */
export function compact<T extends Record<string, unknown>>(obj: T): Partial<T> {
  return Object.fromEntries(Object.entries(obj).filter(([, v]) => v !== undefined)) as Partial<T>;
}
