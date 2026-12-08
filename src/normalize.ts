import { ODataServiceError } from "./errors.js";
import type { ODataVersion } from "./metadata/model.js";

/**
 * Gives V2 and V4 responses the same compact shape:
 * - collections become `rows`, single entities become a plain object;
 * - protocol noise (__metadata, __deferred, @odata.* annotations) is removed;
 * - V2 "/Date(…)/" values become ISO 8601 strings;
 * - V2 expanded collections ({ results: [...] }) become arrays.
 */

export type Row = Record<string, unknown>;

export interface NormalizedCollection {
  rows: Row[];
  totalCount?: number;
  /** True when the service signalled more data (server-driven paging). */
  serverHasMore: boolean;
}

const V2_DATE = /^\/Date\((-?\d+)(?:[+-]\d{4})?\)\/$/;

export function normalizeCollection(body: unknown, version: ODataVersion): NormalizedCollection {
  if (version === "2.0") {
    const d = (body as { d?: unknown } | undefined)?.d;
    const container = d as { results?: unknown; __count?: unknown; __next?: unknown } | undefined;
    const results = Array.isArray(d) ? d : container?.results;
    if (!Array.isArray(results)) throw unexpected();
    const out: NormalizedCollection = {
      rows: results.map((r) => cleanValue(r) as Row),
      serverHasMore: typeof container?.__next === "string",
    };
    const count = Number(container?.__count);
    if (container?.__count !== undefined && Number.isFinite(count)) out.totalCount = count;
    return out;
  }
  const v4 = body as { value?: unknown; "@odata.count"?: unknown; "@odata.nextLink"?: unknown };
  if (!v4 || !Array.isArray(v4.value)) throw unexpected();
  const out: NormalizedCollection = {
    rows: v4.value.map((r) => cleanValue(r) as Row),
    serverHasMore: typeof v4["@odata.nextLink"] === "string",
  };
  const count = Number(v4["@odata.count"]);
  if (v4["@odata.count"] !== undefined && Number.isFinite(count)) out.totalCount = count;
  return out;
}

export function normalizeEntity(body: unknown, version: ODataVersion): Row {
  const entity = version === "2.0" ? (body as { d?: unknown } | undefined)?.d : body;
  if (!entity || typeof entity !== "object" || Array.isArray(entity)) throw unexpected();
  return cleanValue(entity) as Row;
}

export function cleanValue(value: unknown): unknown {
  if (typeof value === "string") {
    const match = V2_DATE.exec(value);
    return match ? new Date(Number(match[1])).toISOString() : value;
  }
  if (Array.isArray(value)) return value.map(cleanValue);
  if (value && typeof value === "object") {
    const obj = value as Record<string, unknown>;
    // V2 expanded to-many navigation: { results: [...] }
    if (
      Array.isArray(obj.results) &&
      Object.keys(obj).every((k) => k === "results" || k.startsWith("__"))
    ) {
      return obj.results.map(cleanValue);
    }
    const out: Record<string, unknown> = {};
    for (const [key, inner] of Object.entries(obj)) {
      if (key.startsWith("__") || key.includes("@")) continue;
      // V2 deferred (not expanded) navigation: { __deferred: { uri } }
      if (inner && typeof inner === "object" && "__deferred" in inner) continue;
      out[key] = cleanValue(inner);
    }
    return out;
  }
  return value;
}

function unexpected(): ODataServiceError {
  return new ODataServiceError(
    "The service returned JSON in an unexpected shape for this OData version.",
  );
}
