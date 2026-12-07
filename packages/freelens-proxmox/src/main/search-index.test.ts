import { describe, expect, it } from "vitest";
import { SearchIndex } from "./search-index";

import type { SearchEntry } from "../common/search";

const entry = (name: string, hostId: string): SearchEntry => ({
  hostId,
  id: `qemu/${name}`,
  name,
  kind: "qemu",
  node: "pve1",
  status: "running",
});

describe("SearchIndex", () => {
  it("filtre sur les hotes passes et marque down comme perime", () => {
    const ix = new SearchIndex();
    ix.set("h1", [entry("web-1", "h1")], 1000);
    ix.set("h2", [entry("web-2", "h2")], 2000);
    const r = ix.query("web", 50, [
      { hostId: "h1", status: "down" },
      { hostId: "h3", status: "up" },
    ]);
    expect(r.hits.map((h) => h.name)).toEqual(["web-1"]);
    expect(r.hosts).toEqual([
      { hostId: "h1", indexedAt: 1000, stale: true },
      { hostId: "h3", indexedAt: null, stale: false },
    ]);
  });

  it("drop retire les entrees et la date", () => {
    const ix = new SearchIndex();
    ix.set("h1", [entry("web", "h1")], 1000);
    ix.drop("h1");
    expect(ix.indexedAt("h1")).toBeUndefined();
    expect(ix.query("web", 50, [{ hostId: "h1", status: "up" }]).hits).toEqual([]);
  });
});
