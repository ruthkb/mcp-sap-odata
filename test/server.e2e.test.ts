import { afterEach, describe, expect, it } from "vitest";
import {
  connect,
  fakeFetch,
  json,
  metadataRoute,
  route,
  testConfig,
  type FakeRequest,
} from "./helpers.js";

const READ_TOOLS = [
  "odata_describe_entity",
  "odata_get_entity",
  "odata_list_entity_sets",
  "odata_query",
  "odata_service_info",
];
const WRITE_ENV = { ODATA_ALLOW_WRITE: "true", ODATA_WRITE_ENTITY_SETS: "MaintenanceOrders" };

const v2Equipment = (i: number) => ({
  __metadata: { uri: `Equipments('PUMP-${i}')`, type: "DEMO_MAINT_SRV.Equipment" },
  EquipmentId: `PUMP-${i}`,
  Description: `Feed pump ${i}`,
  InstalledOn: "/Date(1704067200000)/",
  Plant: { __deferred: { uri: "x" } },
});

let close: (() => Promise<void>) | undefined;
afterEach(async () => {
  await close?.();
  close = undefined;
});

async function start(env: Record<string, string>, handlers: Parameters<typeof fakeFetch>[0]) {
  const fake = fakeFetch(handlers);
  const session = await connect(testConfig(env), fake.fetch);
  close = session.close;
  return { ...session, calls: fake.calls };
}

const dataCalls = (calls: FakeRequest[]) =>
  calls.filter((c) => !c.url.pathname.endsWith("$metadata"));

describe("MCP server (end to end, in memory)", () => {
  it("registers only read tools by default", async () => {
    const { toolNames, client } = await start({}, []);
    expect(await toolNames()).toEqual(READ_TOOLS);
    const query = (await client.listTools()).tools.find((t) => t.name === "odata_query")!;
    expect(query.annotations?.readOnlyHint).toBe(true);
    expect(query.description).toContain("at most 50 rows");
  });

  it("registers write tools only with writes enabled", async () => {
    const { toolNames } = await start(WRITE_ENV, []);
    expect(await toolNames()).toEqual(
      [...READ_TOOLS, "odata_create_entity", "odata_delete_entity", "odata_update_entity"].sort(),
    );
  });

  it("reports service info and loads $metadata once", async () => {
    const { call, calls } = await start({}, [metadataRoute("v2")]);
    const info = await call("odata_service_info");
    expect(info.json).toMatchObject({
      odataVersion: "2.0",
      entitySets: 5,
      access: { mode: "read-only" },
    });
    await call("odata_list_entity_sets");
    expect(calls.filter((c) => c.url.pathname.endsWith("$metadata"))).toHaveLength(1);
  });

  it("service info still answers when $metadata is unreachable", async () => {
    const { call } = await start({}, [route("GET", "$metadata", () => json({}, 503))]);
    const info = await call("odata_service_info");
    expect(info.isError).toBe(false);
    expect(info.json.metadata).toMatch(/unavailable: .*HTTP 503/);
  });

  it("lists and searches entity sets, honouring ODATA_ENTITY_SETS", async () => {
    const { call } = await start({ ODATA_ENTITY_SETS: "Equipments,MaintenanceOrders,Plants" }, [
      metadataRoute("v4"),
    ]);
    const all = await call("odata_list_entity_sets");
    expect(all.json.entitySets.map((s: { name: string }) => s.name)).toEqual([
      "Equipments",
      "MaintenanceOrders",
      "Plants",
    ]);
    const search = await call("odata_list_entity_sets", { search: "order" });
    expect(search.json).toMatchObject({
      total: 1,
      entitySets: [{ name: "MaintenanceOrders", keys: ["OrderId"] }],
    });
    const hidden = await call("odata_describe_entity", { entitySet: "Notifications" });
    expect(hidden.isError).toBe(true);
    expect(hidden.text).toMatch(/not exposed/);
  });

  it("describes an entity with fields, navigation targets and access", async () => {
    const { call } = await start({}, [metadataRoute("v2")]);
    const result = await call("odata_describe_entity", { entitySet: "Equipments" });
    expect(result.json).toMatchObject({
      entitySet: "Equipments",
      entityType: "Equipment",
      keys: ["EquipmentId"],
      navigation: [
        { name: "Plant", target: "Plants", many: false },
        { name: "Orders", target: "MaintenanceOrders", many: true },
      ],
      access: { read: true, create: false, update: false, delete: false },
    });
    expect(result.json.properties).toContainEqual({
      name: "EquipmentId",
      type: "String",
      maxLength: 18,
      required: true,
      label: "Equipment",
    });
    expect(result.json.properties).toContainEqual({
      name: "InternalNote",
      type: "String",
      maxLength: 255,
      filterable: false,
      sortable: false,
    });
  });

  it("queries a V2 service: builds the URL, normalizes rows and pages", async () => {
    const { call, calls } = await start({ ODATA_MAX_ROWS: "3" }, [
      metadataRoute("v2"),
      route("GET", "Equipments", () =>
        json({ d: { __count: "10", results: [1, 2, 3, 4].map(v2Equipment) } }),
      ),
    ]);
    const result = await call("odata_query", {
      entitySet: "Equipments",
      filter: "Status eq 'ACTV'",
      select: ["EquipmentId", "Description", "InstalledOn"],
      top: 25,
      skip: 6,
      count: true,
    });
    expect(result.isError).toBe(false);
    expect(result.json).toEqual({
      entitySet: "Equipments",
      returned: 3,
      hasMore: true,
      nextSkip: 9,
      totalCount: 10,
      rows: [1, 2, 3].map((i) => ({
        EquipmentId: `PUMP-${i}`,
        Description: `Feed pump ${i}`,
        InstalledOn: "2024-01-01T00:00:00.000Z",
      })),
      notes: ["top was capped at 3 (ODATA_MAX_ROWS)."],
    });
    const request = dataCalls(calls)[0]!;
    expect(request.headers.accept).toBe("application/json");
    expect(decodeURIComponent(request.url.search)).toBe(
      "?$filter=Status eq 'ACTV'&$top=4&$skip=6&$inlinecount=allpages&$select=EquipmentId,Description,InstalledOn",
    );
  });

  it("queries a V4 service with nested expand and no more pages", async () => {
    const { call, calls } = await start({}, [
      metadataRoute("v4"),
      route("GET", "MaintenanceOrders", () =>
        json({
          "@odata.context": "$metadata#MaintenanceOrders",
          value: [
            { "@odata.etag": "W/1", OrderId: "4711", Equipment: { Description: "Feed pump" } },
          ],
        }),
      ),
    ]);
    const result = await call("odata_query", {
      entitySet: "MaintenanceOrders",
      select: ["OrderId", "Equipment/Description"],
      orderby: "CreatedAt desc",
    });
    expect(result.json).toEqual({
      entitySet: "MaintenanceOrders",
      returned: 1,
      hasMore: false,
      rows: [{ OrderId: "4711", Equipment: { Description: "Feed pump" } }],
    });
    expect(decodeURIComponent(dataCalls(calls)[0]!.url.search)).toBe(
      "?$orderby=CreatedAt desc&$top=51&$select=OrderId&$expand=Equipment($select=Description)",
    );
  });

  it("rejects invented fields before calling the service", async () => {
    const { call, calls } = await start({}, [metadataRoute("v4")]);
    const result = await call("odata_query", { entitySet: "Equipments", select: ["Descr"] });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('Did you mean "Description"');
    expect(dataCalls(calls)).toHaveLength(0);
  });

  it("cuts rows to the byte budget and says so", async () => {
    const big = (i: number) => ({ EquipmentId: `E${i}`, Description: "z".repeat(400) });
    const { call } = await start({ ODATA_MAX_RESPONSE_BYTES: "2000" }, [
      metadataRoute("v4"),
      route("GET", "Equipments", () =>
        json({ value: Array.from({ length: 20 }, (_, i) => big(i)) }),
      ),
    ]);
    const result = await call("odata_query", { entitySet: "Equipments", top: 20 });
    expect(Buffer.byteLength(result.text)).toBeLessThanOrEqual(2000);
    expect(result.json.hasMore).toBe(true);
    expect(result.json.nextSkip).toBe(result.json.returned);
    expect(result.json.notes[0]).toMatch(/Result cut to \d+ rows/);
  });

  it("reads one entity by composite key", async () => {
    const { call, calls } = await start({}, [
      metadataRoute("v2"),
      route("GET", /^OrderOperations\(.*\)$/, () =>
        json({ d: { __metadata: {}, OrderId: "4711", OperationNo: 10, Text: "Inspect" } }),
      ),
    ]);
    const result = await call("odata_get_entity", {
      entitySet: "OrderOperations",
      key: { OrderId: "4711", OperationNo: 10 },
    });
    expect(result.json).toEqual({ OrderId: "4711", OperationNo: 10, Text: "Inspect" });
    expect(decodeURIComponent(dataCalls(calls)[0]!.url.pathname)).toMatch(
      /OrderOperations\(OrderId='4711',OperationNo=10\)$/,
    );
  });

  it("passes SAP errors through as short tool errors", async () => {
    const { call } = await start({}, [
      metadataRoute("v4"),
      route("GET", /^Equipments\(/, () =>
        json({ error: { code: "404", message: "Resource not found" } }, 404),
      ),
    ]);
    const result = await call("odata_get_entity", { entitySet: "Equipments", key: "NOPE" });
    expect(result.isError).toBe(true);
    expect(result.text).toBe("The OData service returned HTTP 404 (404): Resource not found");
  });
});

describe("write tools", () => {
  const csrf = (req: FakeRequest) =>
    req.method === "GET" && req.headers["x-csrf-token"] === "Fetch"
      ? new Response("{}", { headers: { "x-csrf-token": "tok" } })
      : undefined;

  it("creates in an allowed V2 entity set, converting dates and decimals", async () => {
    const { call, calls } = await start(WRITE_ENV, [
      metadataRoute("v2"),
      csrf,
      route("POST", "MaintenanceOrders", () =>
        json({ d: { __metadata: {}, OrderId: "4712", Description: "Replace seal" } }, 201),
      ),
    ]);
    const result = await call("odata_create_entity", {
      entitySet: "MaintenanceOrders",
      data: { Description: "Replace seal", PlannedCost: 120.5, CreatedAt: "2024-01-01T00:00:00Z" },
    });
    expect(result.json).toEqual({
      created: { OrderId: "4712", Description: "Replace seal" },
      entitySet: "MaintenanceOrders",
    });
    const post = calls.find((c) => c.method === "POST")!;
    expect(JSON.parse(post.body!)).toEqual({
      Description: "Replace seal",
      PlannedCost: "120.5",
      CreatedAt: "/Date(1704067200000)/",
    });
    expect(post.headers["x-csrf-token"]).toBe("tok");
  });

  it("uses MERGE for V2 and PATCH for V4 updates, and DELETE for deletes", async () => {
    const v2 = await start(WRITE_ENV, [
      metadataRoute("v2"),
      csrf,
      route("MERGE", /^MaintenanceOrders\('4711'\)$/, () => new Response(null, { status: 204 })),
    ]);
    const updated = await v2.call("odata_update_entity", {
      entitySet: "MaintenanceOrders",
      key: "4711",
      data: { Priority: 1 },
    });
    expect(updated.json).toEqual({ updated: true, entitySet: "MaintenanceOrders", key: "4711" });
    await v2.close();

    const v4 = await start(WRITE_ENV, [
      metadataRoute("v4"),
      csrf,
      route("PATCH", /^MaintenanceOrders\('4711'\)$/, () => new Response(null, { status: 204 })),
      route("DELETE", /^MaintenanceOrders\('4711'\)$/, () => new Response(null, { status: 204 })),
    ]);
    expect(
      (
        await v4.call("odata_update_entity", {
          entitySet: "MaintenanceOrders",
          key: "4711",
          data: { Priority: 1 },
        })
      ).isError,
    ).toBe(false);
    expect(
      (await v4.call("odata_delete_entity", { entitySet: "MaintenanceOrders", key: "4711" })).json,
    ).toEqual({
      deleted: true,
      entitySet: "MaintenanceOrders",
      key: "4711",
    });
  });

  it("refuses entity sets outside the allowlist without calling the service", async () => {
    const { call, calls } = await start(WRITE_ENV, [metadataRoute("v2")]);
    const result = await call("odata_delete_entity", { entitySet: "Equipments", key: "PUMP-1" });
    expect(result.isError).toBe(true);
    expect(result.text).toMatch(/Writing to "Equipments" is not allowed.*MaintenanceOrders/);
    expect(dataCalls(calls)).toHaveLength(0);
  });

  it("validates the payload against the metadata", async () => {
    const { call } = await start(WRITE_ENV, [metadataRoute("v2")]);
    const result = await call("odata_update_entity", {
      entitySet: "MaintenanceOrders",
      key: "4711",
      data: { OrderId: "1", CreatedAt: "2024-01-01", Equipment: {}, Priorty: 1 },
    });
    expect(result.isError).toBe(true);
    expect(result.text).toContain('"OrderId" is part of the key');
    expect(result.text).toContain('"CreatedAt" is marked as not updatable');
    expect(result.text).toContain("deep inserts/updates are not supported");
    expect(result.text).toContain('Did you mean "Priority"');
  });

  it("honours sap:creatable=false on the entity set", async () => {
    const { call } = await start({ ODATA_ALLOW_WRITE: "true", ODATA_WRITE_ENTITY_SETS: "Plants" }, [
      metadataRoute("v2"),
    ]);
    const result = await call("odata_create_entity", { entitySet: "Plants", data: { Name: "X" } });
    expect(result.text).toMatch(/not creatable/);
  });
});
