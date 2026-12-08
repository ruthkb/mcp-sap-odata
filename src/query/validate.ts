import { ForbiddenOperationError, InvalidRequestError } from "../errors.js";
import type {
  EntitySet,
  EntityType,
  Property,
  ServiceModel,
  StructuredType,
} from "../metadata/model.js";
import { entityTypeOf, findNavigation, findProperty } from "../metadata/model.js";
import { propertyReferences } from "./filter-lexer.js";
import { didYouMean } from "./suggest.js";

/**
 * Validates query options against $metadata and turns them into OData query
 * parameters. Agents use one path syntax ("Supplier/Name") for both versions;
 * the differences between V2 and V4 are handled here.
 */

export interface QueryInput {
  filter?: string;
  select?: string[];
  expand?: string[];
  orderby?: string;
  top?: number;
  skip?: number;
  count?: boolean;
}

export interface ResolvedSet {
  set: EntitySet;
  type: EntityType;
}

const MAX_SELECT = 100;
const MAX_EXPAND = 10;
const MAX_EXPAND_DEPTH = 3;
const MAX_REPORTED_ERRORS = 5;

/** Entity sets visible to the agent, honouring ODATA_ENTITY_SETS. */
export function visibleEntitySets(model: ServiceModel, exposed?: string[]): EntitySet[] {
  const all = [...model.entitySets.values()];
  return exposed ? all.filter((s) => exposed.includes(s.name)) : all;
}

export function resolveEntitySet(
  model: ServiceModel,
  name: string,
  exposed?: string[],
): ResolvedSet {
  const set = model.entitySets.get(name);
  if (!set || (exposed && !exposed.includes(name))) {
    const candidates = visibleEntitySets(model, exposed).map((s) => s.name);
    if (set) {
      throw new ForbiddenOperationError(
        `Entity set "${name}" is not exposed by this server (see ODATA_ENTITY_SETS).`,
      );
    }
    throw new InvalidRequestError(
      `Unknown entity set "${name}".${didYouMean(name, candidates)} Use odata_list_entity_sets to see them all.`,
    );
  }
  return { set, type: entityTypeOf(model, set) };
}

type PathEnd =
  | { kind: "property"; property: Property }
  | { kind: "navigation"; targetType: EntityType }
  | { kind: "complex"; type: StructuredType };

/** Walks "A/B/C" through navigation and complex properties. Throws with a suggestion on error. */
export function resolvePath(model: ServiceModel, root: EntityType, path: string): PathEnd {
  const segments = path.split("/");
  let current: StructuredType = root;
  let end: PathEnd = { kind: "navigation", targetType: root };
  segments.forEach((segment, index) => {
    if (end.kind === "property") {
      throw new InvalidRequestError(
        `"${path}": "${segments[index - 1]}" is a primitive property and has no "${segment}".`,
      );
    }
    const nav =
      "navigation" in current ? findNavigation(current as EntityType, segment) : undefined;
    if (nav) {
      const target = model.entityTypes.get(nav.targetType);
      if (!target)
        throw new InvalidRequestError(`"${path}": target type ${nav.targetType} is unknown.`);
      current = target;
      end = { kind: "navigation", targetType: target };
      return;
    }
    const prop = findProperty(current, segment);
    if (!prop) {
      const names = [
        ...current.properties.map((p) => p.name),
        ...("navigation" in current ? (current as EntityType).navigation.map((n) => n.name) : []),
      ];
      throw new InvalidRequestError(
        `Unknown field "${segment}"${segment === path ? "" : ` in "${path}"`} (type ${current.name}).` +
          didYouMean(segment, names),
      );
    }
    const complex = model.complexTypes.get(prop.type);
    if (complex) {
      current = complex;
      end = { kind: "complex", type: complex };
    } else {
      end = { kind: "property", property: prop };
    }
  });
  return end;
}

export function buildQueryOptions(
  model: ServiceModel,
  resolved: ResolvedSet,
  input: QueryInput,
): Record<string, string> {
  const errors: string[] = [];
  const attempt = (fn: () => void) => {
    try {
      fn();
    } catch (error) {
      if (error instanceof InvalidRequestError) errors.push(error.message);
      else throw error;
    }
  };
  const { type } = resolved;

  const select = clean(input.select);
  const expand = clean(input.expand);
  if (select.length > MAX_SELECT) errors.push(`select accepts at most ${MAX_SELECT} fields.`);
  if (expand.length > MAX_EXPAND) errors.push(`expand accepts at most ${MAX_EXPAND} paths.`);

  for (const path of expand) {
    attempt(() => {
      if (path.includes("(")) {
        throw new InvalidRequestError(
          `expand "${path}": nested options are not supported. Use plain paths such as "Supplier" or "Items/Product" and put fields in select as "Items/Quantity".`,
        );
      }
      if (path.split("/").length > MAX_EXPAND_DEPTH) {
        throw new InvalidRequestError(
          `expand "${path}" is deeper than ${MAX_EXPAND_DEPTH} levels.`,
        );
      }
      assertNavigationPath(model, type, path);
    });
  }

  // A select path through a navigation property needs that navigation expanded.
  const expanded = new Set(expand);
  for (const path of select) {
    if (path === "*") continue;
    attempt(() => {
      resolvePath(model, type, path);
      const navPrefix = navigationPrefix(model, type, path);
      if (navPrefix && !expanded.has(navPrefix)) {
        expanded.add(navPrefix);
        expand.push(navPrefix);
      }
    });
  }

  const orderby: string[] = [];
  if (input.orderby?.trim()) {
    for (const item of input.orderby
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)) {
      attempt(() => {
        const match = /^([A-Za-z_][\w/]*)(?:\s+(asc|desc))?$/i.exec(item);
        if (!match)
          throw new InvalidRequestError(
            `orderby "${item}" must look like "Field" or "Field desc".`,
          );
        const end = resolvePath(model, type, match[1]!);
        if (end.kind !== "property") {
          throw new InvalidRequestError(`orderby "${match[1]}" must point to a primitive field.`);
        }
        if (end.property.sortable === false) {
          throw new InvalidRequestError(`"${match[1]}" is marked as not sortable in the metadata.`);
        }
        orderby.push(match[2] ? `${match[1]} ${match[2].toLowerCase()}` : match[1]!);
      });
    }
  }

  const filter = input.filter?.trim();
  if (filter) {
    attempt(() => {
      for (const ref of propertyReferences(filter)) {
        attempt(() => {
          const end = resolvePath(model, type, ref.path);
          if (end.kind === "property" && end.property.filterable === false) {
            throw new InvalidRequestError(
              `"${ref.path}" is marked as not filterable in the metadata.`,
            );
          }
        });
      }
    });
  }

  if (errors.length > 0) {
    const shown = errors.slice(0, MAX_REPORTED_ERRORS);
    const more = errors.length - shown.length;
    throw new InvalidRequestError(
      `Invalid query for ${resolved.set.name}:\n- ${shown.join("\n- ")}` +
        (more > 0 ? `\n- (${more} more)` : "") +
        `\nUse odata_describe_entity to see the available fields.`,
    );
  }

  const params: Record<string, string> = {};
  if (filter) params.$filter = filter;
  if (orderby.length > 0) params.$orderby = orderby.join(",");
  if (input.top !== undefined) params.$top = String(input.top);
  if (input.skip) params.$skip = String(input.skip);

  if (model.version === "2.0") {
    if (input.count) params.$inlinecount = "allpages";
    const v2Select = [...select];
    // In V2 an expanded navigation only appears in the result if $select includes it.
    if (v2Select.length > 0) {
      for (const path of expand) {
        if (!v2Select.some((s) => s === path || s.startsWith(`${path}/`))) v2Select.push(path);
      }
    }
    if (v2Select.length > 0) params.$select = v2Select.join(",");
    if (expand.length > 0) params.$expand = expand.join(",");
  } else {
    if (input.count) params.$count = "true";
    const tree = buildExpandTree(model, type, select, expand);
    if (tree.select.length > 0) params.$select = tree.select.join(",");
    const expandText = renderExpand(tree);
    if (expandText) params.$expand = expandText;
  }
  return params;
}

/** Converts select/expand path lists to the input of the single-entity read. */
export function buildSelectExpand(
  model: ServiceModel,
  resolved: ResolvedSet,
  select?: string[],
  expand?: string[],
): Record<string, string> {
  const input: QueryInput = {};
  if (select) input.select = select;
  if (expand) input.expand = expand;
  return buildQueryOptions(model, resolved, input);
}

function assertNavigationPath(model: ServiceModel, root: EntityType, path: string): void {
  let current = root;
  for (const segment of path.split("/")) {
    const nav = findNavigation(current, segment);
    if (!nav) {
      throw new InvalidRequestError(
        `expand "${path}": "${segment}" is not a navigation property of ${current.name}.` +
          didYouMean(
            segment,
            current.navigation.map((n) => n.name),
          ),
      );
    }
    const target = model.entityTypes.get(nav.targetType);
    if (!target)
      throw new InvalidRequestError(`expand "${path}": target type ${nav.targetType} is unknown.`);
    current = target;
  }
}

/** For "A/B/Field" where A and B are navigations, returns "A/B". */
function navigationPrefix(model: ServiceModel, root: EntityType, path: string): string | undefined {
  const segments = path.split("/");
  let current: EntityType | undefined = root;
  const navs: string[] = [];
  for (const segment of segments.slice(0, -1)) {
    const nav: ReturnType<typeof findNavigation> = current && findNavigation(current, segment);
    if (!nav) break;
    navs.push(segment);
    current = model.entityTypes.get(nav.targetType);
  }
  return navs.length > 0 ? navs.join("/") : undefined;
}

interface ExpandNode {
  select: string[];
  children: Map<string, ExpandNode>;
}

function buildExpandTree(
  model: ServiceModel,
  root: EntityType,
  select: string[],
  expand: string[],
): ExpandNode {
  const tree: ExpandNode = { select: [], children: new Map() };
  const nodeFor = (navPath: string): ExpandNode => {
    let node = tree;
    for (const segment of navPath.split("/")) {
      let child = node.children.get(segment);
      if (!child) {
        child = { select: [], children: new Map() };
        node.children.set(segment, child);
      }
      node = child;
    }
    return node;
  };
  for (const path of expand) nodeFor(path);
  for (const path of select) {
    const prefix = path === "*" ? undefined : navigationPrefix(model, root, path);
    if (prefix) nodeFor(prefix).select.push(path.slice(prefix.length + 1));
    else tree.select.push(path);
  }
  return tree;
}

function renderExpand(node: ExpandNode): string {
  return [...node.children]
    .map(([name, child]) => {
      const options: string[] = [];
      if (child.select.length > 0) options.push(`$select=${child.select.join(",")}`);
      const nested = renderExpand(child);
      if (nested) options.push(`$expand=${nested}`);
      return options.length > 0 ? `${name}(${options.join(";")})` : name;
    })
    .join(",");
}

function clean(list: string[] | undefined): string[] {
  return [...new Set((list ?? []).map((s) => s.trim()).filter(Boolean))];
}
