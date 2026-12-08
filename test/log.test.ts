import { describe, expect, it } from "vitest";
import { createLogger, redact } from "../src/log.js";

describe("logger", () => {
  it("redacts known secrets and credential-like patterns", () => {
    expect(redact("password=hunter22 ok", [])).toBe("password=*** ok");
    expect(redact('{"authorization":"Bearer abc.def"}', [])).toBe('{"authorization":"***"}');
    expect(redact("token my-token-value here", ["my-token-value"])).toBe("token *** here");
  });

  it("writes JSON lines, honours the level and redacts runtime secrets", () => {
    const lines: string[] = [];
    const logger = createLogger("info", ["initial-secret"], (l) => lines.push(l));
    logger.debug("hidden");
    logger.addSecret("runtime-token");
    logger.info("hello", { a: "initial-secret", b: "runtime-token" });
    expect(lines).toHaveLength(1);
    const entry = JSON.parse(lines[0]!);
    expect(entry).toMatchObject({ level: "info", msg: "hello", a: "***", b: "***" });
  });
});
