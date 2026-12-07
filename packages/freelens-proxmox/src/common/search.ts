import type { PveResource } from "./types";

export interface SearchEntry {
  hostId: string;
  id: string;
  name: string;
  kind: "qemu" | "lxc";
  node: string;
  vmid?: number;
  status: string;
  template?: boolean;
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
  const q = normalize(query.trim());
  if (q.length < MIN_QUERY) return { hits: [], total: 0 };
  const found: { entry: SearchEntry; norm: string; start: boolean }[] = [];
  for (const entry of entries) {
    const norm = normalize(entry.name);
    if (norm.includes(q)) found.push({ entry, norm, start: norm.startsWith(q) });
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

export function entriesFromResources(hostId: string, list: PveResource[]): SearchEntry[] {
  const out: SearchEntry[] = [];
  for (const r of list) {
    if (r.type !== "qemu" && r.type !== "lxc") continue;
    const entry: SearchEntry = { hostId, id: r.id, name: r.name, kind: r.type, node: r.node, status: r.status };
    if (r.vmid !== undefined) entry.vmid = r.vmid;
    if (r.template !== undefined) entry.template = r.template;
    out.push(entry);
  }
  return out;
}
