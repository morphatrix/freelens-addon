import { describe, expect, it } from "vitest";
import { entriesFromInventory, matchRange, type SearchEntry, searchEntries } from "./search";

import type { VsObject } from "./types";

describe("searchEntries", () => {
  const e = (name: string, hostId = "h1"): SearchEntry => ({
    hostId,
    id: `vm/${name}`,
    name,
    kind: "vm",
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

describe("searchEntries ip ranking", () => {
  const ipOnly = (name: string, ip: string): SearchEntry => ({ hostId: "h1", id: `vm/${name}`, name, kind: "vm", ip });
  const n = (name: string): SearchEntry => ({ hostId: "h1", id: `vm/${name}`, name, kind: "vm" });
  it("une requete de nom ne remonte pas une VM sans nom correspondant", () => {
    const r = searchEntries([ipOnly("aaa", "10.0.0.5"), n("zzz-web"), n("web-1")], "web", 50);
    expect(r.hits.map((h) => h.name)).toEqual(["web-1", "zzz-web"]);
  });
  it("les correspondances IP seules viennent apres les noms", () => {
    const r = searchEntries([ipOnly("aaa", "10.0.0.5"), n("10-gw"), n("zz-10")], "10", 50);
    expect(r.hits.map((h) => h.name)).toEqual(["10-gw", "zz-10", "aaa"]);
    expect(r.total).toBe(3);
  });
});

describe("searchEntries ip", () => {
  it("trouve par prefixe d IP", () => {
    const vm = { hostId: "h1", id: "vm-14", name: "test", kind: "vm", ip: "10.0.0.120" } as SearchEntry;
    expect(searchEntries([vm], "10.0.0.12", 50).hits).toHaveLength(1);
    expect(searchEntries([vm], "0.0.12", 50).hits).toHaveLength(0);
  });
});

describe("entriesFromInventory", () => {
  it("resout le nom de l hote et marque les modeles", () => {
    const objs = [
      { id: "host-9", kind: "host", name: "esx1" },
      { id: "vm-14", kind: "vm", name: "test", host: "host-9", powerState: "poweredOn", ip: "10.0.0.120" },
      { id: "vm-20", kind: "vm", name: "tpl", template: true },
      { id: "datastore-13", kind: "datastore", name: "ds" },
    ] as VsObject[];
    expect(entriesFromInventory("h1", objs)).toStrictEqual([
      { hostId: "h1", id: "vm-14", name: "test", kind: "vm", node: "esx1", status: "poweredOn", ip: "10.0.0.120" },
      { hostId: "h1", id: "vm-20", name: "tpl", kind: "template" },
    ]);
  });
  it("n ajoute pas node quand l hote est introuvable", () => {
    const objs = [{ id: "vm-1", kind: "vm", name: "orphan", host: "host-x" }] as VsObject[];
    expect(entriesFromInventory("h1", objs)).toStrictEqual([{ hostId: "h1", id: "vm-1", name: "orphan", kind: "vm" }]);
  });
});
