import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { parseXml } from "../common/xml";
import { registerNetworkHandlers } from "./ipc-network";

const RP = (inner: string) =>
  `<RetrievePropertiesExResponse><returnval>${inner}</returnval></RetrievePropertiesExResponse>`;
const prop = (name: string, val: string) => `<propSet><name>${name}</name><val>${val}</val></propSet>`;

function setup(usedVm = false) {
  const handlers = new Map<string, (...a: any[]) => Promise<unknown>>();
  const bodies: string[] = [];
  let refreshed = 0;
  const pg = (name: string, vlan: number, pol = "<policy><security/></policy>") =>
    `<HostPortGroup><key>key-vim.host.PortGroup-${name}</key><spec><name>${name}</name><vlanId>${vlan}</vlanId><vswitchName>vSwitch0</vswitchName>${pol}</spec></HostPortGroup>`;
  const answer = (b: string): string => {
    if (b.includes("configManager.networkSystem")) {
      return RP(
        `<objects><obj type="HostSystem">host-9</obj>${prop("configManager.networkSystem", "networkSystem-9")}</objects>`,
      );
    }
    if (b.includes("<type>HostSystem</type>")) {
      return RP(
        `<objects><obj type="HostSystem">host-9</obj>` +
          prop(
            "config.network.vswitch",
            `<HostVirtualSwitch><name>vSwitch0</name><mtu>1500</mtu></HostVirtualSwitch>`,
          ) +
          prop(
            "config.network.portgroup",
            pg("VM Network", 0) + pg("Mgmt", 4095, "<policy><nicTeaming><policy>x</policy></nicTeaming></policy>"),
          ) +
          prop(
            "config.network.vnic",
            `<HostVirtualNic><device>vmk0</device><portgroup>Mgmt</portgroup><spec><mac>aa</mac></spec></HostVirtualNic>`,
          ) +
          prop("network", `<ManagedObjectReference type="Network">network-12</ManagedObjectReference>`) +
          prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference>`) +
          `</objects>`,
      );
    }
    if (b.includes("<type>Network</type>")) {
      return RP(
        `<objects><obj type="Network">network-12</obj>${prop("name", "VM Network")}` +
          (usedVm ? prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference>`) : "") +
          `</objects>`,
      );
    }
    if (b.includes("<type>VirtualMachine</type>")) {
      return RP(`<objects><obj type="VirtualMachine">vm-1</obj>${prop("name", "web01")}</objects>`);
    }
    return "<R/>";
  };
  registerNetworkHandlers({
    on: (ch, fn) => handlers.set(ch, async (...a) => fn(...a)),
    knownHost: (id) => {
      if (id !== "h1") throw new Error("hote inconnu");
      return id;
    },
    sessions: {
      get: async () =>
        ({
          serviceContent: async () => ({ propertyCollector: "pc" }),
          sessionKey: () => "k",
          call: async (b: string) => {
            bodies.push(b);
            return parseXml(answer(b));
          },
        }) as never,
    },
    refresh: () => {
      refreshed++;
    },
  });
  const call = (ch: string, ...a: unknown[]) => {
    const h = handlers.get(ch);
    if (!h) throw new Error(`pas de handler ${ch}`);
    return h(...a);
  };
  const writes = () => bodies.filter((b) => /^<(Add|Update|Remove)PortGroup>/.test(b));
  return { call, bodies, writes, refreshed: () => refreshed };
}

describe("network handlers", () => {
  it("reads the host network", async () => {
    const t = setup(true);
    const net = (await t.call(IPC.hostNetwork, "h1", "host-9")) as { portgroups: { name: string; usedBy: string[] }[] };
    expect(net.portgroups.map((g) => [g.name, g.usedBy])).toEqual([
      ["VM Network", ["VM web01"]],
      ["Mgmt", ["vmk0"]],
    ]);
    await expect(t.call(IPC.hostNetwork, "h1", "vm-1")).rejects.toThrow("identifiant d hote invalide");
    await expect(t.call(IPC.hostNetwork, "x", "host-9")).rejects.toThrow("hote inconnu");
  });

  it("adds a port group after checking name, VLAN, switch and uniqueness", async () => {
    const t = setup();
    await t.call(IPC.portgroupAdd, "h1", "host-9", "Prod", "vSwitch0", 4095);
    expect(t.writes()[0]).toContain("<name>Prod</name><vlanId>4095</vlanId><vswitchName>vSwitch0</vswitchName>");
    expect(t.writes()[0]).toContain('type="HostNetworkSystem">networkSystem-9<');
    expect(t.refreshed()).toBe(1);
    await expect(t.call(IPC.portgroupAdd, "h1", "host-9", "VM Network", "vSwitch0", 1)).rejects.toThrow("deja ce nom");
    await expect(t.call(IPC.portgroupAdd, "h1", "host-9", "A", "vSwitch0", 4096)).rejects.toThrow("VLAN invalide");
    await expect(t.call(IPC.portgroupAdd, "h1", "host-9", "", "vSwitch0", 1)).rejects.toThrow("nom de groupe");
    await expect(t.call(IPC.portgroupAdd, "h1", "host-9", "A", "nope", 1)).rejects.toThrow("commutateur");
    expect(t.writes()).toHaveLength(1);
  });

  it("refuses to remove a group used by a VMkernel NIC or a VM, listing the users", async () => {
    const t = setup(true);
    await expect(t.call(IPC.portgroupRemove, "h1", "host-9", "Mgmt")).rejects.toThrow("utilise par : vmk0");
    await expect(t.call(IPC.portgroupRemove, "h1", "host-9", "VM Network")).rejects.toThrow("utilise par : VM web01");
    await expect(t.call(IPC.portgroupRemove, "h1", "host-9", "Ghost")).rejects.toThrow("introuvable");
    expect(t.writes()).toHaveLength(0);
  });

  it("removes an unused group", async () => {
    const t = setup(false);
    await t.call(IPC.portgroupRemove, "h1", "host-9", "VM Network");
    expect(t.writes()[0]).toContain("<RemovePortGroup>");
    expect(t.writes()[0]).toContain("<pgName>VM Network</pgName>");
    expect(t.refreshed()).toBe(1);
  });

  it("updates the VLAN of a used group, keeps its policy, refuses renaming it", async () => {
    const t = setup(true);
    await expect(t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Mgmt", 20)).rejects.toThrow(
      "carte VMkernel sur ce groupe : vmk0, confirmation requise",
    );
    await expect(t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Mgmt", 20, "true")).rejects.toThrow(
      "confirmation",
    );
    expect(t.writes()).toHaveLength(0);
    await t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Mgmt", 20, true);
    expect(t.writes()[0]).toContain("<pgName>Mgmt</pgName><portgrp><name>Mgmt</name><vlanId>20</vlanId>");
    expect(t.writes()[0]).toContain("<policy><nicTeaming><policy>x</policy></nicTeaming></policy>");
    await expect(t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Other", 20)).rejects.toThrow("renommage refuse");
    await expect(t.call(IPC.portgroupUpdate, "h1", "host-9", "VM Network", "Mgmt", 1)).rejects.toThrow("deja ce nom");
    await expect(t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Mgmt", -1)).rejects.toThrow("VLAN invalide");
    expect(t.writes()).toHaveLength(1);
  });

  it("needs no VMkernel confirmation when the VLAN is unchanged or no vmk is on the group", async () => {
    const t = setup(true);
    await t.call(IPC.portgroupUpdate, "h1", "host-9", "Mgmt", "Mgmt", 4095);
    await t.call(IPC.portgroupUpdate, "h1", "host-9", "VM Network", "VM Network", 7);
    expect(t.writes()).toHaveLength(2);
  });

  it("renames an unused group", async () => {
    const t = setup(false);
    await t.call(IPC.portgroupUpdate, "h1", "host-9", "VM Network", "Renamed", 0);
    expect(t.writes()[0]).toContain("<name>Renamed</name>");
  });

  it("validates the id of dvsInfo", async () => {
    const t = setup();
    await expect(t.call(IPC.dvsInfo, "h1", "vm-1")).rejects.toThrow("identifiant de reseau invalide");
    await expect(t.call(IPC.dvsInfo, "h1", "../x")).rejects.toThrow("invalide");
    expect(((await t.call(IPC.dvsInfo, "h1", "network-12")) as { distributed: boolean }).distributed).toBe(false);
  });
});
