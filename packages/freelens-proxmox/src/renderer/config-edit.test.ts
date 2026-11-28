import { describe, expect, it } from "vitest";
import { netInfos, parseConfig } from "../common/config";
import { checkConfigChange } from "../common/config-keys";
import {
  agentEnabledValue,
  agentIsOn,
  alreadyNotified,
  cpuChange,
  cpuModelList,
  displayRow,
  isStaleDigest,
  memoryChange,
  netChange,
  nextFreeKey,
  pendingLabel,
  runningConfig,
  STALE_MESSAGE,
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

describe("round trip of real PVE lines", () => {
  const roundTripNet = (type: "qemu" | "lxc", line: string) => {
    const c = parseConfig({ digest: "a".repeat(40), net0: line }, undefined);
    const info = netInfos(c, type)[0] as NetInfo;
    const out = netChange(
      type,
      info,
      type === "lxc"
        ? {
            name: info.options.name ?? "eth0",
            bridge: info.bridge ?? "",
            firewall: info.firewall,
            ...(info.tag === undefined ? {} : { tag: info.tag }),
          }
        : { bridge: info.bridge ?? "", firewall: info.firewall, ...(info.tag === undefined ? {} : { tag: info.tag }) },
    );
    return { out, problem: checkConfigChange(type, { net0: out }, []) };
  };

  it.each([
    ["lxc", "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:AA:BB:CC,ip=dhcp,type=veth"],
    ["lxc", "name=eth0,bridge=vmbr0,firewall=1,gw=10.0.0.1,hwaddr=BC:24:11:AA:BB:CC,ip=10.0.0.5/24,tag=20,type=veth"],
    ["lxc", "name=eth0,bridge=vmbr0,hwaddr=BC:24:11:AA:BB:CC,ip=dhcp,ip6=auto,link_down=1,rate=10,type=veth"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,queues=4,trunks=10;20"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,firewall=1,link_down=1,mtu=1500,rate=5,tag=30"],
    ["qemu", "e1000=BC:24:11:90:52:1C,bridge=vmbr0"],
  ] as const)("net %s %s is accepted unchanged", (type, line) => {
    const { out, problem } = roundTripNet(type, line);
    expect(problem).toBeNull();
    expect(out.split(",").sort()).toEqual(line.split(",").sort());
  });

  it.each([
    ["lxc", "name=eth0,bridge=vmbr0,type=bridge"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,queues=65"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,queues=0"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,trunks=10;4095"],
    ["qemu", "virtio=BC:24:11:90:52:1C,bridge=vmbr0,trunks=10;x"],
  ] as const)("net %s %s is still refused", (type, line) => {
    expect(roundTripNet(type, line).problem).not.toBeNull();
  });

  it.each([
    ["qemu", "scsi0", "local-lvm:vm-101-disk-0,discard=on,iothread=1,size=32G,ssd=1"],
    ["qemu", "scsi1", "local:101/vm-101-disk-1.qcow2,cache=writeback,format=qcow2,size=8G"],
    ["qemu", "virtio0", "local-lvm:vm-101-disk-2,backup=0,replicate=0,aio=native,size=4G"],
    ["qemu", "ide2", "local:iso/debian-12.iso,media=cdrom,size=632M"],
    ["qemu", "ide0", "local-lvm:vm-101-cloudinit,media=cdrom,size=4M"],
    ["lxc", "mp0", "local-lvm:vm-100-disk-1,mp=/mnt/data,backup=1,size=8G"],
    [
      "lxc",
      "mp1",
      "local-lvm:vm-100-disk-2,acl=1,mp=/srv,mountoptions=noatime;nodev,quota=1,replicate=0,ro=1,shared=1,size=2G",
    ],
    ["qemu", "agent", "1"],
    ["qemu", "agent", "enabled=1,fstrim_cloned_disks=1,type=virtio"],
    ["qemu", "agent", "enabled=1,freeze-fs-on-backup=0"],
    ["qemu", "startup", "order=1,up=30,down=60"],
    ["lxc", "startup", "order=2"],
    ["lxc", "features", "keyctl=1,nesting=1"],
  ] as const)("%s %s %s is accepted unchanged", (type, key, line) => {
    expect(checkConfigChange(type, { [key]: line }, [])).toBeNull();
  });
});

describe("agent toggle", () => {
  it.each([
    [undefined, false],
    ["0", false],
    ["1", true],
    ["enabled=1", true],
    ["enabled=1,fstrim_cloned_disks=1", true],
    ["enabled=0,fstrim_cloned_disks=1", false],
    ["fstrim_cloned_disks=1", false],
  ] as const)("agentIsOn(%s) is %s", (v, on) => {
    expect(agentIsOn(v)).toBe(on);
  });

  it.each([
    [undefined, "1"],
    ["0", "1"],
    ["1", "1"],
    ["enabled=0", "1"],
    ["enabled=0,fstrim_cloned_disks=1,type=virtio", "enabled=1,fstrim_cloned_disks=1,type=virtio"],
    ["fstrim_cloned_disks=1,type=isa", "enabled=1,fstrim_cloned_disks=1,type=isa"],
    ["0,type=isa", "enabled=1,type=isa"],
  ] as const)("agentEnabledValue(%s) is %s", (v, out) => {
    expect(agentEnabledValue(v)).toBe(out);
    expect(checkConfigChange("qemu", { agent: agentEnabledValue(v) }, [])).toBeNull();
  });
});

describe("alreadyNotified", () => {
  it("is true only for the stale-digest error applyChange throws", () => {
    expect(alreadyNotified(new Error(STALE_MESSAGE))).toBe(true);
    expect(alreadyNotified(new Error("valeur invalide pour cores"))).toBe(false);
    expect(alreadyNotified(STALE_MESSAGE)).toBe(false);
  });
});
