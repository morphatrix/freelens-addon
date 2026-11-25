import { describe, expect, it } from "vitest";
import { jobParams, modeWarning, parseBackups, parseJobs } from "./backups";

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

describe("parseJobs jobs non modifiables", () => {
  const base = { id: "j1", schedule: "sun 01:00", storage: "local", all: 1, mode: "snapshot", compress: "zstd" };
  it("keep-all sous forme de chaine", () => {
    const j = parseJobs([{ ...base, "prune-backups": "keep-all=1" }])[0]!;
    expect(j.keepAll).toBe(true);
    expect(j.retention).toEqual({});
    expect(j.unsupported).toContain("keep-all");
  });
  it("keep-all sous forme d objet", () => {
    const j = parseJobs([{ ...base, "prune-backups": { "keep-all": 1 } }])[0]!;
    expect(j.keepAll).toBe(true);
    expect(j.unsupported).toContain("keep-all");
  });
  it("keep-all=0 est ignore", () => {
    const j = parseJobs([{ ...base, "prune-backups": "keep-all=0,keep-last=2" }])[0]!;
    expect(j.keepAll).toBeUndefined();
    expect(j.unsupported).toBeUndefined();
    expect(j.retention).toEqual({ "keep-last": 2 });
  });
  it("cle de retention inconnue ou valeur non entiere", () => {
    expect(parseJobs([{ ...base, "prune-backups": { "keep-last": 2, foo: 1 } }])[0]?.unsupported).toContain("foo");
    expect(parseJobs([{ ...base, "prune-backups": "keep-last=x" }])[0]?.unsupported).toContain("keep-last");
  });
  it("job editable sans unsupported", () => {
    expect(parseJobs([{ ...base, "prune-backups": "keep-last=3" }])[0]).not.toHaveProperty("unsupported");
  });
  it("compression absente ou inconnue: non modifiable, valeur non inventee", () => {
    const { compress: _c, ...noCompress } = base;
    const a = parseJobs([noCompress])[0]!;
    expect(a.compress).toBeUndefined();
    expect(a.unsupported).toContain("Compression");
    expect(parseJobs([{ ...base, compress: "bz2" }])[0]?.compress).toBeUndefined();
  });
  it("alias 1 lu comme lzo, modifiable", () => {
    for (const c of ["1", 1]) {
      const j = parseJobs([{ ...base, compress: c }])[0]!;
      expect(j.compress).toBe("lzo");
      expect(j.unsupported).toBeUndefined();
    }
  });
  it("lit exclude", () => {
    expect(parseJobs([{ ...base, exclude: "100, 101" }])[0]?.exclude).toEqual([100, 101]);
    expect(parseJobs([base])[0]).not.toHaveProperty("exclude");
  });
});

describe("parseBackups vmid", () => {
  it("deduit le vmid du volid quand le champ manque", () => {
    const r = parseBackups([{ volid: VOLID, content: "backup" }], "local");
    expect(r[0]?.vmid).toBe(101);
  });
  it("garde le vmid renvoye par PVE", () => {
    expect(parseBackups([{ volid: VOLID, content: "backup", vmid: 7 }], "local")[0]?.vmid).toBe(7);
  });
});

describe("modeWarning", () => {
  it("avertit pour stop et suspend sur un invite en marche", () => {
    expect(modeWarning("stop", "web", true)).toContain("arrêté");
    expect(modeWarning("suspend", "web", true)).toContain("suspendu");
  });
  it("rien en snapshot ou invite arrete", () => {
    expect(modeWarning("snapshot", "web", true)).toBeNull();
    expect(modeWarning("stop", "web", false)).toBeNull();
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
