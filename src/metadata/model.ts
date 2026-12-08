/** A version-neutral view of an OData service's $metadata (CSDL). */

export type ODataVersion = "2.0" | "4.0";

export interface Property {
  name: string;
  /** EDM type, e.g. "Edm.String", or the full name of a complex type. */
  type: string;
  nullable: boolean;
  maxLength?: number;
  precision?: number;
  scale?: number;
  label?: string;
  /** From SAP V2 annotations (sap:filterable etc.). Undefined means "not annotated". */
  filterable?: boolean;
  sortable?: boolean;
  creatable?: boolean;
  updatable?: boolean;
}

export interface NavigationProperty {
  name: string;
  /** Full name of the target entity type. */
  targetType: string;
  collection: boolean;
}

export interface StructuredType {
  name: string;
  fullName: string;
  properties: Property[];
  label?: string;
}

export interface EntityType extends StructuredType {
  keys: string[];
  navigation: NavigationProperty[];
  baseType?: string;
}

export interface EntitySet {
  name: string;
  /** Full name of the entity type. */
  entityType: string;
  label?: string;
  /** SAP V2 annotations sap:creatable / sap:updatable / sap:deletable. */
  creatable?: boolean;
  updatable?: boolean;
  deletable?: boolean;
  /** Navigation property name → target entity set name, when the metadata says. */
  navigationTargets: Record<string, string>;
}

export interface ServiceModel {
  version: ODataVersion;
  entitySets: Map<string, EntitySet>;
  entityTypes: Map<string, EntityType>;
  complexTypes: Map<string, StructuredType>;
}

export function entityTypeOf(model: ServiceModel, set: EntitySet): EntityType {
  const type = model.entityTypes.get(set.entityType);
  if (!type) throw new Error(`Entity type ${set.entityType} of ${set.name} not found in metadata`);
  return type;
}

export function findProperty(type: StructuredType, name: string): Property | undefined {
  return type.properties.find((p) => p.name === name);
}

export function findNavigation(type: EntityType, name: string): NavigationProperty | undefined {
  return type.navigation.find((n) => n.name === name);
}

export function shortName(fullName: string): string {
  const i = fullName.lastIndexOf(".");
  return i === -1 ? fullName : fullName.slice(i + 1);
}
