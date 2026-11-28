import { describe, expect, it } from "vitest";
import {
  applyRisk,
  canonicalIp,
  deletable,
  deleteBlocker,
  groupContent,
  ifaceRisk,
  pickDownloadKind,
  touchesHostAddress,
} from "./storage-view";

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

describe("canonicalIp", () => {
  it("keeps IPv4 and strips CIDR", () => {
    expect(canonicalIp("10.0.0.10")).toBe("10.0.0.10");
    expect(canonicalIp("10.0.0.10/24")).toBe("10.0.0.10");
  });
  it("equates compressed and expanded IPv6", () => {
    expect(canonicalIp("fd00::1")).toBe("fd00:0:0:0:0:0:0:1");
    expect(canonicalIp("fd00:0:0:0:0:0:0:1")).toBe("fd00:0:0:0:0:0:0:1");
    expect(canonicalIp("FD00:0000:0000:0000:0000:0000:0000:0001/64")).toBe("fd00:0:0:0:0:0:0:1");
  });
  it("strips brackets, port and zone", () => {
    expect(canonicalIp("[fd00::1]")).toBe("fd00:0:0:0:0:0:0:1");
    expect(canonicalIp("[fd00::1]:8006")).toBe("fd00:0:0:0:0:0:0:1");
    expect(canonicalIp("fe80::1%eth0")).toBe("fe80:0:0:0:0:0:0:1");
  });
  it("rejects names and garbage", () => {
    expect(canonicalIp("pve.home.lan")).toBeUndefined();
    expect(canonicalIp("1::2::3")).toBeUndefined();
    expect(canonicalIp("999.1.1.1")).toBeUndefined();
  });
});

const ifaces = [
  nic({ iface: "vmbr0", type: "bridge", cidr: "10.0.0.10/24", gateway: "10.0.0.1", bridgePorts: "bond0" }),
  nic({ iface: "bond0", type: "bond", slaves: "eno1 eno2" }),
  nic({ iface: "eno1", type: "eth" }),
  nic({ iface: "eno3", type: "eth" }),
  nic({ iface: "eno1.100", type: "vlan", vlanRawDevice: "eno1", vlanId: 100 }),
  nic({ iface: "vmbr1", type: "bridge", cidr: "192.168.1.1/24" }),
];
const IPS = ["10.0.0.10"];

describe("touchesHostAddress", () => {
  it("is true for the carrier", () => expect(touchesHostAddress(ifaces, IPS, "vmbr0")).toBe(true));
  it("is true for a port or slave under the carrier", () => {
    expect(touchesHostAddress(ifaces, IPS, "bond0")).toBe(true);
    expect(touchesHostAddress(ifaces, IPS, "eno1")).toBe(true);
  });
  it("is false for an unrelated interface or a vlan on top", () => {
    expect(touchesHostAddress(ifaces, IPS, "vmbr1")).toBe(false);
    expect(touchesHostAddress(ifaces, IPS, "eno3")).toBe(false);
    expect(touchesHostAddress(ifaces, IPS, "eno1.100")).toBe(false);
  });
  it("matches an IPv6 carrier in any written form", () => {
    const v6 = [nic({ iface: "vmbr0", type: "bridge", cidr6: "fd00:0:0:0:0:0:0:1/64" })];
    expect(touchesHostAddress(v6, ["[fd00::1]"], "vmbr0")).toBe(true);
  });
});

describe("applyRisk", () => {
  const quiet = "@@ -1,3 +1,3 @@\n iface vmbr1 inet static\n-#old\n+#new\n";
  it("(a) warns when the host IPs are unknown", () => {
    const r = applyRisk(ifaces, quiet, []);
    expect(r).toEqual({ warn: true, reason: "adresse de connexion inconnue" });
  });
  it("(b) warns when no pending interface carries the host IP (carrier edited)", () => {
    const edited = ifaces.map((i) => (i.iface === "vmbr0" ? { ...i, cidr: "10.0.0.11/24" } : i));
    const r = applyRisk(edited, quiet, IPS);
    expect(r.warn).toBe(true);
    expect(r.reason).toContain("change ou disparaît");
  });
  it("(b) warns when the carrier was deleted", () => {
    expect(
      applyRisk(
        ifaces.filter((i) => i.iface !== "vmbr0"),
        quiet,
        IPS,
      ).warn,
    ).toBe(true);
  });
  it("(c) warns when the carrier name is a whole token of the diff", () => {
    expect(applyRisk(ifaces, " iface vmbr0 inet static\n-#old\n+#new\n", IPS).warn).toBe(true);
  });
  it("(c) warns for a port of the carrier named in the diff", () => {
    expect(applyRisk(ifaces, " iface eno1 inet manual\n+#new\n", IPS).warn).toBe(true);
  });
  it("(c) does not match a longer name", () => {
    expect(applyRisk(ifaces, " iface eno1.100 inet manual\n+#new\n", IPS).warn).toBe(false);
  });
  it("(d) warns on an address line whatever the stanza", () => {
    expect(
      applyRisk(ifaces, " iface vmbr9 inet static\n-\taddress 10.9.0.1/24\n+\taddress 10.9.0.2/24\n", IPS).warn,
    ).toBe(true);
    expect(applyRisk(ifaces, "+\tbridge_ports eno3\n", IPS).warn).toBe(true);
    expect(applyRisk(ifaces, "-\tbond-slaves eno3 eno4\n", IPS).warn).toBe(true);
    expect(applyRisk(ifaces, "+\tgateway 10.9.0.1\n", IPS).warn).toBe(true);
  });
  it("does not warn on a comment-only change", () => {
    expect(applyRisk(ifaces, quiet, IPS)).toEqual({ warn: false, reason: "" });
  });
  it.each([
    "+\tmtu 9000",
    "-\tbridge-vlan-aware yes",
    "+\tbond-mode 802.3ad",
    "+\tvlan-id 100",
    "+\tovs_type OVSBridge",
    "+\tpost-up ip route add 10.9.0.0/24 via 10.0.0.1",
  ])("(d) warns on %s whatever the stanza", (line) => {
    expect(applyRisk(ifaces, `${line}\n`, IPS).warn).toBe(true);
  });
  it("(d) warns on source lines", () => {
    expect(applyRisk(ifaces, "+source /etc/network/interfaces.d/*\n", IPS).warn).toBe(true);
    expect(applyRisk(ifaces, "-source-directory /etc/network/interfaces.d\n", IPS).warn).toBe(true);
  });
  it("(d) ignores comment-only changes", () => {
    expect(applyRisk(ifaces, "+#address 10.9.0.1/24\n-#old note\n+\tcomments lab uplink\n", IPS).warn).toBe(false);
  });
  it("review: editing the address of vmbr0", () => {
    const edited = ifaces.map((i) => (i.iface === "vmbr0" ? { ...i, cidr: "10.0.0.11/24" } : i));
    expect(applyRisk(edited, "-\taddress 10.0.0.10/24\n+\taddress 10.0.0.11/24\n", IPS).warn).toBe(true);
  });
  it("review: removing the port of vmbr0", () => {
    const edited = ifaces.map((i) => (i.iface === "vmbr0" ? { ...i, bridgePorts: undefined } : i));
    expect(applyRisk(edited as typeof ifaces, "-\tbridge-ports bond0\n+\tbridge-ports none\n", IPS).warn).toBe(true);
  });
});

describe("ifaceRisk", () => {
  it("warns on the carrier, its port and its slave", () => {
    for (const n of ["vmbr0", "bond0", "eno1"]) expect(ifaceRisk(ifaces, IPS, n).warn).toBe(true);
  });
  it("does not warn on an unrelated interface", () => expect(ifaceRisk(ifaces, IPS, "vmbr1").warn).toBe(false));
  it("warns when the address of an edited interface changes", () =>
    expect(ifaceRisk(ifaces, IPS, "vmbr1", true).warn).toBe(true));
  it("warns when the host IPs are unknown", () => expect(ifaceRisk(ifaces, [], "vmbr1").warn).toBe(true));
});

describe("usage by a guest", () => {
  const iso = item({ volid: "local:iso/a.iso", content: "iso" });
  it("blocks an iso used by a guest and says by which", () => {
    const used = { ...iso, usedBy: [100] };
    expect(deletable(used, new Set())).toBe(false);
    expect(deleteBlocker(used, new Set())).toBe("Utilisé par 100");
  });
  it("allows an unused iso", () => expect(deletable({ ...iso, usedBy: [] }, new Set())).toBe(true));
  it("blocks when the usage could not be read", () => {
    expect(deletable({ ...iso, usedUnknown: true }, new Set())).toBe(false);
  });
});

describe("pickDownloadKind", () => {
  const both: ("iso" | "vztmpl")[] = ["iso", "vztmpl"];
  it("picks iso from the extension or the mime type", () => {
    expect(pickDownloadKind("mini.iso", undefined, both)).toBe("iso");
    expect(pickDownloadKind("disk.IMG", undefined, both)).toBe("iso");
    expect(pickDownloadKind("mini", "application/x-iso9660-image", both)).toBe("iso");
  });
  it("picks vztmpl from a tar archive", () => {
    for (const n of ["a.tar.gz", "a.tar.xz", "a.tar.zst"]) expect(pickDownloadKind(n, undefined, both)).toBe("vztmpl");
  });
  it("leaves the choice alone when nothing matches", () =>
    expect(pickDownloadKind("a.bin", "x/y", both)).toBeUndefined());
  it("defaults to the only kind the storage has", () => {
    expect(pickDownloadKind("a.bin", undefined, ["vztmpl"])).toBe("vztmpl");
    expect(pickDownloadKind("a.tar.gz", undefined, ["iso"])).toBe("iso");
  });
  it("ignores a guess the storage cannot hold", () =>
    expect(pickDownloadKind("a.iso", undefined, ["vztmpl"])).toBe("vztmpl"));
});
