import { describe, expect, it } from "vitest";
import { jobParams, parseBackups, parseJobs } from "./backups";

import type { BackupJobDraft } from "./types";

const VOLID = "local:backup/vzdump-qemu-101-2026_11_24-10_00_00.vma.zst";

describe("parseBackups", () => {
  it("retourne une liste vide pour une reponse vide", () => {
    expect(parseBackups([], "local")).toEqual([]);
    expect(parseBackups(null, "local")).toEqual([]);
  });
  it("lit une entree complete", () => {
    const e = {
      volid: VOLID,
      content: "backup",
      ctime: 5,
      size: 10,
      subtype: "qemu",
      vmid: 101,
      notes: "n",
      protected: 1,
    };
    expect(parseBackups([e], "local")).toEqual([
      { volid: VOLID, storage: "local", vmid: 101, kind: "qemu", ctime: 5, size: 10, notes: "n", protected: true },
    ]);
  });
  it("deduit le type du volid et ignore les autres contenus", () => {
    const r = parseBackups(
      [
        { volid: "local:iso/x.iso", content: "iso" },
        { volid: "s:backup/vzdump-lxc-200-2026_01_01-00_00_00.tar.zst", content: "backup" },
      ],
      "s",
    );
    expect(r).toHaveLength(1);
    expect(r[0]).toMatchObject({ kind: "lxc", protected: false });
  });
  it("trie par ctime decroissant", () => {
    const mk = (n: number) => ({ volid: `local:backup/vzdump-qemu-101-a${n}`, content: "backup", ctime: n });
    expect(parseBackups([mk(1), mk(3), mk(2)], "local").map((b) => b.ctime)).toEqual([3, 2, 1]);
  });
});

describe("parseJobs", () => {
  const base = {
    id: "backup-1a2b3c4d-5e6f",
    schedule: "sun 01:00",
    storage: "local",
    vmid: "100,101",
    mode: "snapshot",
    compress: "zstd",
    "prune-backups": "keep-last=3,keep-daily=7",
    "next-run": 9,
  };
  it("retourne une liste vide pour une reponse vide", () => expect(parseJobs([])).toEqual([]));
  it("convertit les champs texte", () => {
    expect(parseJobs([base])[0]).toEqual({
      id: base.id,
      enabled: true,
      schedule: "sun 01:00",
      storage: "local",
      all: false,
      vmids: [100, 101],
      mode: "snapshot",
      compress: "zstd",
      retention: { "keep-last": 3, "keep-daily": 7 },
      nextRun: 9,
    });
  });
  it("lit all et enabled", () => {
    const j = parseJobs([{ ...base, vmid: undefined, all: 1, enabled: 0 }])[0]!;
    expect(j.all).toBe(true);
    expect(j.enabled).toBe(false);
    expect(j.vmids).toEqual([]);
  });
  it("accepte prune-backups sous forme d objet", () => {
    expect(parseJobs([{ ...base, "prune-backups": { "keep-last": 2, foo: 1 } }])[0]?.retention).toEqual({
      "keep-last": 2,
    });
  });
});

describe("jobParams", () => {
  const d: BackupJobDraft = {
    enabled: false,
    schedule: "mon..fri 22:30",
    storage: "local",
    all: false,
    vmids: [100, 101],
    mode: "stop",
    compress: "gzip",
    comment: "nuit",
    retention: { "keep-last": 3, "keep-yearly": 1 },
  };
  it("fait l aller-retour avec parseJobs", () => {
    expect(parseJobs([{ id: "j1", ...jobParams(d) }])[0]).toEqual({ ...d, id: "j1" });
  });
  it("envoie vmid seulement sans all, et comment seulement non vide", () => {
    const p = jobParams({ ...d, all: true, comment: "" });
    expect(p.all).toBe(1);
    expect(p).not.toHaveProperty("vmid");
    expect(p).not.toHaveProperty("comment");
    const q = jobParams(d);
    expect(q.vmid).toBe("100,101");
    expect(q).not.toHaveProperty("all");
    expect(q.enabled).toBe(0);
    expect(q["prune-backups"]).toBe("keep-last=3,keep-yearly=1");
  });
});
