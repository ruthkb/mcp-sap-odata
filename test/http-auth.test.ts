import { describe, expect, it } from "vitest";
import { createAuthProvider } from "../src/auth.js";
import { ODataServiceError } from "../src/errors.js";
import { ODataHttpClient } from "../src/http.js";
import { silentLogger } from "../src/log.js";
import { fakeFetch, json, route, SERVICE_URL, testConfig } from "./helpers.js";

const TOKEN_URL = "https://auth.example.com/oauth/token";
const oauthEnv = {
  ODATA_AUTH: "oauth2",
  ODATA_OAUTH_TOKEN_URL: TOKEN_URL,
  ODATA_OAUTH_CLIENT_ID: "my-client",
  ODATA_OAUTH_CLIENT_SECRET: "my-secret",
};
const tokenRoute =
  (tokens: string[]) =>
  (req: { url: URL; method: string }): Response | undefined =>
    req.url.toString() === TOKEN_URL && req.method === "POST"
      ? json({ access_token: tokens.shift(), expires_in: 3600 })
      : undefined;

function client(env: Record<string, string>, handlers: Parameters<typeof fakeFetch>[0]) {
  const config = testConfig(env);
  const fake = fakeFetch(handlers);
  const auth = createAuthProvider(config.auth, fake.fetch, silentLogger, config.timeoutMs);
  return { http: new ODataHttpClient(config, auth, fake.fetch, silentLogger), calls: fake.calls };
}

describe("authentication", () => {
  it("sends basic credentials, sap-client and sap-language", async () => {
    const { http, calls } = client(
      {
        ODATA_AUTH: "basic",
        ODATA_USERNAME: "TECH_USER",
        ODATA_PASSWORD: "pw-1234",
        ODATA_SAP_CLIENT: "100",
        ODATA_SAP_LANGUAGE: "EN",
      },
      [route("GET", "Plants", () => json({ d: { results: [] } }))],
    );
    await http.getJson("Plants", { $filter: "Name eq 'A B'" });
    expect(calls[0]!.headers.authorization).toBe(
      `Basic ${Buffer.from("TECH_USER:pw-1234").toString("base64")}`,
    );
    // Spaces must be %20 (not "+"); the URL class itself escapes the quotes as %27.
    expect(calls[0]!.url.search).toBe(
      "?$filter=Name%20eq%20%27A%20B%27&sap-client=100&sap-language=EN",
    );
  });

  it("sends the API key header", async () => {
    const { http, calls } = client({ ODATA_AUTH: "apikey", ODATA_API_KEY: "key-1234" }, [
      route("GET", "Plants", () => json({ value: [] })),
    ]);
    await http.getJson("Plants");
    expect(calls[0]!.headers.apikey).toBe("key-1234");
  });

  it("gets an OAuth token once, caches it and renews it after a 401", async () => {
    let first = true;
    const { http, calls } = client(oauthEnv, [
      tokenRoute(["token-one", "token-two"]),
      route("GET", "Plants", (req) => {
        if (req.headers.authorization === "Bearer token-one" && !first) return json({}, 401);
        first = false;
        return json({ value: [] });
      }),
    ]);
    await http.getJson("Plants");
    await http.getJson("Plants"); // 401 with token-one → renew → retry with token-two
    const tokenCalls = calls.filter((c) => c.url.toString() === TOKEN_URL);
    expect(tokenCalls).toHaveLength(2);
    expect(tokenCalls[0]!.body).toBe("grant_type=client_credentials");
    expect(tokenCalls[0]!.headers.authorization).toBe(
      `Basic ${Buffer.from("my-client:my-secret").toString("base64")}`,
    );
    expect(calls.at(-1)!.headers.authorization).toBe("Bearer token-two");
  });

  it("reports a rejected token request without leaking the secret", async () => {
    const { http } = client(oauthEnv, [
      (req) =>
        req.url.toString() === TOKEN_URL ? json({ error: "invalid_client" }, 401) : undefined,
    ]);
    const error = await http.getJson("Plants").catch((e: Error) => e);
    expect(error).toBeInstanceOf(ODataServiceError);
    expect((error as Error).message).toMatch(/OAuth token request was rejected with HTTP 401/);
    expect((error as Error).message).not.toContain("my-secret");
  });
});

describe("ODataHttpClient", () => {
  it("turns V2 and V4 error payloads into short messages", async () => {
    const { http } = client({}, [
      route("GET", "V2", () =>
        json(
          {
            error: {
              code: "/IWBEP/CM_MGW_RT/020",
              message: { lang: "en", value: "Property 'Foo' not found" },
              innererror: { errordetails: [{ message: "Check the request" }] },
            },
          },
          400,
        ),
      ),
      route("GET", "V4", () => json({ error: { code: "400", message: "Bad filter" } }, 400)),
      route(
        "GET",
        "Xml",
        () =>
          new Response("<error><code>X1</code><message>Broken</message></error>", { status: 500 }),
      ),
    ]);
    await expect(http.getJson("V2")).rejects.toThrow(
      "The OData service returned HTTP 400 (/IWBEP/CM_MGW_RT/020): Property 'Foo' not found Details: Check the request",
    );
    await expect(http.getJson("V4")).rejects.toThrow("HTTP 400 (400): Bad filter");
    await expect(http.getJson("Xml")).rejects.toThrow("HTTP 500 (X1): Broken");
  });

  it("detects HTML login pages", async () => {
    const { http } = client({}, [
      route(
        "GET",
        "Plants",
        () => new Response("<html>login</html>", { headers: { "content-type": "text/html" } }),
      ),
    ]);
    await expect(http.getJson("Plants")).rejects.toThrow(/login page/);
  });

  it("follows same-origin redirects only", async () => {
    const { http } = client({}, [
      route(
        "GET",
        "Old",
        () => new Response(null, { status: 302, headers: { location: `${SERVICE_URL}New` } }),
      ),
      route("GET", "New", () => json({ value: [] })),
      route(
        "GET",
        "Away",
        () =>
          new Response(null, { status: 302, headers: { location: "https://evil.example.net/x" } }),
      ),
    ]);
    await expect(http.getJson("Old")).resolves.toEqual({ value: [] });
    await expect(http.getJson("Away")).rejects.toThrow(/not followed for security reasons/);
  });

  it("fetches a CSRF token and session cookie before writing, and refreshes it when required", async () => {
    let tokenRequests = 0;
    let posts = 0;
    const { http, calls } = client({}, [
      (req) => {
        if (req.method === "GET" && req.headers["x-csrf-token"] === "Fetch") {
          tokenRequests++;
          return new Response("{}", {
            headers: {
              "x-csrf-token": `tok-${tokenRequests}`,
              "set-cookie": `SAP_SESSIONID=abc${tokenRequests}; path=/`,
            },
          });
        }
        return undefined;
      },
      route("POST", "Equipments", (req) => {
        posts++;
        if (req.headers["x-csrf-token"] === "tok-1" && posts === 1) {
          return new Response("", { status: 403, headers: { "x-csrf-token": "Required" } });
        }
        return json({ d: { EquipmentId: "NEW" } }, 201);
      }),
    ]);
    const response = await http.request("Equipments", {
      method: "POST",
      body: { Description: "x" },
    });
    expect(response.status).toBe(201);
    const post = calls.filter((c) => c.method === "POST").at(-1)!;
    expect(post.headers["x-csrf-token"]).toBe("tok-2");
    expect(post.headers.cookie).toBe("SAP_SESSIONID=abc2");
    expect(post.headers["content-type"]).toBe("application/json");
    expect(post.body).toBe('{"Description":"x"}');
  });

  it("discards responses above the hard size limit", async () => {
    const big = new Uint8Array(21 * 1024 * 1024);
    const { http } = client({}, [route("GET", "Big", () => new Response(big))]);
    await expect(http.getJson("Big")).rejects.toThrow(/exceeded 20 MB/);
  });
});
