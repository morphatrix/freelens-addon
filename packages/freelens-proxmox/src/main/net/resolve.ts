import { lookup as dnsLookup } from "node:dns/promises";
import { isIP } from "node:net";

/** Resolves a name to its addresses. */
export type Lookup = (name: string) => Promise<string[]>;

const LOOKUP_TIMEOUT_MS = 3000;

const defaultLookup = async (name: string): Promise<string[]> =>
  (await dnsLookup(name, { all: true })).map((a) => a.address);

/** IPs of a host address: a literal as is (brackets and zone stripped), a name through the resolver. Never throws. */
export async function resolveHostIps(address: string | undefined, lookup: Lookup = defaultLookup): Promise<string[]> {
  if (address === undefined) return [];
  const a = address.trim().replace(/^\[|\]$/g, "");
  if (a === "") return [];
  if (isIP(a) !== 0) return [a];
  const bare = a.split("%")[0] ?? "";
  if (isIP(bare) === 6) return [bare];
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), LOOKUP_TIMEOUT_MS);
    });
    return [...new Set(await Promise.race([lookup(a), timeout]))];
  } catch {
    return [];
  } finally {
    clearTimeout(timer);
  }
}
