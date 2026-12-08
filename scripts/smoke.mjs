// Manual smoke test against a real OData service (uses the network; not part of `npm test`).
// Usage: npm run build && npm run smoke
//        ODATA_SERVICE_URL=https://services.odata.org/V4/Northwind/Northwind.svc/ npm run smoke
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, loadConfig } from "../dist/server.js";

const env = {
  ODATA_SERVICE_URL: "https://services.odata.org/V2/Northwind/Northwind.svc/",
  ODATA_LOG_LEVEL: "warn",
  ...process.env,
};
const { server } = createServer(loadConfig(env));
const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
await server.connect(serverTransport);
const client = new Client({ name: "smoke", version: "0.0.0" });
await client.connect(clientTransport);

const steps = [
  ["odata_service_info", {}],
  ["odata_list_entity_sets", { search: "order" }],
  ["odata_describe_entity", { entitySet: "Orders" }],
  [
    "odata_query",
    {
      entitySet: "Orders",
      filter: "ShipCountry eq 'Germany'",
      select: ["OrderID", "OrderDate", "Freight", "Customer/CompanyName"],
      orderby: "OrderDate desc",
      top: 3,
      count: true,
    },
  ],
  ["odata_get_entity", { entitySet: "Orders", key: 10248, select: ["OrderID", "ShipCity"] }],
  ["odata_query", { entitySet: "Orders", select: ["ShipCountri"] }],
];

let failed = false;
for (const [name, args] of steps) {
  const result = await client.callTool({ name, arguments: args });
  const text = result.content[0]?.text ?? "";
  const expectedError = name === "odata_query" && args.select?.includes("ShipCountri");
  if (Boolean(result.isError) !== expectedError) failed = true;
  console.log(`\n### ${name} ${JSON.stringify(args)}${result.isError ? " → error" : ""}`);
  console.log(text.length > 1500 ? `${text.slice(0, 1500)}…` : text);
}
await client.close();
process.exit(failed ? 1 : 0);
