import { describe, expect, it } from "vitest";
import { SearchIndex } from "./search-index";

import type { SearchEntry } from "../common/search";

const entry = (name: string, hostId: string): SearchEntry => ({
  hostId,
  id: `vm-${name}`,
  name,
  kind: "vm",
  node: "esx1",
  status: "poweredOn",
});

describe("SearchIndex", () => {
  it("filtre sur les hotes passes et marque down et auth comme perimes", () => {
    const ix = new SearchIndex();
    ix.set("h1", [entry("web-1", "h1")], 1000);
    ix.set("h2", [entry("web-2", "h2")], 2000);
    ix.set("h4", [entry("web-4", "h4")], 4000);
    const r = ix.query("web", 50, [
      { hostId: "h1", status: "down" },
      { hostId: "h3", status: "up" },
      { hostId: "h4", status: "auth" },
    ]);
    expect(r.hits.map((h) => h.name)).toEqual(["web-1", "web-4"]);
    expect(r.hosts).toEqual([
      { hostId: "h1", indexedAt: 1000, stale: true },
      { hostId: "h3", indexedAt: null, stale: false },
      { hostId: "h4", indexedAt: 4000, stale: true },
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
