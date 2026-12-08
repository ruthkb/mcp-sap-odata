import { XMLParser } from "fast-xml-parser";
import { ODataServiceError } from "../errors.js";
import type {
  EntitySet,
  EntityType,
  NavigationProperty,
  ODataVersion,
  Property,
  ServiceModel,
  StructuredType,
} from "./model.js";

/**
 * Parses an OData V2 or V4 $metadata document (CSDL XML) into a ServiceModel.
 * Only what the tools need is extracted: entity sets, entity/complex types,
 * keys, properties, navigation and a few labels/SAP annotations.
 */

const ARRAY_TAGS = new Set([
  "Schema",
  "EntityContainer",
  "EntityType",
  "ComplexType",
  "Property",
  "NavigationProperty",
  "PropertyRef",
  "EntitySet",
  "Association",
  "AssociationSet",
  "End",
  "NavigationPropertyBinding",
  "Annotations",
  "Annotation",
]);

type XmlNode = Record<string, unknown>;

const parser = new XMLParser({
  ignoreAttributes: false,
  attributeNamePrefix: "@",
  removeNSPrefix: true,
  parseAttributeValue: false,
  parseTagValue: false,
  isArray: (tagName) => ARRAY_TAGS.has(tagName),
});

export function parseMetadata(xml: string): ServiceModel {
  let doc: XmlNode;
  try {
    doc = parser.parse(xml) as XmlNode;
  } catch (error) {
    throw new ODataServiceError(`$metadata is not valid XML: ${(error as Error).message}`);
  }
  const edmx = doc["Edmx"] as XmlNode | undefined;
  const dataServices = edmx?.["DataServices"] as XmlNode | undefined;
  if (!edmx || !dataServices) {
    throw new ODataServiceError(
      "$metadata does not look like an OData CSDL document (no Edmx/DataServices).",
    );
  }
  const version: ODataVersion = String(edmx["@Version"] ?? "").startsWith("4") ? "4.0" : "2.0";
  const schemas = asArray<XmlNode>(dataServices["Schema"]);

  // Aliases (mostly V4) let type references use a short prefix instead of the namespace.
  const aliases = new Map<string, string>();
  for (const schema of schemas) {
    const alias = attr(schema, "Alias");
    if (alias) aliases.set(alias, attr(schema, "Namespace") ?? alias);
  }
  const resolve = (typeName: string): string => {
    const i = typeName.lastIndexOf(".");
    if (i === -1) return typeName;
    const ns = typeName.slice(0, i);
    const target = aliases.get(ns);
    return target ? `${target}${typeName.slice(i)}` : typeName;
  };

  const model: ServiceModel = {
    version,
    entitySets: new Map(),
    entityTypes: new Map(),
    complexTypes: new Map(),
  };
  const associations = new Map<string, Map<string, { type: string; multiplicity: string }>>();
  const externalLabels = new Map<string, string>();
  const navRoles = new Map<string, { relationship: string; toRole: string }>();

  for (const schema of schemas) {
    const ns = attr(schema, "Namespace") ?? "";

    for (const node of asArray<XmlNode>(schema["Association"])) {
      const ends = new Map<string, { type: string; multiplicity: string }>();
      for (const end of asArray<XmlNode>(node["End"])) {
        ends.set(attr(end, "Role") ?? "", {
          type: resolve(attr(end, "Type") ?? ""),
          multiplicity: attr(end, "Multiplicity") ?? "1",
        });
      }
      associations.set(`${ns}.${attr(node, "Name")}`, ends);
    }

    for (const node of asArray<XmlNode>(schema["ComplexType"])) {
      const type = parseStructured(node, ns, resolve);
      model.complexTypes.set(type.fullName, type);
    }

    for (const node of asArray<XmlNode>(schema["EntityType"])) {
      const base = parseStructured(node, ns, resolve);
      const key = node["Key"] as XmlNode | undefined;
      const entity: EntityType = {
        ...base,
        keys: asArray<XmlNode>(key?.["PropertyRef"]).map((r) => attr(r, "Name") ?? ""),
        navigation: [],
      };
      const baseType = attr(node, "BaseType");
      if (baseType) entity.baseType = resolve(baseType);
      for (const nav of asArray<XmlNode>(node["NavigationProperty"])) {
        const parsed = parseNavigation(nav, resolve, associations);
        if (!parsed) continue;
        entity.navigation.push(parsed);
        const relationship = attr(nav, "Relationship");
        if (relationship) {
          navRoles.set(`${entity.fullName}/${parsed.name}`, {
            relationship: resolve(relationship),
            toRole: attr(nav, "ToRole") ?? "",
          });
        }
      }
      model.entityTypes.set(entity.fullName, entity);
    }

    for (const annotations of asArray<XmlNode>(schema["Annotations"])) {
      const target = attr(annotations, "Target");
      const label = labelFrom(annotations);
      if (target && label) externalLabels.set(resolveTarget(target, resolve), label);
    }
  }

  applyInheritance(model);
  applyExternalLabels(model, externalLabels);

  for (const schema of schemas) {
    for (const container of asArray<XmlNode>(schema["EntityContainer"])) {
      const containerSets = asArray<XmlNode>(container["EntitySet"]);
      for (const node of containerSets) {
        const set = parseEntitySet(node, resolve);
        model.entitySets.set(set.name, set);
      }
      if (version === "2.0") linkAssociationSets(model, container, resolve, navRoles);
    }
  }
  return model;
}

function parseStructured(
  node: XmlNode,
  ns: string,
  resolve: (t: string) => string,
): StructuredType {
  const name = attr(node, "Name") ?? "";
  const type: StructuredType = {
    name,
    fullName: `${ns}.${name}`,
    properties: asArray<XmlNode>(node["Property"]).map((p) => parseProperty(p, resolve)),
  };
  const label = attr(node, "label") ?? labelFrom(node);
  if (label) type.label = label;
  return type;
}

function parseProperty(node: XmlNode, resolve: (t: string) => string): Property {
  const prop: Property = {
    name: attr(node, "Name") ?? "",
    type: resolve(attr(node, "Type") ?? "Edm.String"),
    nullable: attr(node, "Nullable") !== "false",
  };
  const maxLength = Number(attr(node, "MaxLength"));
  if (Number.isInteger(maxLength) && maxLength > 0) prop.maxLength = maxLength;
  const precision = Number(attr(node, "Precision"));
  if (Number.isInteger(precision)) prop.precision = precision;
  const scale = Number(attr(node, "Scale"));
  if (Number.isInteger(scale)) prop.scale = scale;
  // V2: sap:label (namespace prefix removed by the parser); V4: Common.Label / Core.Description.
  const label = attr(node, "label") ?? labelFrom(node);
  if (label) prop.label = label;
  for (const flag of ["filterable", "sortable", "creatable", "updatable"] as const) {
    const value = attr(node, flag);
    if (value !== undefined) prop[flag] = value !== "false";
  }
  return prop;
}

function parseNavigation(
  node: XmlNode,
  resolve: (t: string) => string,
  associations: Map<string, Map<string, { type: string; multiplicity: string }>>,
): NavigationProperty | undefined {
  const name = attr(node, "Name") ?? "";
  const v4Type = attr(node, "Type");
  if (v4Type) {
    const match = /^Collection\((.+)\)$/.exec(v4Type);
    return { name, targetType: resolve(match ? match[1]! : v4Type), collection: !!match };
  }
  // V2: resolve the target through the Association and its "ToRole" end.
  const relationship = resolve(attr(node, "Relationship") ?? "");
  const end = associations.get(relationship)?.get(attr(node, "ToRole") ?? "");
  if (!end) return undefined;
  return { name, targetType: end.type, collection: end.multiplicity === "*" };
}

function parseEntitySet(node: XmlNode, resolve: (t: string) => string): EntitySet {
  const set: EntitySet = {
    name: attr(node, "Name") ?? "",
    entityType: resolve(attr(node, "EntityType") ?? ""),
    navigationTargets: {},
  };
  const label = attr(node, "label") ?? labelFrom(node);
  if (label) set.label = label;
  for (const flag of ["creatable", "updatable", "deletable"] as const) {
    const value = attr(node, flag);
    if (value !== undefined) set[flag] = value !== "false";
  }
  for (const binding of asArray<XmlNode>(node["NavigationPropertyBinding"])) {
    const path = attr(binding, "Path");
    const target = attr(binding, "Target");
    if (path && target) {
      // Target can be "SetName" or "Container/SetName"; we only need the set name.
      set.navigationTargets[path] = target.slice(target.lastIndexOf("/") + 1);
    }
  }
  return set;
}

/** V2: AssociationSets tell which entity set a navigation property leads to. */
function linkAssociationSets(
  model: ServiceModel,
  container: XmlNode,
  resolve: (t: string) => string,
  navRoles: Map<string, { relationship: string; toRole: string }>,
): void {
  const byAssociation = new Map<string, Map<string, string>>();
  for (const node of asArray<XmlNode>(container["AssociationSet"])) {
    const roles = new Map<string, string>();
    for (const end of asArray<XmlNode>(node["End"])) {
      roles.set(attr(end, "Role") ?? "", attr(end, "EntitySet") ?? "");
    }
    byAssociation.set(resolve(attr(node, "Association") ?? ""), roles);
  }
  for (const set of model.entitySets.values()) {
    const type = model.entityTypes.get(set.entityType);
    if (!type) continue;
    for (const nav of type.navigation) {
      const info = navRoles.get(`${type.fullName}/${nav.name}`);
      const target = info && byAssociation.get(info.relationship)?.get(info.toRole);
      if (target) set.navigationTargets[nav.name] ??= target;
    }
  }
}

function applyInheritance(model: ServiceModel): void {
  const resolved = new Set<string>();
  const visit = (type: EntityType, depth: number): void => {
    if (resolved.has(type.fullName) || !type.baseType || depth > 10) return;
    const base = model.entityTypes.get(type.baseType);
    if (base) {
      visit(base, depth + 1);
      if (type.keys.length === 0) type.keys = [...base.keys];
      const own = new Set(type.properties.map((p) => p.name));
      type.properties = [...base.properties.filter((p) => !own.has(p.name)), ...type.properties];
      const ownNav = new Set(type.navigation.map((n) => n.name));
      type.navigation = [...base.navigation.filter((n) => !ownNav.has(n.name)), ...type.navigation];
    }
    resolved.add(type.fullName);
  };
  for (const type of model.entityTypes.values()) visit(type, 0);
}

function applyExternalLabels(model: ServiceModel, labels: Map<string, string>): void {
  const types: StructuredType[] = [...model.entityTypes.values(), ...model.complexTypes.values()];
  for (const type of types) {
    const typeLabel = labels.get(type.fullName);
    if (typeLabel && !type.label) type.label = typeLabel;
    for (const prop of type.properties) {
      const label = labels.get(`${type.fullName}/${prop.name}`);
      if (label && !prop.label) prop.label = label;
    }
  }
}

function resolveTarget(target: string, resolve: (t: string) => string): string {
  const slash = target.indexOf("/");
  return slash === -1 ? resolve(target) : resolve(target.slice(0, slash)) + target.slice(slash);
}

const LABEL_TERM = /(^|\.)(Common(\.v1)?\.Label|Core(\.V1)?\.Description)$/i;

function labelFrom(node: XmlNode): string | undefined {
  for (const annotation of asArray<XmlNode>(node["Annotation"])) {
    const term = attr(annotation, "Term");
    const value = attr(annotation, "String");
    if (term && value && LABEL_TERM.test(term)) return value;
  }
  return undefined;
}

function attr(node: XmlNode, name: string): string | undefined {
  const value = node[`@${name}`];
  return value === undefined ? undefined : String(value);
}

function asArray<T>(value: unknown): T[] {
  if (value === undefined || value === null) return [];
  return (Array.isArray(value) ? value : [value]) as T[];
}
