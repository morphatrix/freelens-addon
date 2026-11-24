import { describe, expect, it } from "vitest";
import { parseSnapshots } from "./snapshots";

describe("parseSnapshots", () => {
  it("retourne une liste vide quand seul current existe", () => {
    expect(parseSnapshots([{ name: "current", running: 1, description: "You are here!", digest: "abc" }])).toEqual([]);
  });

  it("trie par snaptime, marque current et vmstate", () => {
    const r = parseSnapshots([
      { name: "a", snaptime: 2, description: "x" },
      { name: "b", snaptime: 1, parent: undefined, vmstate: 1 },
      { name: "current", parent: "a" },
    ]);
    expect(r.map((s) => s.name)).toEqual(["b", "a"]);
    expect(r.find((s) => s.name === "a")?.current).toBe(true);
    expect(r.find((s) => s.name === "b")?.current).toBe(false);
    expect(r.find((s) => s.name === "b")?.vmstate).toBe(true);
    expect(r.find((s) => s.name === "a")?.vmstate).toBe(false);
    expect(r.find((s) => s.name === "a")?.description).toBe("x");
  });

  it("ignore les entrees sans nom ou non objet", () => {
    expect(parseSnapshots([null, 3, "x", {}, { name: "" }, { name: "ok" }]).map((s) => s.name)).toEqual(["ok"]);
  });

  it("retourne une liste vide si raw n est pas un tableau", () => {
    expect(parseSnapshots(null)).toEqual([]);
    expect(parseSnapshots({})).toEqual([]);
  });
});
