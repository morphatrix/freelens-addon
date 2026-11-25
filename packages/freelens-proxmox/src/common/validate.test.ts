import { describe, expect, it } from "vitest";
import {
  actionsFor,
  availableActions,
  isBackupCompress,
  isBackupMode,
  isBackupVolid,
  isCtPassword,
  isGuestAction,
  isIpCidr,
  isIpv4,
  isIsoVolid,
  isJobComment,
  isJobId,
  isNewVmid,
  isNodeName,
  isNoteText,
  isPort,
  isSchedule,
  isSnapshotName,
  isSshPublicKeys,
  isStorageName,
  isTemplateVolid,
  isTokenId,
  isUpid,
  isVmid,
  notesTemplate,
  parseResources,
  parseRetention,
} from "./validate";

describe("isTokenId", () => {
  it.each(["freelens@pve!app", "root@pam!x-1"])("accepte %s", (s) => expect(isTokenId(s)).toBe(true));
  it.each(["freelens@pve", "a@b!1x", "a b@pve!x", ""])("refuse %s", (s) => expect(isTokenId(s)).toBe(false));
});

describe("isNodeName", () => {
  it("valide", () => {
    expect(isNodeName("jarvis")).toBe(true);
    expect(isNodeName("pve-1.lan")).toBe(true);
  });
  it("invalide", () => {
    expect(isNodeName("-a")).toBe(false);
    expect(isNodeName("a b")).toBe(false);
    expect(isNodeName("a".repeat(64))).toBe(false);
    expect(isNodeName("")).toBe(false);
  });
});

describe("isVmid / isPort", () => {
  it("vmid", () => {
    expect(isVmid(100)).toBe(true);
    expect(isVmid(99)).toBe(false);
    expect(isVmid(1e9)).toBe(false);
    expect(isVmid(100.5)).toBe(false);
  });
  it("port", () => {
    expect(isPort(8006)).toBe(true);
    expect(isPort(0)).toBe(false);
    expect(isPort(65536)).toBe(false);
    expect(isPort(1.5)).toBe(false);
  });
});

describe("isUpid", () => {
  it("accepte un UPID reel", () => {
    expect(isUpid("UPID:jarvis:00008D7F:42993970:6B02679B:aptupdate::root@pam:")).toBe(true);
  });
  it("refuse", () => {
    expect(isUpid("UPID:jarvis:00008d7f:42993970:6B02679B:aptupdate::root@pam:")).toBe(false);
    expect(isUpid("UPID:jarvis:00008D7F:42993970:6B02679B:aptupdate::root@pam")).toBe(false);
    expect(isUpid("x")).toBe(false);
  });
});

describe("actions", () => {
  it("isGuestAction", () => {
    expect(isGuestAction("start")).toBe(true);
    expect(isGuestAction("destroy")).toBe(false);
  });
  it("actionsFor", () => {
    expect(actionsFor("qemu")).toEqual(["start", "shutdown", "stop", "reboot", "suspend", "resume"]);
    expect(actionsFor("lxc")).toEqual(["start", "shutdown", "stop", "reboot"]);
  });
  it("availableActions by state", () => {
    const g = (type: "qemu" | "lxc", status: string, over = {}) =>
      ({ id: "x", type, node: "n", name: "g", status, vmid: 100, ...over }) as Parameters<typeof availableActions>[0];
    expect(availableActions(g("qemu", "stopped"))).toEqual(["start"]);
    expect(availableActions(g("qemu", "running"))).toEqual(["shutdown", "reboot", "suspend", "stop"]);
    expect(availableActions(g("lxc", "running"))).toEqual(["shutdown", "reboot", "stop"]);
    expect(availableActions(g("qemu", "paused"))).toEqual(["resume", "stop"]);
    for (const s of ["prelaunch", "io-error", "internal-error", "postmigrate"]) {
      expect(availableActions(g("qemu", s))).toEqual(["stop"]);
    }
    expect(availableActions(g("lxc", "unknown"))).toEqual(["stop"]);
    expect(availableActions(g("qemu", "running", { template: true }))).toEqual([]);
    expect(availableActions(g("qemu", "running", { type: "node", vmid: undefined }))).toEqual([]);
  });
});

describe("parseResources", () => {
  const vm = {
    maxdisk: 21474836480,
    maxcpu: 4,
    maxmem: 8489271296,
    name: "truenas",
    type: "qemu",
    template: 0,
    netin: 6201287979810,
    disk: 0,
    uptime: 7519200,
    cpu: 0.0124,
    node: "jarvis",
    vmid: 100,
    netout: 7439009855127,
    id: "qemu/100",
    status: "running",
    mem: 5723631616,
    tags: "a;b",
  };
  const raw = [
    vm,
    { id: "node/jarvis", type: "node", node: "jarvis", status: "online", cpu: 0.1 },
    {
      id: "storage/jarvis/local",
      type: "storage",
      node: "jarvis",
      storage: "local",
      content: "iso",
      disk: 1,
      maxdisk: 2,
      status: "available",
    },
    { id: "sdn/jarvis/localnetwork", type: "sdn", node: "jarvis", status: "ok" },
    { id: "pool/x", type: "pool" },
    { type: "qemu", node: "jarvis", vmid: 101, name: "noid" },
    null,
    "junk",
    { id: "lxc/200", type: "lxc", node: "jarvis", vmid: 200, name: "ct", status: "stopped", template: 1 },
  ];

  it("filtre et normalise", () => {
    const r = parseResources(raw);
    expect(r.map((x) => x.id)).toEqual(["qemu/100", "node/jarvis", "storage/jarvis/local", "lxc/200"]);
  });
  it("champs", () => {
    const [q, n, s, c] = parseResources(raw);
    expect(q.name).toBe("truenas");
    expect(q.template).toBe(false);
    expect(q.tags).toEqual(["a", "b"]);
    expect(q.vmid).toBe(100);
    expect(q.maxmem).toBe(8489271296);
    expect(n.name).toBe("jarvis");
    expect(s.name).toBe("local");
    expect(s.storage).toBe("local");
    expect(s.content).toBe("iso");
    expect(c.template).toBe(true);
  });
  it("non tableau", () => {
    expect(parseResources(null)).toEqual([]);
    expect(parseResources({})).toEqual([]);
  });
});

describe("isSnapshotName", () => {
  it.each(["avant-maj", "s1", "A_b-2"])("accepte %s", (n) => expect(isSnapshotName(n)).toBe(true));
  it.each(["current", "1abc", "a", "a b", "a/b", "a;b", "../x", "a".repeat(41), "a\n", 5, null])("refuse %s", (n) =>
    expect(isSnapshotName(n)).toBe(false),
  );
  it("accepte 40 caracteres", () => expect(isSnapshotName("a".repeat(40))).toBe(true));
});

describe("isNoteText", () => {
  it("accepte vide, retour ligne et 8192 octets", () => {
    expect(isNoteText("")).toBe(true);
    expect(isNoteText("ligne\nligne")).toBe(true);
    expect(isNoteText("a".repeat(8192))).toBe(true);
  });
  it("refuse 8193 octets, controle et non chaine", () => {
    expect(isNoteText("a".repeat(8193))).toBe(false);
    expect(isNoteText("\u00e9".repeat(4097))).toBe(false);
    expect(isNoteText("a\u0000")).toBe(false);
    expect(isNoteText("a\r")).toBe(false);
    expect(isNoteText("a\u0085")).toBe(false);
    expect(isNoteText("a\u007F")).toBe(false);
    expect(isNoteText(5)).toBe(false);
  });
});

describe("isJobComment", () => {
  it("accepte une ligne", () => expect(isJobComment("nuit")).toBe(true));
  it("refuse retour ligne, controle, non chaine", () => {
    expect(isJobComment("a\nb")).toBe(false);
    expect(isJobComment("a\u0000")).toBe(false);
    expect(isJobComment(3)).toBe(false);
  });
});

describe("notesTemplate", () => {
  it("echappe barre oblique inverse et retour ligne", () => {
    expect(notesTemplate("a\\b\nc")).toBe("a\\\\b\\nc");
  });
  it("borne a 1024 caracteres une fois echappe", () => {
    expect(notesTemplate("a".repeat(1024))).toHaveLength(1024);
    expect(notesTemplate("a".repeat(1025))).toBeNull();
    expect(notesTemplate("\n".repeat(513))).toBeNull();
    expect(notesTemplate("\n".repeat(512))).toHaveLength(1024);
  });
  it("refuse controle et non chaine", () => {
    expect(notesTemplate("a\u0000")).toBeNull();
    expect(notesTemplate(1)).toBeNull();
  });
});

describe("isStorageName", () => {
  it.each(["local", "local-lvm", "nas.1_x"])("accepte %s", (n) => expect(isStorageName(n)).toBe(true));
  it.each(["", "1a", "a/b", "a:b", "a b", "a".repeat(101), 5, null])("refuse %s", (n) =>
    expect(isStorageName(n)).toBe(false),
  );
});

describe("isBackupVolid", () => {
  it.each([
    "local:backup/vzdump-qemu-101-2026_11_24-10_00_00.vma.zst",
    "nas:backup/vzdump-lxc-200-2026_11_24-10_00_00.tar.gz",
  ])("accepte %s", (v) => expect(isBackupVolid(v)).toBe(true));
  it.each([
    "local:iso/x.iso",
    "local:backup/../etc",
    "local:backup/vzdump-qemu-101-a;b",
    "x",
    "local:backup/vzdump-qemu-101-a\n",
    `${"a".repeat(101)}:backup/vzdump-qemu-101-x`,
    5,
  ])("refuse %s", (v) => expect(isBackupVolid(v)).toBe(false));
});

describe("mode, compression, job id", () => {
  it("valide les enumerations", () => {
    for (const m of ["snapshot", "suspend", "stop"]) expect(isBackupMode(m)).toBe(true);
    for (const m of ["live", "", 1]) expect(isBackupMode(m)).toBe(false);
    for (const c of ["zstd", "lzo", "gzip", "0"]) expect(isBackupCompress(c)).toBe(true);
    for (const c of ["bz2", 0, ""]) expect(isBackupCompress(c)).toBe(false);
  });
  it("valide les ids de job", () => {
    expect(isJobId("backup-1a2b3c4d-5e6f")).toBe(true);
    expect(isJobId("a".repeat(64))).toBe(true);
    for (const v of ["", "a/b", "a b", "a".repeat(65), "../x", 3]) expect(isJobId(v)).toBe(false);
  });
});

describe("isSchedule", () => {
  it.each(["sun 01:00", "*/2:00", "mon..fri 22:30"])("accepte %s", (v) => expect(isSchedule(v)).toBe(true));
  it.each(["$(x)", "a\nb", "a".repeat(65), "", 5])("refuse %s", (v) => expect(isSchedule(v)).toBe(false));
  it("accepte 64 caracteres", () => expect(isSchedule("a".repeat(64))).toBe(true));
});

describe("parseRetention", () => {
  it("accepte les cles connues dans 0-1000", () => {
    expect(parseRetention({ "keep-last": 3 })).toEqual({ "keep-last": 3 });
    expect(parseRetention({ "keep-daily": 0, "keep-yearly": 1000 })).toEqual({ "keep-daily": 0, "keep-yearly": 1000 });
    expect(parseRetention({})).toEqual({});
  });
  it("refuse cle inconnue, valeur hors plage ou non entiere, non objet", () => {
    expect(parseRetention({ "keep-foo": 1 })).toBeNull();
    expect(parseRetention({ "keep-last": -1 })).toBeNull();
    expect(parseRetention({ "keep-last": 1001 })).toBeNull();
    expect(parseRetention({ "keep-last": 1.5 })).toBeNull();
    expect(parseRetention({ "keep-last": "3" })).toBeNull();
    expect(parseRetention(null)).toBeNull();
    expect(parseRetention([])).toBeNull();
    expect(parseRetention("keep-last=3")).toBeNull();
  });
});

describe("creation validators", () => {
  it("isIsoVolid", () => {
    expect(isIsoVolid("local:iso/debian-12.iso")).toBe(true);
    expect(isIsoVolid("local:iso/x.img")).toBe(true);
    for (const v of [
      "local:iso/../x.iso",
      "local:iso/a/b.iso",
      "local:vztmpl/x.iso",
      "local:iso/x.txt",
      "1a:iso/x.iso",
      3,
    ])
      expect(isIsoVolid(v)).toBe(false);
  });
  it("isTemplateVolid", () => {
    expect(isTemplateVolid("local:vztmpl/debian-12-standard_12.7-1_amd64.tar.zst")).toBe(true);
    for (const v of ["local:vztmpl/../x.tar.gz", "local:vztmpl/x.zip", "local:iso/x.tar.gz", "local:vztmpl/a/b.tar.gz"])
      expect(isTemplateVolid(v)).toBe(false);
  });
  it("isIpv4 and isIpCidr", () => {
    expect(isIpv4("10.0.0.1")).toBe(true);
    expect(isIpv4("256.0.0.1")).toBe(false);
    expect(isIpv4("10.0.0")).toBe(false);
    expect(isIpCidr("10.0.0.5/24")).toBe(true);
    expect(isIpCidr("10.0.0.5/33")).toBe(false);
    expect(isIpCidr("10.0.0.5")).toBe(false);
    expect(isIpCidr("10.0.0.5/24,gw=1.1.1.1")).toBe(false);
    expect(isIpCidr("dhcp")).toBe(false);
  });
  it("isSshPublicKeys", () => {
    const k = "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIabc user@host";
    expect(isSshPublicKeys(k)).toBe(true);
    expect(isSshPublicKeys(`${k}\n${k}\n`)).toBe(true);
    expect(isSshPublicKeys(`${k}\nrm -rf /`)).toBe(false);
    expect(isSshPublicKeys("")).toBe(false);
    expect(isSshPublicKeys(`${k}\n\n${k}`)).toBe(false);
    expect(isSshPublicKeys(`ssh-ed25519 ${"A".repeat(17000)}`)).toBe(false);
  });
  it("isCtPassword", () => {
    expect(isCtPassword("abcde")).toBe(true);
    expect(isCtPassword("abcd")).toBe(false);
    expect(isCtPassword("a".repeat(65))).toBe(false);
    expect(isCtPassword("abc\nde")).toBe(false);
  });
  it("isNewVmid", () => {
    expect(isNewVmid(100)).toBe(true);
    expect(isNewVmid(99)).toBe(false);
    expect(isNewVmid(1000000000)).toBe(false);
    expect(isNewVmid(100.5)).toBe(false);
  });
});
