import { searchEntries } from "../common/search";

import type { SearchEntry, SearchResult } from "../common/search";
import type { HostState } from "../common/types";

/** VM and template inventory of every vCenter, kept in memory by the watcher. */
export class SearchIndex {
  private readonly entries = new Map<string, SearchEntry[]>();
  private readonly dates = new Map<string, number>();

  set(hostId: string, entries: SearchEntry[], at: number): void {
    this.entries.set(hostId, entries);
    this.dates.set(hostId, at);
  }

  drop(hostId: string): void {
    this.entries.delete(hostId);
    this.dates.delete(hostId);
  }

  indexedAt(hostId: string): number | undefined {
    return this.dates.get(hostId);
  }

  query(query: string, limit: number, hosts: HostState[]): SearchResult {
    const all: SearchEntry[] = [];
    for (const h of hosts) all.push(...(this.entries.get(h.hostId) ?? []));
    const { hits, total } = searchEntries(all, query, limit);
    return {
      hits,
      total,
      hosts: hosts.map((h) => ({
        hostId: h.hostId,
        indexedAt: this.dates.get(h.hostId) ?? null,
        stale: h.status === "down" || h.status === "auth",
      })),
    };
  }
}
