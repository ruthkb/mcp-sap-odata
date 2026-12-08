import { InvalidRequestError } from "../errors.js";
import type { EntityType, ODataVersion } from "../metadata/model.js";
import { findProperty } from "../metadata/model.js";

/** Key values as the agent sends them: an object, or a scalar for single-key entities. */
export type KeyInput = string | number | boolean | Record<string, string | number | boolean>;

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/;

/**
 * Formats a value as an OData URL literal for the given EDM type.
 * V2 and V4 differ (e.g. guid'…' vs bare GUIDs, 10L vs 10), and getting this
 * wrong is a classic source of 400 errors, so the server does it, not the agent.
 */
export function formatLiteral(
  value: string | number | boolean,
  edmType: string,
  version: ODataVersion,
  propertyName = "value",
): string {
  const v2 = version === "2.0";
  const text = String(value);
  const fail = (expected: string): never => {
    throw new InvalidRequestError(
      `Key "${propertyName}" (${edmType}) expects ${expected}, got ${JSON.stringify(value)}.`,
    );
  };

  switch (edmType) {
    case "Edm.String":
      return `'${text.replace(/'/g, "''")}'`;
    case "Edm.Guid":
      if (!GUID.test(text)) fail("a GUID such as 005056a1-2b3c-1edf-9a8b-7c6d5e4f3a2b");
      return v2 ? `guid'${text}'` : text;
    case "Edm.Boolean":
      if (text !== "true" && text !== "false") fail("true or false");
      return text;
    case "Edm.Byte":
    case "Edm.SByte":
    case "Edm.Int16":
    case "Edm.Int32":
      if (!/^-?\d+$/.test(text)) fail("an integer");
      return text;
    case "Edm.Int64":
      if (!/^-?\d+$/.test(text)) fail("an integer");
      return v2 ? `${text}L` : text;
    case "Edm.Decimal":
      if (!/^-?\d+(\.\d+)?$/.test(text)) fail("a decimal number");
      return v2 ? `${text}M` : text;
    case "Edm.Double":
    case "Edm.Single":
      if (!Number.isFinite(Number(text))) fail("a number");
      return v2 ? `${text}${edmType === "Edm.Double" ? "d" : "f"}` : text;
    case "Edm.DateTime": {
      // V2 only: datetime'YYYY-MM-DDThh:mm:ss' (no zone designator).
      const date = new Date(text);
      if (Number.isNaN(date.getTime())) fail("an ISO 8601 date-time");
      return `datetime'${date.toISOString().slice(0, 19)}'`;
    }
    case "Edm.DateTimeOffset": {
      const date = new Date(text);
      if (Number.isNaN(date.getTime())) fail("an ISO 8601 date-time");
      const iso = date.toISOString().replace(/\.000Z$/, "Z");
      return v2 ? `datetimeoffset'${iso}'` : iso;
    }
    case "Edm.Date":
      if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) fail("a date in YYYY-MM-DD format");
      return text;
    case "Edm.Time":
      if (!/^PT(\d+H)?(\d+M)?(\d+(\.\d+)?S)?$/.test(text)) fail("a duration such as PT10H30M00S");
      return `time'${text}'`;
    case "Edm.TimeOfDay":
      if (!/^\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text)) fail("a time such as 10:30:00");
      return text;
    default:
      throw new InvalidRequestError(
        `Key "${propertyName}" has type ${edmType}, which this server cannot use in a key.`,
      );
  }
}

/** Builds "('A1')" or "(OrderId='A1',ItemNo=10)" with every literal URL-encoded. */
export function keyPredicate(type: EntityType, key: KeyInput, version: ODataVersion): string {
  const keys = type.keys;
  let values: Record<string, string | number | boolean>;
  if (typeof key === "object") {
    values = key;
  } else if (keys.length === 1) {
    values = { [keys[0]!]: key };
  } else {
    throw new InvalidRequestError(
      `${type.name} has a composite key; pass an object with: ${keys.join(", ")}.`,
    );
  }

  const given = Object.keys(values);
  const missing = keys.filter((k) => !(k in values));
  const extra = given.filter((k) => !keys.includes(k));
  if (missing.length > 0 || extra.length > 0) {
    throw new InvalidRequestError(
      `The key of ${type.name} is (${keys.join(", ")}).` +
        (missing.length ? ` Missing: ${missing.join(", ")}.` : "") +
        (extra.length ? ` Not key fields: ${extra.join(", ")}.` : ""),
    );
  }

  const parts = keys.map((name) => {
    const prop = findProperty(type, name);
    const literal = formatLiteral(values[name]!, prop?.type ?? "Edm.String", version, name);
    return { name, literal: encodeURIComponent(literal) };
  });
  if (parts.length === 1) return `(${parts[0]!.literal})`;
  return `(${parts.map((p) => `${p.name}=${p.literal}`).join(",")})`;
}
