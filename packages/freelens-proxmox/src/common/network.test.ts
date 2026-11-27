import { describe, expect, it } from "vitest";
import { checkNetDelete, checkNetDraft, netDeletes, netParams, parseNetwork } from "./network";

const RAW = [
  { iface: "nic0", type: "eth", active: 1, autostart: undefined, method: "manual" },
  {
    iface: "vmbr0",
    type: "bridge",
    active: 1,
    autostart: 1,
    method: "static",
    bridge_ports: "nic0",
    bridge_stp: "off",
    cidr: "10.0.0.10/24",
    address: "10.0.0.10",
    netmask: "24",
    gateway: "10.0.0.1",
  },
];

const ifaces = parseNetwork(RAW);
const bridge = (o: object = {}) => ({ iface: "vmbr1", type: "bridge", autostart: true, ...o });

describe("parseNetwork", () => {
  it("reads the measured interfaces of jarvis", () => {
    expect(ifaces.map((i) => i.iface)).toEqual(["nic0", "vmbr0"]);
    expect(ifaces[1]).toMatchObject({
      type: "bridge",
      bridgePorts: "nic0",
      cidr: "10.0.0.10/24",
      gateway: "10.0.0.1",
      active: true,
      autostart: true,
      bridgeVlanAware: false,
    });
    expect(ifaces[0]).toMatchObject({ type: "eth", autostart: false });
  });
  it("reads vlan, bond and numeric strings; drops junk", () => {
    const r = parseNetwork([
      { iface: "bond0", type: "bond", slaves: "a b", bond_mode: "802.3ad", mtu: "9000" },
      { iface: "vmbr1", type: "bridge", bridge_vlan_aware: 1, "vlan-id": "5", "vlan-raw-device": "x" },
      { type: "bridge" },
      "x",
    ]);
    expect(r).toHaveLength(2);
    expect(r[0]).toMatchObject({ iface: "bond0", slaves: "a b", bondMode: "802.3ad", mtu: 9000 });
    expect(r[1]).toMatchObject({ bridgeVlanAware: true, vlanId: 5, vlanRawDevice: "x" });
    expect(parseNetwork(null)).toEqual([]);
  });
});

describe("netParams", () => {
  it("maps a vlan-aware bridge to PVE names", () => {
    const d = checkNetDraft(
      bridge({ bridgePorts: "nic0", bridgeVlanAware: true, cidr: "10.1.0.1/24", gateway: "10.1.0.254", mtu: 1500 }),
      ifaces,
      "create",
    );
    expect(netParams(d)).toEqual({
      autostart: 1,
      cidr: "10.1.0.1/24",
      gateway: "10.1.0.254",
      bridge_ports: "nic0",
      bridge_vlan_aware: 1,
      mtu: 1500,
    });
  });
  it("sends IPv6 addresses as cidr6 and gateway6", () => {
    const d = checkNetDraft(bridge({ cidr: "fd00::2/64", gateway: "fd00::1" }), ifaces, "create");
    expect(netParams(d)).toEqual({ autostart: 1, cidr6: "fd00::2/64", gateway6: "fd00::1" });
  });
});

describe("netDeletes", () => {
  it("lists the optional fields the draft clears", () => {
    const cur = parseNetwork([
      {
        iface: "vmbr1",
        type: "bridge",
        cidr: "10.1.0.1/24",
        gateway: "10.1.0.254",
        bridge_ports: "nic0",
        bridge_vlan_aware: 1,
        mtu: 1500,
        comments: "x",
      },
    ])[0]!;
    const d = checkNetDraft(bridge({ cidr: "10.1.0.1/24" }), [...ifaces, cur], "update");
    expect(netDeletes(d, cur).sort()).toEqual(["bridge_ports", "bridge_vlan_aware", "comments", "gateway", "mtu"]);
    const e = checkNetDraft(bridge({}), [...ifaces, cur], "update");
    expect(netDeletes(e, cur)).toContain("cidr");
  });
});

describe("dual stack update", () => {
  const cur = parseNetwork([
    {
      iface: "vmbr1",
      type: "bridge",
      cidr: "10.1.0.1/24",
      gateway: "10.1.0.254",
      cidr6: "fd00::2/64",
      gateway6: "fd00::1",
    },
  ])[0]!;
  const all = [...ifaces, cur];
  const draft = (o: object) => checkNetDraft(bridge({ dualStack: true, ...o }), all, "update");
  it("clearing the IPv4 pair deletes only the IPv4 keys", () => {
    const d = draft({ cidr6: "fd00::2/64", gateway6: "fd00::1" });
    expect(netDeletes(d, cur).sort()).toEqual(["cidr", "gateway"]);
  });
  it("clearing the IPv6 pair deletes only the IPv6 keys", () => {
    const d = draft({ cidr: "10.1.0.1/24", gateway: "10.1.0.254" });
    expect(netDeletes(d, cur).sort()).toEqual(["cidr6", "gateway6"]);
  });
  it("keeps both pairs and sends them", () => {
    const d = draft({ cidr: "10.1.0.1/24", gateway: "10.1.0.254", cidr6: "fd00::2/64", gateway6: "fd00::1" });
    expect(netDeletes(d, cur)).toEqual([]);
    expect(netParams(d)).toEqual({
      autostart: 1,
      cidr: "10.1.0.1/24",
      gateway: "10.1.0.254",
      cidr6: "fd00::2/64",
      gateway6: "fd00::1",
    });
  });
  it("validates the families", () => {
    expect(() => draft({ cidr: "fd00::2/64" })).toThrow("adresse invalide");
    expect(() => draft({ cidr6: "10.1.0.1/24" })).toThrow("adresse invalide");
    expect(() => draft({ gateway6: "fd00::1" })).toThrow("passerelle invalide");
    expect(() => checkNetDraft(bridge({ cidr6: "fd00::2/64" }), all, "update")).toThrow("champ non applicable");
    expect(() => checkNetDraft(bridge({ dualStack: true }), ifaces, "create")).toThrow("champ non applicable");
  });
});

describe("checkNetDraft", () => {
  const bad = (d: unknown, msg: string, mode: "create" | "update" = "create") =>
    expect(() => checkNetDraft(d, ifaces, mode)).toThrow(msg);
  it("refuses injected or malformed names", () => {
    bad(bridge({ iface: "vmbr0;rm" }), "nom d interface invalide");
    bad(bridge({ iface: "br0" }), "nom de bridge invalide");
    bad(bridge({ iface: "vmbr0" }), "interface deja existante");
    bad({ iface: "bond", type: "bond", autostart: true, slaves: "nic0" }, "nom de bond invalide");
    bad({ iface: "x", type: "eth", autostart: true }, "type d interface invalide");
    bad(bridge({ extra: 1 }), "champ inconnu");
  });
  it("refuses an IPv6 gateway with an IPv4 address, or without address", () => {
    bad(bridge({ cidr: "10.1.0.1/24", gateway: "fd00::1" }), "passerelle invalide");
    bad(bridge({ gateway: "10.1.0.1" }), "passerelle invalide");
    bad(bridge({ cidr: "10.1.0.1/33" }), "adresse invalide");
    bad(bridge({ cidr: "fd00::2/129" }), "adresse invalide");
    bad(bridge({ cidr: "fd00::1::2/64" }), "adresse invalide");
  });
  it("checks ports against the current list", () => {
    bad(bridge({ bridgePorts: "nic9" }), "ports invalide");
    bad(bridge({ bridgePorts: "nic0;x" }), "ports invalide");
    bad(bridge({ bridgePorts: "nic0 nic0" }), "ports invalide");
    expect(checkNetDraft(bridge({ bridgePorts: "nic0" }), ifaces, "create").bridgePorts).toBe("nic0");
  });
  it("checks mtu and comments", () => {
    bad(bridge({ mtu: 1000 }), "mtu invalide");
    bad(bridge({ mtu: 65521 }), "mtu invalide");
    bad(bridge({ comments: "a\nb" }), "commentaire invalide");
    bad(bridge({ comments: "a".repeat(1025) }), "commentaire invalide");
  });
  it("handles vlans", () => {
    const v = (o: object) => ({ type: "vlan", autostart: true, ...o });
    const ok = checkNetDraft(v({ iface: "nic0.100" }), ifaces, "create");
    expect(ok).toMatchObject({ vlanId: 100, vlanRawDevice: "nic0" });
    expect(checkNetDraft(v({ iface: "vlan7", vlanId: 7, vlanRawDevice: "vmbr0" }), ifaces, "create")).toMatchObject({
      vlanId: 7,
    });
    bad(v({ iface: "vlan7", vlanId: 7 }), "peripherique du vlan invalide");
    bad(v({ iface: "vlan7", vlanId: 4095, vlanRawDevice: "vmbr0" }), "vlan-id invalide");
    bad(v({ iface: "nic0.100", vlanId: 101 }), "vlan incoherent avec le nom");
    bad(v({ iface: "nic0.5000" }), "vlan-id invalide");
    bad(v({ iface: "nic9.5" }), "peripherique du vlan invalide");
    bad(bridge({ vlanId: 5 }), "champ non applicable");
  });
  it("handles bonds", () => {
    const b = (o: object) => ({ iface: "bond0", type: "bond", autostart: true, ...o });
    expect(checkNetDraft(b({ slaves: "nic0", bondMode: "802.3ad" }), ifaces, "create").bondMode).toBe("802.3ad");
    bad(b({}), "slaves invalide");
    bad(b({ slaves: "nic0", bondMode: "weird" }), "mode de bond invalide");
  });
  it("updates: type fixed, eth limited, OVS refused", () => {
    const all = parseNetwork([...RAW, { iface: "ovs0", type: "OVSBridge" }]);
    const upd = (d: unknown) => checkNetDraft(d, all, "update");
    expect(upd({ iface: "nic0", type: "eth", autostart: true, comments: "uplink" })).toMatchObject({ type: "eth" });
    expect(() => upd({ iface: "nic0", type: "eth", autostart: true, bridgePorts: "nic0" })).toThrow(
      "champ non applicable",
    );
    expect(() => upd({ iface: "vmbr0", type: "bond", autostart: true, slaves: "nic0" })).toThrow(
      "type d interface invalide",
    );
    expect(() => upd({ iface: "ovs0", type: "OVSBridge", autostart: true })).toThrow("non modifiable");
    expect(() => upd({ iface: "nope", type: "bridge", autostart: true })).toThrow("interface inconnue");
  });
});

describe("checkNetDelete", () => {
  it("accepts bridge, vlan and bond only", () => {
    expect(checkNetDelete("vmbr0", ifaces)).toBe("vmbr0");
    expect(() => checkNetDelete("nic0", ifaces)).toThrow("non supprimable");
    expect(() => checkNetDelete("vmbr0/../x", ifaces)).toThrow("interface inconnue");
    expect(() => checkNetDelete(5, ifaces)).toThrow("interface inconnue");
  });
});
