import { describe, expect, it } from "vitest";
import {
  actionsFor,
  availableActions,
  isGuestAction,
  isNodeName,
  isNoteText,
  isPort,
  isSnapshotName,
  isTokenId,
  isUpid,
  isVmid,
  parseResources,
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
