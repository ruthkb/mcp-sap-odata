import { createAuthProvider, type FetchLike } from "./auth.js";
import { type Config, secretsOf } from "./config.js";
import { ODataHttpClient } from "./http.js";
import { createLogger, type Logger } from "./log.js";
import type { ServiceModel } from "./metadata/model.js";
import { parseMetadata } from "./metadata/parse.js";

/** Everything a tool needs: configuration, HTTP access and the (lazily loaded) service model. */
export interface ServiceContext {
  config: Config;
  http: ODataHttpClient;
  logger: Logger;
  /** Loads $metadata on first use and caches it. A failed load is retried on the next call. */
  model(): Promise<ServiceModel>;
}

export interface ContextDeps {
  /** Injected in tests; defaults to the global fetch. */
  fetch?: FetchLike;
  logger?: Logger;
}

export function createContext(config: Config, deps: ContextDeps = {}): ServiceContext {
  const logger = deps.logger ?? createLogger(config.logLevel, secretsOf(config));
  const fetchImpl: FetchLike = deps.fetch ?? ((input, init) => fetch(input, init));
  const auth = createAuthProvider(config.auth, fetchImpl, logger, config.timeoutMs);
  const http = new ODataHttpClient(config, auth, fetchImpl, logger);

  let cached: Promise<ServiceModel> | undefined;
  const model = (): Promise<ServiceModel> => {
    cached ??= http
      .request("$metadata", { accept: "application/xml" })
      .then((response) => {
        const parsed = parseMetadata(response.text);
        logger.info("Loaded $metadata", {
          odataVersion: parsed.version,
          entitySets: parsed.entitySets.size,
        });
        return parsed;
      })
      .catch((error: unknown) => {
        cached = undefined;
        throw error;
      });
    return cached;
  };

  return { config, http, logger, model };
}
