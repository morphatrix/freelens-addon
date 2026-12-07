import { describe, expect, it } from "vitest";
import { entriesFromResources, matchRange, type SearchEntry, searchEntries } from "./search";

import type { PveResource } from "./types";

describe("searchEntries", () => {
  const e = (name: string, hostId = "h1"): SearchEntry => ({
    hostId,
    id: `qemu/${name}`,
    name,
    kind: "qemu",
    node: "pve1",
    status: "running",
  });
  it("ignore une requete de moins de 2 caracteres apres trim", () => {
    expect(searchEntries([e("web")], " w ", 50)).toEqual({ hits: [], total: 0 });
  });
  it("trouve sans casse ni accents, requete taillee", () => {
    expect(searchEntries([e("elodie-web"), e("db")], "  Élo ", 50).hits.map((h) => h.name)).toEqual(["elodie-web"]);
    expect(searchEntries([e("Élodie-web")], "elo", 50).hits).toHaveLength(1);
  });
  it("classe les debuts de nom d abord puis par ordre alphabetique", () => {
    const r = searchEntries([e("srv-web"), e("web-b"), e("web-a")], "web", 50);
    expect(r.hits.map((h) => h.name)).toEqual(["web-a", "web-b", "srv-web"]);
  });
  it("trie par localeCompare sur le nom puis par hostId", () => {
    expect("web_a".localeCompare("web-a")).toBeLessThan(0);
    expect(searchEntries([e("web-a"), e("web_a")], "web", 50).hits.map((h) => h.name)).toEqual(["web_a", "web-a"]);
    const r = searchEntries([e("web", "h2"), e("web", "h1")], "web", 50);
    expect(r.hits.map((h) => h.hostId)).toEqual(["h1", "h2"]);
  });
  it("tronque a limit et donne le total", () => {
    const r = searchEntries([e("web1"), e("web2"), e("web3")], "web", 2);
    expect(r.hits).toHaveLength(2);
    expect(r.total).toBe(3);
  });
});

describe("matchRange", () => {
  it("donne la plage dans le nom d origine", () => {
    expect(matchRange("Élodie-srv", "elo")).toEqual([0, 3]);
    expect(matchRange("srv-web", "WEB")).toEqual([4, 7]);
    expect(matchRange("db", "web")).toBeNull();
  });
});

describe("entriesFromResources", () => {
  it("garde qemu et lxc avec hostId, node, vmid, template", () => {
    const list = [
      { id: "qemu/100", type: "qemu", node: "pve1", name: "web", status: "running", vmid: 100 },
      { id: "lxc/101", type: "lxc", node: "pve2", name: "ct", status: "stopped", vmid: 101, template: true },
      { id: "node/pve1", type: "node", node: "pve1", name: "pve1", status: "online" },
    ] as PveResource[];
    expect(entriesFromResources("h1", list)).toStrictEqual([
      { hostId: "h1", id: "qemu/100", name: "web", kind: "qemu", node: "pve1", vmid: 100, status: "running" },
      {
        hostId: "h1",
        id: "lxc/101",
        name: "ct",
        kind: "lxc",
        node: "pve2",
        vmid: 101,
        status: "stopped",
        template: true,
      },
    ]);
  });
});
