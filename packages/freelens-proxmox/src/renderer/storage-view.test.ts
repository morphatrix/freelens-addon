import { describe, expect, it } from "vitest";
import { changesTouchHost, deletable, groupContent, touchesHostAddress } from "./storage-view";

import type { NetIface } from "../common/network";
import type { StorageItem } from "../common/storage-content";

const item = (o: Partial<StorageItem> & { volid: string; content: string }): StorageItem => ({
  protected: false,
  ...o,
});
const nic = (o: Partial<NetIface> & { iface: string; type: string }): NetIface => ({
  active: true,
  autostart: true,
  bridgeVlanAware: false,
  ...o,
});

describe("deletable", () => {
  const disk = item({ volid: "local-lvm:vm-101-disk-0", content: "images", vmid: 101 });
  it("refuses the disk of an existing guest", () => expect(deletable(disk, new Set([101]))).toBe(false));
  it("accepts an orphan disk", () => expect(deletable(disk, new Set([102]))).toBe(true));
  it("refuses a protected volume", () =>
    expect(deletable(item({ volid: "s:backup/x", content: "backup", protected: true }), new Set())).toBe(false));
  it("accepts an iso", () =>
    expect(deletable(item({ volid: "local:iso/a.iso", content: "iso" }), new Set())).toBe(true));
});

describe("groupContent", () => {
  it("orders ISO before Sauvegardes and drops empty groups", () => {
    const g = groupContent([
      item({ volid: "s:backup/b", content: "backup" }),
      item({ volid: "s:iso/a.iso", content: "iso" }),
      item({ volid: "s:x/y", content: "zzz" }),
    ]);
    expect(g.map((x) => x.label)).toEqual(["ISO", "Sauvegardes", "zzz"]);
  });
  it("uses the French labels", () => {
    const kinds = ["import", "snippets", "backup", "rootdir", "images", "vztmpl", "iso"];
    const g = groupContent(kinds.map((c) => item({ volid: `s:${c}/a`, content: c })));
    expect(g.map((x) => x.label)).toEqual([
      "ISO",
      "Templates CT",
      "Disques",
      "Volumes CT",
      "Sauvegardes",
      "Snippets",
      "Import",
    ]);
  });
});

describe("touchesHostAddress", () => {
  const ifaces = [
    nic({ iface: "vmbr0", type: "bridge", cidr: "10.0.0.10/24", bridgePorts: "bond0" }),
    nic({ iface: "bond0", type: "bond", slaves: "eno1 eno2" }),
    nic({ iface: "eno1", type: "eth" }),
    nic({ iface: "eno3", type: "eth" }),
    nic({ iface: "vmbr1", type: "bridge", cidr: "192.168.1.1/24" }),
  ];
  it("is true for the carrier", () => expect(touchesHostAddress(ifaces, "10.0.0.10", "vmbr0")).toBe(true));
  it("is true for a port under the carrier", () => {
    expect(touchesHostAddress(ifaces, "10.0.0.10", "bond0")).toBe(true);
    expect(touchesHostAddress(ifaces, "10.0.0.10", "eno1")).toBe(true);
  });
  it("is false for an unrelated interface", () => {
    expect(touchesHostAddress(ifaces, "10.0.0.10", "vmbr1")).toBe(false);
    expect(touchesHostAddress(ifaces, "10.0.0.10", "eno3")).toBe(false);
  });
  it("is false for a host name", () => expect(touchesHostAddress(ifaces, "pve.home.lan", "vmbr0")).toBe(false));
  it("detects the carrier in a pending diff", () => {
    expect(changesTouchHost(ifaces, "10.0.0.10", "-iface vmbr0 inet static\n+iface vmbr0 inet static")).toBe(true);
    expect(changesTouchHost(ifaces, "10.0.0.10", "+iface vmbr1 inet static")).toBe(false);
  });
});
