import { InvalidRequestError } from "../errors.js";

/**
 * A deliberately small $filter tokenizer. It is not a full OData parser: it
 * only needs to find which identifiers are property paths so they can be
 * checked against $metadata. The OData service remains the final validator.
 */

export type Token =
  | { kind: "string"; value: string }
  | { kind: "literal"; value: string }
  | { kind: "identifier"; value: string; position: number }
  | { kind: "punct"; value: "(" | ")" | "," | ":" };

export const MAX_FILTER_LENGTH = 2_000;

const GUID = /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}/;
const NUMBER_LIKE = /^-?[0-9][0-9A-Za-z.:+-]*/;
const IDENTIFIER = /^[A-Za-z_$@][A-Za-z0-9_./$@]*/;

export function tokenize(filter: string): Token[] {
  if (filter.length > MAX_FILTER_LENGTH) {
    throw new InvalidRequestError(`filter is longer than ${MAX_FILTER_LENGTH} characters.`);
  }
  const tokens: Token[] = [];
  let i = 0;
  let depth = 0;
  while (i < filter.length) {
    const ch = filter[i]!;
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'") {
      const end = readStringEnd(filter, i);
      tokens.push({ kind: "string", value: filter.slice(i, end) });
      i = end;
      continue;
    }
    if (ch === "(" || ch === ")" || ch === "," || ch === ":") {
      if (ch === "(") depth++;
      if (ch === ")" && --depth < 0) throw new InvalidRequestError("filter has an unmatched ')'.");
      tokens.push({ kind: "punct", value: ch });
      i++;
      continue;
    }
    const rest = filter.slice(i);
    const guid = GUID.exec(rest);
    if (guid) {
      tokens.push({ kind: "literal", value: guid[0] });
      i += guid[0].length;
      continue;
    }
    const number = NUMBER_LIKE.exec(rest);
    if (number) {
      tokens.push({ kind: "literal", value: number[0] });
      i += number[0].length;
      continue;
    }
    const identifier = IDENTIFIER.exec(rest);
    if (identifier) {
      const value = identifier[0];
      // Typed literals such as datetime'2024-01-01T00:00:00' or guid'...'.
      if (filter[i + value.length] === "'") {
        const end = readStringEnd(filter, i + value.length);
        tokens.push({ kind: "literal", value: filter.slice(i, end) });
        i = end;
        continue;
      }
      tokens.push({ kind: "identifier", value, position: i });
      i += value.length;
      continue;
    }
    throw new InvalidRequestError(`filter has an unexpected character "${ch}" at position ${i}.`);
  }
  if (depth !== 0) throw new InvalidRequestError("filter has an unmatched '('.");
  return tokens;
}

function readStringEnd(text: string, start: number): number {
  let i = start + 1;
  while (i < text.length) {
    if (text[i] === "'") {
      if (text[i + 1] === "'") {
        i += 2;
        continue;
      }
      return i + 1;
    }
    i++;
  }
  throw new InvalidRequestError("filter has an unterminated string literal.");
}

export const FILTER_KEYWORDS = new Set([
  "eq",
  "ne",
  "gt",
  "ge",
  "lt",
  "le",
  "and",
  "or",
  "not",
  "has",
  "in",
  "add",
  "sub",
  "mul",
  "div",
  "divby",
  "mod",
  "true",
  "false",
  "null",
  "asc",
  "desc",
  "INF",
  "NaN",
]);

export interface PropertyReference {
  path: string;
  position: number;
}

/**
 * Returns the identifiers in a $filter that refer to properties of the
 * queried entity (functions, keywords, lambda variables and literals excluded).
 */
export function propertyReferences(filter: string): PropertyReference[] {
  const tokens = tokenize(filter);
  const lambdaVariables = new Set<string>();
  // Lambda variables: "any(x: ..." / "all(x: ...".
  for (let i = 0; i + 2 < tokens.length; i++) {
    const t = tokens[i]!;
    const next = tokens[i + 1]!;
    const colon = tokens[i + 2]!;
    if (
      t.kind === "punct" &&
      t.value === "(" &&
      next.kind === "identifier" &&
      colon.kind === "punct" &&
      colon.value === ":"
    ) {
      lambdaVariables.add(next.value);
    }
  }

  const refs: PropertyReference[] = [];
  tokens.forEach((token, index) => {
    if (token.kind !== "identifier") return;
    const { value } = token;
    const next = tokens[index + 1];
    const isCall = next?.kind === "punct" && next.value === "(";
    if (FILTER_KEYWORDS.has(value) || value.startsWith("$") || value.startsWith("@")) return;
    const root = value.split("/")[0]!;
    if (lambdaVariables.has(root)) return;
    if (isCall) {
      // "Items/any(" → the property path is "Items"; "startswith(" is a function.
      const slash = value.lastIndexOf("/");
      if (slash > 0) refs.push({ path: value.slice(0, slash), position: token.position });
      return;
    }
    // Qualified names such as Namespace.EnumType are not property paths.
    if (value.includes(".") && !value.includes("/")) return;
    refs.push({ path: value, position: token.position });
  });
  return refs;
}
