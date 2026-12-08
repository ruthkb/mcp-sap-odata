/**
 * Keeps tool results inside the agent's context budget. Results are cut by
 * row count first and by serialized size second, and always say so.
 */

export const MAX_STRING_CHARS_WHEN_SQUEEZED = 500;

export function byteLength(value: unknown): number {
  return Buffer.byteLength(JSON.stringify(value), "utf8");
}

export interface FitResult<T> {
  items: T[];
  /** Items removed to stay under the byte budget. */
  dropped: number;
  /** True when long strings had to be shortened to fit even a single item. */
  squeezed: boolean;
}

/**
 * Removes items from the end until `build(items)` serializes within `maxBytes`.
 * If even one item does not fit, long strings inside it are shortened.
 */
export function fitToBudget<T>(
  items: T[],
  maxBytes: number,
  build: (items: T[]) => unknown,
): FitResult<T> {
  if (byteLength(build(items)) <= maxBytes) return { items, dropped: 0, squeezed: false };

  // Binary search for the largest prefix that fits.
  let low = 0;
  let high = items.length;
  while (low < high) {
    const mid = Math.ceil((low + high) / 2);
    if (byteLength(build(items.slice(0, mid))) <= maxBytes) low = mid;
    else high = mid - 1;
  }
  if (low > 0) return { items: items.slice(0, low), dropped: items.length - low, squeezed: false };

  if (items.length > 0) {
    const first = shortenStrings(items[0]) as T;
    if (byteLength(build([first])) <= maxBytes) {
      return { items: [first], dropped: items.length - 1, squeezed: true };
    }
  }
  return { items: [], dropped: items.length, squeezed: false };
}

export function shortenStrings(value: unknown, max = MAX_STRING_CHARS_WHEN_SQUEEZED): unknown {
  if (typeof value === "string") {
    return value.length > max ? `${value.slice(0, max)}…[truncated]` : value;
  }
  if (Array.isArray(value)) return value.map((v) => shortenStrings(v, max));
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([k, v]) => [k, shortenStrings(v, max)]),
    );
  }
  return value;
}
