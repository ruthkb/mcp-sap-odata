// The test suite must never touch the network: any real fetch fails loudly.
globalThis.fetch = (async (input: unknown) => {
  throw new Error(`Network access is disabled in tests (attempted: ${String(input)})`);
}) as typeof fetch;
