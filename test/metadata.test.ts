import { describe, expect, it } from "vitest";
import { ODataServiceError } from "../src/errors.js";
import { parseMetadata } from "../src/metadata/parse.js";
import { v2Model, v4Model } from "./helpers.js";

describe("parseMetadata (V2)", () => {
  const model = v2Model();

  it("detects the version and entity sets", () => {
    expect(model.version).toBe("2.0");
    expect([...model.entitySets.keys()].sort()).toEqual([
      "Equipments",
      "MaintenanceOrders",
      "Notifications",
      "OrderOperations",
      "Plants",
    ]);
  });

  it("reads keys, properties and SAP annotations", () => {
    const type = model.entityTypes.get("DEMO_MAINT_SRV.Equipment")!;
    expect(type.keys).toEqual(["EquipmentId"]);
    const note = type.properties.find((p) => p.name === "InternalNote")!;
    expect(note.filterable).toBe(false);
    expect(note.sortable).toBe(false);
    const id = type.properties.find((p) => p.name === "EquipmentId")!;
    expect(id).toMatchObject({ nullable: false, maxLength: 18, label: "Equipment" });
    const plants = model.entitySets.get("Plants")!;
    expect(plants).toMatchObject({
      creatable: false,
      updatable: false,
      deletable: false,
      label: "Plants",
    });
  });

  it("resolves navigation through associations and association sets", () => {
    const type = model.entityTypes.get("DEMO_MAINT_SRV.Equipment")!;
    expect(type.navigation).toEqual([
      { name: "Plant", targetType: "DEMO_MAINT_SRV.Plant", collection: false },
      { name: "Orders", targetType: "DEMO_MAINT_SRV.MaintenanceOrder", collection: true },
    ]);
    expect(model.entitySets.get("Equipments")!.navigationTargets).toEqual({
      Plant: "Plants",
      Orders: "MaintenanceOrders",
    });
  });

  it("reads composite keys and complex types", () => {
    expect(model.entityTypes.get("DEMO_MAINT_SRV.OrderOperation")!.keys).toEqual([
      "OrderId",
      "OperationNo",
    ]);
    expect(model.complexTypes.get("DEMO_MAINT_SRV.Address")!.properties.map((p) => p.name)).toEqual(
      ["Street", "City", "Country"],
    );
  });
});

describe("parseMetadata (V4)", () => {
  const model = v4Model();

  it("detects the version and resolves schema aliases", () => {
    expect(model.version).toBe("4.0");
    expect(model.entitySets.get("Equipments")!.entityType).toBe("demo.maintenance.Equipment");
    const plant = model.entityTypes.get("demo.maintenance.Plant")!;
    expect(plant.properties.find((p) => p.name === "Address")!.type).toBe(
      "demo.maintenance.Address",
    );
  });

  it("reads navigation properties and bindings", () => {
    const order = model.entityTypes.get("demo.maintenance.MaintenanceOrder")!;
    expect(order.navigation).toContainEqual({
      name: "Operations",
      targetType: "demo.maintenance.OrderOperation",
      collection: true,
    });
    expect(model.entitySets.get("MaintenanceOrders")!.navigationTargets.Equipment).toBe(
      "Equipments",
    );
  });

  it("reads inline and external labels", () => {
    const plant = model.entityTypes.get("demo.maintenance.Plant")!;
    expect(plant.properties.find((p) => p.name === "Name")!.label).toBe("Plant Name");
    const equipment = model.entityTypes.get("demo.maintenance.Equipment")!;
    expect(equipment.properties.find((p) => p.name === "Description")!.label).toBe(
      "Equipment Description",
    );
  });
});

describe("parseMetadata (errors and inheritance)", () => {
  it("rejects documents that are not CSDL", () => {
    expect(() => parseMetadata("<html><body>Login</body></html>")).toThrow(ODataServiceError);
  });

  it("inherits keys and properties from a base type", () => {
    const model = parseMetadata(`<?xml version="1.0"?>
      <edmx:Edmx Version="4.0" xmlns:edmx="http://docs.oasis-open.org/odata/ns/edmx">
        <edmx:DataServices>
          <Schema Namespace="ns" xmlns="http://docs.oasis-open.org/odata/ns/edm">
            <EntityType Name="Base"><Key><PropertyRef Name="Id"/></Key>
              <Property Name="Id" Type="Edm.Int32" Nullable="false"/></EntityType>
            <EntityType Name="Child" BaseType="ns.Base"><Property Name="Extra" Type="Edm.String"/></EntityType>
            <EntityContainer Name="C"><EntitySet Name="Children" EntityType="ns.Child"/></EntityContainer>
          </Schema>
        </edmx:DataServices>
      </edmx:Edmx>`);
    const child = model.entityTypes.get("ns.Child")!;
    expect(child.keys).toEqual(["Id"]);
    expect(child.properties.map((p) => p.name)).toEqual(["Id", "Extra"]);
  });
});
