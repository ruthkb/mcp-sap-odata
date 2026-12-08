import { describe, expect, it } from "vitest";
import { byteLength, fitToBudget } from "../src/limits.js";
import { normalizeCollection, normalizeEntity } from "../src/normalize.js";

describe("normalize", () => {
  it("unwraps V2 collections and cleans metadata, deferred links and dates", () => {
    const body = {
      d: {
        __count: "2",
        results: [
          {
            __metadata: { uri: "x", type: "T" },
            EquipmentId: "PUMP-01",
            InstalledOn: "/Date(1704067200000)/",
            Plant: { __deferred: { uri: "x" } },
            Orders: { results: [{ __metadata: {}, OrderId: "1" }] },
          },
        ],
        __next: "https://next",
      },
    };
    expect(normalizeCollection(body, "2.0")).toEqual({
      rows: [
        {
          EquipmentId: "PUMP-01",
          InstalledOn: "2024-01-01T00:00:00.000Z",
          Orders: [{ OrderId: "1" }],
        },
      ],
      totalCount: 2,
      serverHasMore: true,
    });
  });

  it("unwraps V4 collections and drops annotations", () => {
    const body = {
      "@odata.context": "$metadata#Equipments",
      "@odata.count": 7,
      value: [{ "@odata.etag": "W/1", EquipmentId: "PUMP-01", "Plant@odata.navigationLink": "x" }],
    };
    expect(normalizeCollection(body, "4.0")).toEqual({
      rows: [{ EquipmentId: "PUMP-01" }],
      totalCount: 7,
      serverHasMore: false,
    });
  });

  it("normalizes single entities and V2 offsets", () => {
    expect(normalizeEntity({ d: { A: "/Date(0+0060)/" } }, "2.0")).toEqual({
      A: "1970-01-01T00:00:00.000Z",
    });
    expect(() => normalizeCollection({ d: {} }, "2.0")).toThrow(/unexpected shape/);
  });
});

describe("fitToBudget", () => {
  const rows = Array.from({ length: 20 }, (_, i) => ({ id: i, text: "x".repeat(100) }));

  it("keeps everything when it fits", () => {
    expect(fitToBudget(rows, 100_000, (r) => r).dropped).toBe(0);
  });

  it("drops rows from the end to respect the byte budget", () => {
    const fit = fitToBudget(rows, 1_000, (r) => ({ rows: r }));
    expect(fit.items.length).toBeGreaterThan(0);
    expect(fit.items.length + fit.dropped).toBe(20);
    expect(byteLength({ rows: fit.items })).toBeLessThanOrEqual(1_000);
    expect(byteLength({ rows: rows.slice(0, fit.items.length + 1) })).toBeGreaterThan(1_000);
  });

  it("shortens long strings when even one row is too large", () => {
    const fit = fitToBudget([{ text: "y".repeat(5_000) }], 1_000, (r) => r);
    expect(fit.squeezed).toBe(true);
    expect((fit.items[0] as { text: string }).text).toMatch(/…\[truncated\]$/);
  });
});
