import { describe, expect, it } from "vitest";
import { checkConfigChange } from "../common/config-keys";
import {
  cpuChange,
  cpuModelList,
  displayRow,
  isStaleDigest,
  memoryChange,
  netChange,
  nextFreeKey,
  pendingLabel,
  runningConfig,
} from "./config-edit";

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

describe("displayRow", () => {
  it("shows the running value and the pending one", () => {
    expect(displayRow({ key: "cores", value: "2", pending: "4", delete: false })).toEqual({
      current: "2",
      next: "4",
      label: "redémarrage requis",
    });
  });
  it("shows a pending deletion", () => {
    expect(displayRow({ key: "balloon", value: "1024", delete: true })).toEqual({
      current: "1024",
      next: "supprimé",
      label: "redémarrage requis",
    });
  });
  it("shows a new key without running value", () => {
    expect(displayRow({ key: "net1", pending: "virtio", delete: false })).toEqual({
      next: "virtio",
      label: "redémarrage requis",
    });
  });
  it("shows nothing pending otherwise", () => {
    expect(displayRow({ key: "cores", value: "2", delete: false })).toEqual({ current: "2", label: null });
  });
});

describe("runningConfig", () => {
  it("drops pending values and new keys", () => {
    const c: GuestConfig = {
      digest: "d",
      entries: [
        { key: "cores", value: "2", pending: "4", delete: false },
        { key: "net1", pending: "virtio", delete: false },
        { key: "balloon", value: "512", delete: true },
      ],
    };
    expect(runningConfig(c).entries).toEqual([
      { key: "cores", value: "2", delete: false },
      { key: "balloon", value: "512", delete: false },
    ]);
  });
});

describe("cpuModelList", () => {
  it("sorts and keeps the current value", () => {
    expect(cpuModelList(["host", "x86-64-v2"], "custom-x")).toEqual(["custom-x", "host", "x86-64-v2"]);
    expect(cpuModelList(["host", "kvm64"], "host")).toEqual(["host", "kvm64"]);
  });
  it("is empty when the node lists nothing", () => {
    expect(cpuModelList([], "host")).toEqual([]);
  });
});

describe("changes sent by the dialogs pass checkConfigChange", () => {
  const vm = cfg({
    cores: "2",
    sockets: "1",
    memory: "2048",
    balloon: "1024",
    cpu: "host",
    scsi0: "local-lvm:vm-101-disk-0,discard=on,size=20G",
    ide2: "none,media=cdrom",
    net0: "virtio=BC:24:11:90:52:1C,bridge=vmbr0",
  });
  const ok = (type: "qemu" | "lxc", d: { set: Record<string, string>; del: string[] }) =>
    expect(checkConfigChange(type, d.set, d.del)).toBeNull();
  it("covers cpu, memory, disks, net and cd", () => {
    ok("qemu", cpuChange(vm, { sockets: 2, cores: 4, cpu: "x86-64-v2-AES" }));
    ok("qemu", cpuChange(vm, { sockets: 1, cores: 2, cpu: "" }));
    ok("qemu", memoryChange(vm, { memory: 4096, balloon: "0" }));
    ok("qemu", memoryChange(vm, { memory: 2048, balloon: "" }));
    ok("lxc", memoryChange(cfg({ memory: "512", swap: "512" }), { memory: 1024, swap: 0 }));
    ok("qemu", { set: { scsi1: "local-lvm:8" }, del: [] });
    ok("qemu", { set: { virtio0: "local-lvm:8" }, del: [] });
    ok("qemu", { set: { sata0: "local-lvm:8" }, del: [] });
    ok("lxc", { set: { mp0: "local-lvm:8,mp=/mnt/data" }, del: [] });
    ok("qemu", { set: {}, del: ["scsi0"] });
    ok("qemu", { set: {}, del: ["unused0"] });
    ok("qemu", { set: { ide2: "none,media=cdrom" }, del: [] });
    ok("qemu", { set: { sata0: "local:iso/debian.iso,media=cdrom" }, del: [] });
    ok("qemu", {
      set: { net1: netChange("qemu", undefined, { model: "virtio", bridge: "vmbr0", tag: 20, firewall: true }) },
      del: [],
    });
    ok("qemu", {
      set: {
        net0: netChange(
          "qemu",
          { key: "net0", model: "virtio", mac: "BC:24:11:90:52:1C", bridge: "vmbr0", firewall: false, options: {} },
          { model: "e1000", bridge: "vmbr1", firewall: false },
        ),
      },
      del: [],
    });
    ok("lxc", {
      set: { net0: netChange("lxc", undefined, { name: "eth0", bridge: "vmbr0", ip: "dhcp", firewall: false }) },
      del: [],
    });
  });
  it("covers the single-key fields", () => {
    const f: Record<string, string> = {
      name: "web",
      description: "texte",
      tags: "a;b",
      onboot: "1",
      boot: "order=scsi0;ide2",
      agent: "1",
      protection: "1",
      ostype: "l26",
      startup: "order=1,up=30,down=60",
      machine: "q35",
      scsihw: "virtio-scsi-single",
      bios: "ovmf",
    };
    for (const [k, v] of Object.entries(f)) ok("qemu", { set: { [k]: v }, del: [] });
    for (const k of [
      "description",
      "tags",
      "boot",
      "startup",
      "machine",
      "scsihw",
      "bios",
      "ostype",
      "cpu",
      "balloon",
      "agent",
      "onboot",
      "protection",
    ])
      ok("qemu", { set: {}, del: [k] });
    ok("lxc", { set: { hostname: "ct1" }, del: [] });
  });
});
