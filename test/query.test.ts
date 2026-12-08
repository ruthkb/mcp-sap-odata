import { describe, expect, it } from "vitest";
import { ForbiddenOperationError, InvalidRequestError } from "../src/errors.js";
import { propertyReferences, tokenize } from "../src/query/filter-lexer.js";
import { suggest } from "../src/query/suggest.js";
import { formatLiteral, keyPredicate } from "../src/query/url.js";
import { buildQueryOptions, resolveEntitySet } from "../src/query/validate.js";
import { v2Model, v4Model } from "./helpers.js";

describe("filter lexer", () => {
  it("finds property paths and ignores keywords, functions and literals", () => {
    const refs = propertyReferences(
      "Status eq 'IN ''USE''' and startswith(Description,'Pump') and Weight gt 10.5M and InstalledOn ge datetime'2024-01-01T00:00:00' and Plant/Name ne null",
    ).map((r) => r.path);
    expect(refs).toEqual(["Status", "Description", "Weight", "InstalledOn", "Plant/Name"]);
  });

  it("handles V4 literals, lambdas and enum-like qualified names", () => {
    const refs = propertyReferences(
      "Orders/any(o: o/Priority le 2) and InstalledOn lt 2024-05-01 and NotificationUuid eq 0a1b2c3d-1111-2222-3333-444455556666 and Status eq demo.Status'ACTIVE'",
    ).map((r) => r.path);
    expect(refs).toEqual(["Orders", "InstalledOn", "NotificationUuid", "Status"]);
  });

  it("rejects malformed filters", () => {
    expect(() => tokenize("Name eq 'open")).toThrow(/unterminated/);
    expect(() => tokenize("(Name eq 'a'")).toThrow(/unmatched/);
    expect(() => tokenize("Name eq 'a')")).toThrow(/unmatched/);
    expect(() => tokenize("Name ; drop")).toThrow(/unexpected character/);
  });
});

describe("suggest", () => {
  it("ranks case-insensitive, substring and close matches", () => {
    expect(suggest("description", ["Description", "Status"])).toEqual(["Description"]);
    expect(suggest("Equipment", ["EquipmentId", "Plant"])).toEqual(["EquipmentId"]);
    expect(suggest("Stauts", ["Status", "Weight"])).toEqual(["Status"]);
    expect(suggest("Zzz", ["Status"])).toEqual([]);
  });
});

describe("key literals", () => {
  const v2 = v2Model();
  const v4 = v4Model();
  const operationV2 = v2.entityTypes.get("DEMO_MAINT_SRV.OrderOperation")!;

  it("formats V2 and V4 literals differently", () => {
    const guid = "0a1b2c3d-1111-2222-3333-444455556666";
    expect(formatLiteral(guid, "Edm.Guid", "2.0")).toBe(`guid'${guid}'`);
    expect(formatLiteral(guid, "Edm.Guid", "4.0")).toBe(guid);
    expect(formatLiteral("42", "Edm.Int64", "2.0")).toBe("42L");
    expect(formatLiteral(1.5, "Edm.Decimal", "2.0")).toBe("1.5M");
    expect(formatLiteral("2024-03-01T10:00:00Z", "Edm.DateTime", "2.0")).toBe(
      "datetime'2024-03-01T10:00:00'",
    );
    expect(formatLiteral("2024-03-01T10:00:00Z", "Edm.DateTimeOffset", "4.0")).toBe(
      "2024-03-01T10:00:00Z",
    );
    expect(formatLiteral("O'Brien", "Edm.String", "4.0")).toBe("'O''Brien'");
  });

  it("validates values against the type", () => {
    expect(() => formatLiteral("abc", "Edm.Int32", "4.0")).toThrow(InvalidRequestError);
    expect(() => formatLiteral("not-a-guid", "Edm.Guid", "2.0")).toThrow(/GUID/);
  });

  it("builds single and composite key predicates", () => {
    const equipment = v4.entityTypes.get("demo.maintenance.Equipment")!;
    expect(keyPredicate(equipment, "PUMP-01", "4.0")).toBe("('PUMP-01')");
    expect(keyPredicate(equipment, { EquipmentId: "A/B" }, "4.0")).toBe("('A%2FB')");
    expect(keyPredicate(operationV2, { OrderId: "4711", OperationNo: 10 }, "2.0")).toBe(
      "(OrderId='4711',OperationNo=10)",
    );
  });

  it("explains missing and extra key fields", () => {
    expect(() => keyPredicate(operationV2, "4711", "2.0")).toThrow(/composite key/);
    expect(() => keyPredicate(operationV2, { OrderId: "4711", Text: "x" }, "2.0")).toThrow(
      /Missing: OperationNo.*Not key fields: Text/,
    );
  });
});

describe("buildQueryOptions", () => {
  const v2 = v2Model();
  const v4 = v4Model();

  it("resolves entity sets with suggestions and exposure rules", () => {
    expect(() => resolveEntitySet(v2, "Equipment")).toThrow(/Did you mean "Equipments"/);
    expect(() => resolveEntitySet(v2, "Plants", ["Equipments"])).toThrow(ForbiddenOperationError);
  });

  it("builds V2 options, adding expanded navigations to $select", () => {
    const params = buildQueryOptions(v2, resolveEntitySet(v2, "Equipments"), {
      filter: "Status eq 'ACTV'",
      select: ["EquipmentId", "Plant/Name"],
      orderby: "InstalledOn desc",
      top: 11,
      skip: 20,
      count: true,
    });
    expect(params).toEqual({
      $filter: "Status eq 'ACTV'",
      $orderby: "InstalledOn desc",
      $top: "11",
      $skip: "20",
      $inlinecount: "allpages",
      $select: "EquipmentId,Plant/Name",
      $expand: "Plant",
    });
  });

  it("adds a bare expanded navigation to the V2 $select list", () => {
    const params = buildQueryOptions(v2, resolveEntitySet(v2, "Equipments"), {
      select: ["EquipmentId"],
      expand: ["Orders"],
    });
    expect(params.$select).toBe("EquipmentId,Orders");
  });

  it("builds nested V4 $expand with $select from the same path syntax", () => {
    const params = buildQueryOptions(v4, resolveEntitySet(v4, "Equipments"), {
      select: ["EquipmentId", "Plant/Name", "Orders/OrderId", "Orders/Operations/Text"],
      count: true,
    });
    expect(params).toEqual({
      $count: "true",
      $select: "EquipmentId",
      $expand: "Plant($select=Name),Orders($select=OrderId;$expand=Operations($select=Text))",
    });
  });

  it("reports every invalid field with suggestions in one message", () => {
    let message = "";
    try {
      buildQueryOptions(v2, resolveEntitySet(v2, "Equipments"), {
        select: ["Descripton"],
        filter: "Stauts eq 'X'",
        orderby: "InternalNote",
        expand: ["Plants"],
      });
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('Unknown field "Descripton"');
    expect(message).toContain('Did you mean "Description"');
    expect(message).toContain('"Stauts"');
    expect(message).toContain("not sortable");
    expect(message).toContain('"Plants" is not a navigation property');
  });

  it("rejects non-filterable fields and nested expand options", () => {
    expect(() =>
      buildQueryOptions(v2, resolveEntitySet(v2, "Equipments"), { filter: "InternalNote eq 'x'" }),
    ).toThrow(/not filterable/);
    expect(() =>
      buildQueryOptions(v4, resolveEntitySet(v4, "Equipments"), { expand: ["Orders($top=1)"] }),
    ).toThrow(/nested options/);
  });

  it("walks complex properties", () => {
    const params = buildQueryOptions(v4, resolveEntitySet(v4, "Plants"), {
      filter: "Address/Country eq 'DE'",
      select: ["Address/City"],
    });
    expect(params.$select).toBe("Address/City");
    expect(() =>
      buildQueryOptions(v4, resolveEntitySet(v4, "Plants"), { select: ["Address/Town"] }),
    ).toThrow(/Did you mean "City"|Unknown field "Town"/);
  });
});
