import { describe, expect, it } from "vitest";
import { ConfigError, loadConfig, secretsOf } from "../src/config.js";

const URL_OK = "https://odata.example.com/sap/opu/odata/sap/DEMO_MAINT_SRV";

describe("loadConfig", () => {
  it("applies safe defaults", () => {
    const config = loadConfig({ ODATA_SERVICE_URL: URL_OK });
    expect(config.serviceUrl).toBe(`${URL_OK}/`);
    expect(config.auth).toEqual({ type: "none" });
    expect(config.allowWrite).toBe(false);
    expect(config.writeEntitySets).toEqual([]);
    expect(config.maxRows).toBe(50);
    expect(config.maxResponseBytes).toBe(40_000);
  });

  it("requires the service URL", () => {
    expect(() => loadConfig({})).toThrow(ConfigError);
  });

  it("accepts a pasted $metadata URL", () => {
    const config = loadConfig({ ODATA_SERVICE_URL: `${URL_OK}/$metadata` });
    expect(config.serviceUrl).toBe(`${URL_OK}/`);
  });

  it("rejects plain http except for localhost", () => {
    expect(() => loadConfig({ ODATA_SERVICE_URL: "http://odata.example.com/svc/" })).toThrow(
      /https/,
    );
    expect(
      loadConfig({ ODATA_SERVICE_URL: "http://localhost:4004/odata/v4/demo/" }).serviceUrl,
    ).toBe("http://localhost:4004/odata/v4/demo/");
  });

  it("rejects credentials and query strings in the URL", () => {
    expect(() =>
      loadConfig({ ODATA_SERVICE_URL: "https://user:pw@odata.example.com/svc/" }),
    ).toThrow(/credentials/);
    expect(() => loadConfig({ ODATA_SERVICE_URL: `${URL_OK}?sap-client=100` })).toThrow(
      /ODATA_SAP_CLIENT/,
    );
  });

  it("refuses to enable writes without an allowlist", () => {
    expect(() => loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_ALLOW_WRITE: "true" })).toThrow(
      /ODATA_WRITE_ENTITY_SETS/,
    );
  });

  it("ignores the write allowlist while writes are disabled", () => {
    const config = loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_WRITE_ENTITY_SETS: "Orders" });
    expect(config.writeEntitySets).toEqual([]);
  });

  it("requires writable sets to be exposed when an exposure list is set", () => {
    expect(() =>
      loadConfig({
        ODATA_SERVICE_URL: URL_OK,
        ODATA_ALLOW_WRITE: "true",
        ODATA_WRITE_ENTITY_SETS: "Orders",
        ODATA_ENTITY_SETS: "Plants",
      }),
    ).toThrow(/not listed/);
  });

  it("validates auth variables", () => {
    expect(() => loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_AUTH: "basic" })).toThrow(
      /ODATA_USERNAME, ODATA_PASSWORD/,
    );
    expect(() =>
      loadConfig({
        ODATA_SERVICE_URL: URL_OK,
        ODATA_AUTH: "oauth2",
        ODATA_OAUTH_TOKEN_URL: "http://auth.example.com/oauth/token",
        ODATA_OAUTH_CLIENT_ID: "id",
        ODATA_OAUTH_CLIENT_SECRET: "secret",
      }),
    ).toThrow(/ODATA_OAUTH_TOKEN_URL must use https/);
    expect(() => loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_AUTH: "kerberos" })).toThrow(
      ConfigError,
    );
  });

  it("validates numeric limits and sap-client", () => {
    expect(() => loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_MAX_ROWS: "100000" })).toThrow(
      /between 1 and 500/,
    );
    expect(() => loadConfig({ ODATA_SERVICE_URL: URL_OK, ODATA_SAP_CLIENT: "1" })).toThrow(
      /three-digit/,
    );
  });

  it("lists secrets for log redaction", () => {
    const config = loadConfig({
      ODATA_SERVICE_URL: URL_OK,
      ODATA_AUTH: "basic",
      ODATA_USERNAME: "TECH_USER",
      ODATA_PASSWORD: "s3cret-pass",
    });
    expect(secretsOf(config)).toContain("s3cret-pass");
    expect(secretsOf(config)).toContain(Buffer.from("TECH_USER:s3cret-pass").toString("base64"));
  });
});
