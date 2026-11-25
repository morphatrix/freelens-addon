import { describe, expect, it } from "vitest";
import { cpuChange, isStaleDigest, memoryChange, netChange, nextFreeKey, pendingLabel } from "./config-edit";

import type { GuestConfig, NetInfo } from "../common/types";

const cfg = (o: Record<string, string>): GuestConfig => ({
  digest: "a".repeat(40),
  entries: Object.entries(o).map(([key, value]) => ({ key, value, delete: false })),
});

describe("cpuChange", () => {
  const c = cfg({ cores: "2", sockets: "1", cpu: "host" });
  it("sends nothing without change", () => {
    expect(cpuChange(c, { sockets: 1, cores: 2, cpu: "host" })).toEqual({ set: {}, del: [] });
  });
  it("sends only the changed key", () => {
    expect(cpuChange(c, { sockets: 1, cores: 4, cpu: "host" })).toEqual({ set: { cores: "4" }, del: [] });
  });
  it("deletes the cpu key when emptied", () => {
    expect(cpuChange(c, { sockets: 1, cores: 2, cpu: "" })).toEqual({ set: {}, del: ["cpu"] });
  });
  it("ignores sockets when absent from the form", () => {
    expect(cpuChange(cfg({ cores: "1" }), { cores: 2, cpu: "" })).toEqual({ set: { cores: "2" }, del: [] });
  });
});

describe("memoryChange", () => {
  const c = cfg({ memory: "2048", balloon: "1024" });
  it("sends nothing without change", () => {
    expect(memoryChange(c, { memory: 2048, balloon: "1024" })).toEqual({ set: {}, del: [] });
  });
  it("keeps balloon 0 as a value (disabled)", () => {
    expect(memoryChange(c, { memory: 2048, balloon: "0" })).toEqual({ set: { balloon: "0" }, del: [] });
  });
  it("deletes balloon when empty", () => {
    expect(memoryChange(c, { memory: 4096, balloon: "" })).toEqual({ set: { memory: "4096" }, del: ["balloon"] });
  });
  it("handles lxc swap", () => {
    expect(memoryChange(cfg({ memory: "512", swap: "512" }), { memory: 512, swap: 0 })).toEqual({
      set: { swap: "0" },
      del: [],
    });
  });
});

describe("netChange", () => {
  const existing: NetInfo = {
    key: "net0",
    model: "virtio",
    mac: "BC:24:11:90:52:1C",
    bridge: "vmbr0",
    firewall: false,
    options: {},
  };
  it("keeps the MAC and adds the tag", () => {
    expect(netChange("qemu", existing, { model: "virtio", bridge: "vmbr0", tag: 20, firewall: false })).toBe(
      "virtio=BC:24:11:90:52:1C,bridge=vmbr0,tag=20",
    );
  });
  it("creates without MAC", () => {
    expect(netChange("qemu", undefined, { model: "virtio", bridge: "vmbr1", firewall: true })).toBe(
      "virtio,bridge=vmbr1,firewall=1",
    );
  });
  it("keeps other options", () => {
    expect(
      netChange("qemu", { ...existing, options: { rate: "5" } }, { model: "e1000", bridge: "vmbr0", firewall: false }),
    ).toBe("e1000=BC:24:11:90:52:1C,bridge=vmbr0,rate=5");
  });
  it("builds an lxc line", () => {
    const e: NetInfo = {
      key: "net0",
      mac: "BC:24:11:00:00:01",
      bridge: "vmbr0",
      firewall: false,
      options: { name: "eth0", ip: "dhcp" },
    };
    expect(netChange("lxc", e, { bridge: "vmbr0", tag: 5, firewall: true, ip: "10.0.0.5/24" })).toBe(
      "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:00:00:01,ip=10.0.0.5/24,tag=5,firewall=1",
    );
  });
});

describe("nextFreeKey", () => {
  it("returns the lowest free index", () => {
    expect(nextFreeKey(cfg({ scsi0: "x" }), "scsi")).toBe("scsi1");
    expect(nextFreeKey(cfg({ scsi0: "x", scsi2: "y" }), "scsi")).toBe("scsi1");
    expect(nextFreeKey(cfg({}), "net")).toBe("net0");
  });
  it("counts keys pending deletion as taken", () => {
    const c: GuestConfig = { digest: "", entries: [{ key: "net0", value: "x", delete: true }] };
    expect(nextFreeKey(c, "net")).toBe("net1");
  });
  it("returns null when full", () => {
    const o: Record<string, string> = {};
    for (let i = 0; i < 6; i++) o[`sata${i}`] = "x";
    expect(nextFreeKey(cfg(o), "sata")).toBeNull();
  });
});

describe("pendingLabel", () => {
  it("flags a pending value or deletion", () => {
    expect(pendingLabel({ key: "cores", value: "2", pending: "4", delete: false })).toBe("redémarrage requis");
    expect(pendingLabel({ key: "cores", value: "2", delete: true })).toBe("redémarrage requis");
    expect(pendingLabel({ key: "cores", value: "2", delete: false })).toBeNull();
  });
});

describe("isStaleDigest", () => {
  it("recognises PVE digest errors", () => {
    expect(isStaleDigest(new Error("detected modified configuration - file changed by other user!"))).toBe(true);
    expect(isStaleDigest(new Error("digest mismatch"))).toBe(true);
    expect(isStaleDigest(new Error("timeout"))).toBe(false);
  });
});
