import { describe, expect, it } from "vitest";
import { diskInfos, effective, formatPropertyString, netInfos, parseConfig, parsePropertyString } from "./config";

import type { GuestConfig } from "./types";

const VM101 = {
  digest: "a".repeat(40),
  scsi0: "local-lvm:vm-101-disk-0,discard=on,iothread=1,size=20G,ssd=1",
  ide2: "local-lvm:vm-101-cloudinit,media=cdrom",
  net0: "virtio=BC:24:11:90:52:1C,bridge=vmbr0",
  cores: 2,
  memory: 3072,
};
const pendingOf = (o: Record<string, unknown>) =>
  Object.entries(o)
    .filter(([k]) => k !== "digest")
    .map(([key, value]) => ({ key, value }));

describe("property strings", () => {
  const a = "virtio=BC:24:11:90:52:1C,bridge=vmbr0";
  const b = "local-lvm:vm-101-disk-0,discard=on,size=20G";
  it("parses", () => {
    expect(parsePropertyString(a)).toEqual({ virtio: "BC:24:11:90:52:1C", bridge: "vmbr0" });
    expect(parsePropertyString(b)).toEqual({ "": "local-lvm:vm-101-disk-0", discard: "on", size: "20G" });
  });
  it.each([a, b])("round-trips %s", (x) => {
    expect(formatPropertyString(parsePropertyString(x))).toBe(x);
  });
});

describe("parseConfig", () => {
  it("takes the digest from the config and stringifies numbers", () => {
    const c = parseConfig(VM101, pendingOf(VM101));
    expect(c.digest).toBe("a".repeat(40));
    expect(c.entries.find((e) => e.key === "cores")).toEqual({ key: "cores", value: "2", delete: false });
    expect(c.entries.some((e) => e.key === "digest")).toBe(false);
  });
  it("falls back to the config object without pending data", () => {
    const c = parseConfig(VM101, undefined);
    expect(effective(c, "memory")).toBe("3072");
  });
});

describe("effective", () => {
  const c: GuestConfig = {
    digest: "",
    entries: [
      { key: "cores", value: "2", pending: "4", delete: false },
      { key: "balloon", delete: true },
    ],
  };
  it("prefers pending", () => expect(effective(c, "cores")).toBe("4"));
  it("is undefined on pending deletion", () => expect(effective(c, "balloon")).toBeUndefined());
  it("is undefined when absent", () => expect(effective(c, "nope")).toBeUndefined());
  it("parses pending from raw data", () => {
    const p = parseConfig({ digest: "x" }, [
      { key: "cores", value: 2, pending: 4 },
      { key: "balloon", delete: 1 },
    ]);
    expect(effective(p, "cores")).toBe("4");
    expect(effective(p, "balloon")).toBeUndefined();
  });
  it.each([1, 2, "1", "2", true])("treats delete %j as a deletion", (d) => {
    const p = parseConfig({ digest: "x" }, [{ key: "balloon", delete: d }]);
    expect(p.entries[0]?.delete).toBe(true);
    expect(effective(p, "balloon")).toBeUndefined();
  });
  it.each([0, "0", false, undefined])("does not treat delete %j as a deletion", (d) => {
    const p = parseConfig({ digest: "x" }, [{ key: "balloon", value: 1, delete: d }]);
    expect(p.entries[0]?.delete).toBe(false);
  });
});

describe("diskInfos and netInfos", () => {
  const c = parseConfig(VM101, pendingOf(VM101));
  it("lists qemu disks", () => {
    const d = diskInfos(c, "qemu");
    expect(d.map((x) => x.key)).toEqual(["scsi0", "ide2"]);
    expect(d[0]).toMatchObject({ storage: "local-lvm", volume: "vm-101-disk-0", size: "20G", cdrom: false });
    expect(d[0]?.options).toEqual({ discard: "on", iothread: "1", ssd: "1" });
    expect(d[1]).toMatchObject({ cdrom: true, media: "cdrom" });
  });
  it("lists lxc disks", () => {
    const l = parseConfig({ digest: "x" }, [
      { key: "rootfs", value: "local-lvm:vm-200-disk-0,size=8G" },
      { key: "mp0", value: "local-lvm:vm-200-disk-1,mp=/data,size=1G" },
      { key: "unused0", value: "local-lvm:vm-200-disk-2" },
      { key: "scsi0", value: "x:y" },
    ]);
    expect(diskInfos(l, "lxc").map((x) => x.key)).toEqual(["rootfs", "mp0", "unused0"]);
  });
  it("lists qemu nics", () => {
    expect(netInfos(c, "qemu")).toEqual([
      { key: "net0", model: "virtio", mac: "BC:24:11:90:52:1C", bridge: "vmbr0", firewall: false, options: {} },
    ]);
  });
  it("lists lxc nics with tag and firewall", () => {
    const l = parseConfig({ digest: "x" }, [
      { key: "net0", value: "name=eth0,bridge=vmbr0,hwaddr=AA:BB:CC:DD:EE:FF,ip=dhcp,gw=10.0.0.1,tag=20,firewall=1" },
    ]);
    expect(netInfos(l, "lxc")[0]).toEqual({
      key: "net0",
      mac: "AA:BB:CC:DD:EE:FF",
      bridge: "vmbr0",
      tag: 20,
      firewall: true,
      options: { name: "eth0", ip: "dhcp", gw: "10.0.0.1" },
    });
  });
});
