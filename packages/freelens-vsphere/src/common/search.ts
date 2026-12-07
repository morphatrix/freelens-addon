import type { VsObject } from "./types";

export interface SearchEntry {
  hostId: string;
  id: string;
  name: string;
  kind: "vm" | "template";
  node?: string;
  status?: "poweredOn" | "poweredOff" | "suspended";
  ip?: string;
}

export interface SearchHostInfo {
  hostId: string;
  indexedAt: number | null;
  stale: boolean;
}

export interface SearchResult {
  hits: SearchEntry[];
  total: number;
  hosts: SearchHostInfo[];
}

export const MIN_QUERY = 2;
export const DEFAULT_LIMIT = 50;

export function normalize(s: string): string {
  return s.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();
}

export function searchEntries(
  entries: SearchEntry[],
  query: string,
  limit: number,
): { hits: SearchEntry[]; total: number } {
  const rawQuery = query.trim();
  const q = normalize(rawQuery);
  if (q.length < MIN_QUERY) return { hits: [], total: 0 };
  const found: { entry: SearchEntry; norm: string; start: boolean }[] = [];
  for (const entry of entries) {
    const norm = normalize(entry.name);
    if (norm.includes(q)) found.push({ entry, norm, start: norm.startsWith(q) });
    else if (entry.ip?.startsWith(rawQuery)) found.push({ entry, norm, start: false });
  }
  found.sort((a, b) => {
    if (a.start !== b.start) return a.start ? -1 : 1;
    const byName = a.entry.name.localeCompare(b.entry.name);
    if (byName !== 0) return byName;
    return a.entry.hostId < b.entry.hostId ? -1 : a.entry.hostId > b.entry.hostId ? 1 : 0;
  });
  return { hits: found.slice(0, Math.max(0, limit)).map((f) => f.entry), total: found.length };
}

export function matchRange(name: string, query: string): [number, number] | null {
  const q = normalize(query.trim());
  if (q.length === 0) return null;
  let norm = "";
  const origin: number[] = [];
  let i = 0;
  for (const ch of name) {
    const n = normalize(ch);
    for (let k = 0; k < n.length; k++) origin.push(i);
    norm += n;
    i += ch.length;
  }
  const at = norm.indexOf(q);
  if (at < 0) return null;
  const last = at + q.length - 1;
  const lastStart = origin[last];
  const lastChar = String.fromCodePoint(name.codePointAt(lastStart) as number);
  return [origin[at], lastStart + lastChar.length];
}

export function entriesFromInventory(hostId: string, objs: VsObject[]): SearchEntry[] {
  const hostNames = new Map<string, string>();
  for (const o of objs) if (o.kind === "host") hostNames.set(o.id, o.name);
  const out: SearchEntry[] = [];
  for (const o of objs) {
    if (o.kind !== "vm") continue;
    const entry: SearchEntry = { hostId, id: o.id, name: o.name, kind: o.template ? "template" : "vm" };
    const node = o.host !== undefined ? hostNames.get(o.host) : undefined;
    if (node !== undefined) entry.node = node;
    if (o.powerState !== undefined) entry.status = o.powerState;
    if (o.ip !== undefined) entry.ip = o.ip;
    out.push(entry);
  }
  return out;
}
