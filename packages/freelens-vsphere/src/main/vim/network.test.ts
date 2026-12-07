import { describe, expect, it } from "vitest";
import { child, parseXml } from "../../common/xml";
import {
  addPortgroupBody,
  checkPortgroupName,
  checkVlan,
  parseHostNetwork,
  readDvsInfo,
  readHostNetwork,
  removePortgroupBody,
  unescapeName,
  updatePortgroupBody,
  vlanText,
} from "./network";

import type { XmlNode } from "../../common/xml";

const RP = (inner: string) =>
  `<RetrievePropertiesExResponse><returnval>${inner}</returnval></RetrievePropertiesExResponse>`;
const prop = (name: string, val: string) => `<propSet><name>${name}</name><val>${val}</val></propSet>`;

// Shapes measured on the lab host (host-9), reduced to what is read.
const HOST_PROPS =
  prop(
    "config.network.pnic",
    `<PhysicalNic><key>key-vim.host.PhysicalNic-vmnic0</key><device>vmnic0</device><linkSpeed><speedMb>1000</speedMb><duplex>true</duplex></linkSpeed><mac>bc:24:11:ca:09:12</mac></PhysicalNic>` +
      `<PhysicalNic><key>key-vim.host.PhysicalNic-vmnic1</key><device>vmnic1</device><mac>bc:24:11:ca:09:13</mac></PhysicalNic>`,
  ) +
  prop(
    "config.network.portgroup",
    `<HostPortGroup><key>key-vim.host.PortGroup-VM Network</key><vswitch>key-vim.host.VirtualSwitch-vSwitch0</vswitch>` +
      `<spec><name>VM Network</name><vlanId>0</vlanId><vswitchName>vSwitch0</vswitchName><policy><security/></policy></spec></HostPortGroup>` +
      `<HostPortGroup><key>key-vim.host.PortGroup-Management Network</key><vswitch>key-vim.host.VirtualSwitch-vSwitch0</vswitch>` +
      `<spec><name>Management Network</name><vlanId>4095</vlanId><vswitchName>vSwitch0</vswitchName>` +
      `<policy><security><allowPromiscuous>false</allowPromiscuous></security><nicTeaming><policy>loadbalance_srcid</policy></nicTeaming></policy></spec></HostPortGroup>`,
  ) +
  prop(
    "config.network.vnic",
    `<HostVirtualNic><device>vmk0</device><key>key-vim.host.VirtualNic-vmk0</key><portgroup>Management Network</portgroup>` +
      `<spec><ip><dhcp>true</dhcp><ipAddress>10.0.0.49</ipAddress><subnetMask>255.255.255.0</subnetMask></ip><mac>bc:24:11:ca:09:12</mac><portgroup>Management Network</portgroup><mtu>1500</mtu></spec></HostVirtualNic>`,
  ) +
  prop(
    "config.network.vswitch",
    `<HostVirtualSwitch><name>vSwitch0</name><key>key-vim.host.VirtualSwitch-vSwitch0</key><mtu>1500</mtu>` +
      `<portgroup>key-vim.host.PortGroup-VM Network</portgroup><portgroup>key-vim.host.PortGroup-Management Network</portgroup>` +
      `<pnic>key-vim.host.PhysicalNic-vmnic0</pnic></HostVirtualSwitch>`,
  ) +
  prop(
    "network",
    `<ManagedObjectReference type="Network">network-12</ManagedObjectReference><ManagedObjectReference type="Network">network-13</ManagedObjectReference>`,
  ) +
  prop(
    "vm",
    `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference><ManagedObjectReference type="VirtualMachine">vm-2</ManagedObjectReference>`,
  );

const hostObject = `<objects><obj type="HostSystem">host-9</obj>${HOST_PROPS}</objects>`;

function caller(extra: (b: string) => string | undefined = () => undefined) {
  const bodies: string[] = [];
  const s = {
    serviceContent: async () => ({ propertyCollector: "pc" }) as never,
    sessionKey: () => "k",
    call: async (b: string) => {
      bodies.push(b);
      const r = extra(b);
      if (r !== undefined) return parseXml(r);
      if (b.includes("<type>HostSystem</type>") && b.includes("configManager.networkSystem")) {
        return parseXml(
          RP(
            `<objects><obj type="HostSystem">host-9</obj>${prop("configManager.networkSystem", "networkSystem-9")}</objects>`,
          ),
        );
      }
      if (b.includes("<type>HostSystem</type>")) return parseXml(RP(hostObject));
      if (b.includes("<type>Network</type>") && b.includes("<pathSet>name</pathSet>")) {
        return parseXml(
          RP(
            // vm-3 is on another host: it must not count.
            `<objects><obj type="Network">network-12</obj>${prop("name", "VM Network")}${prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference><ManagedObjectReference type="VirtualMachine">vm-3</ManagedObjectReference>`)}</objects>` +
              `<objects><obj type="Network">network-13</obj>${prop("name", "Management Network")}</objects>`,
          ),
        );
      }
      if (b.includes("<type>VirtualMachine</type>")) {
        return parseXml(
          RP(
            `<objects><obj type="VirtualMachine">vm-1</obj>${prop("name", "web01")}</objects>` +
              `<objects><obj type="VirtualMachine">vm-3</obj>${prop("name", "other")}</objects>`,
          ),
        );
      }
      return parseXml("<R/>");
    },
  };
  return { s, bodies };
}

describe("parseHostNetwork", () => {
  it("parses the measured shapes", () => {
    const props = new Map<string, XmlNode>();
    for (const o of parseXml(RP(hostObject)).children[0]?.children ?? []) {
      for (const ps of o.children.filter((c) => c.name === "propSet")) {
        const v = child(ps, "val");
        if (v) props.set(child(ps, "name")?.text ?? "", v);
      }
    }
    const p = parseHostNetwork(props);
    expect(p.net.vswitches).toEqual([
      { name: "vSwitch0", mtu: 1500, pnics: ["vmnic0"], portgroups: ["VM Network", "Management Network"] },
    ]);
    expect(p.net.pnics).toEqual([
      { device: "vmnic0", mac: "bc:24:11:ca:09:12", speedMb: 1000 },
      { device: "vmnic1", mac: "bc:24:11:ca:09:13" },
    ]);
    expect(p.net.vmknics).toEqual([
      { device: "vmk0", portgroup: "Management Network", ip: "10.0.0.49", mac: "bc:24:11:ca:09:12" },
    ]);
    expect(p.net.portgroups).toEqual([
      { name: "VM Network", vswitch: "vSwitch0", vlanId: 0, usedBy: [] },
      { name: "Management Network", vswitch: "vSwitch0", vlanId: 4095, usedBy: ["vmk0"] },
    ]);
    expect(p.networkRefs).toEqual(["network-12", "network-13"]);
    expect(p.vmRefs).toEqual(["vm-1", "vm-2"]);
  });
});

describe("readHostNetwork", () => {
  it("lists VMkernel NICs and the VMs of the host only", async () => {
    const { s } = caller();
    const { net } = await readHostNetwork(s, "host-9");
    expect(net.portgroups.find((g) => g.name === "VM Network")?.usedBy).toEqual(["VM web01"]);
    expect(net.portgroups.find((g) => g.name === "Management Network")?.usedBy).toEqual(["vmk0"]);
  });
});

describe("unescapeName", () => {
  it("decodes the escapes of vCenter", () => {
    expect(unescapeName("a%2fb%5cc%25d")).toBe("a/b\\c%d");
    expect(unescapeName("100%")).toBe("100%");
  });
  it("matches a group with a slash to its Network object", async () => {
    const { s } = caller((b) => {
      if (b.includes("<type>HostSystem</type>")) {
        return RP(
          `<objects><obj type="HostSystem">host-9</obj>` +
            prop(
              "config.network.portgroup",
              `<HostPortGroup><spec><name>a/b</name><vlanId>1</vlanId><vswitchName>vSwitch0</vswitchName></spec></HostPortGroup>`,
            ) +
            prop("network", `<ManagedObjectReference type="Network">network-12</ManagedObjectReference>`) +
            prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference>`) +
            `</objects>`,
        );
      }
      if (b.includes("<type>Network</type>")) {
        return RP(
          `<objects><obj type="Network">network-12</obj>${prop("name", "a%2fb")}${prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference>`)}</objects>`,
        );
      }
      return undefined;
    });
    const { net } = await readHostNetwork(s, "host-9");
    expect(net.portgroups[0]?.usedBy).toEqual(["VM web01"]);
  });
});

describe("validation", () => {
  it("checks names", () => {
    expect(checkPortgroupName("a".repeat(80))).toHaveLength(80);
    for (const bad of ["", "a".repeat(81), "a\nb", "   ", " a", "a ", 3, undefined]) {
      expect(() => checkPortgroupName(bad)).toThrow("nom de groupe de ports invalide");
    }
  });
  it("checks VLAN 0-4095", () => {
    expect(checkVlan(0)).toBe(0);
    expect(checkVlan(4095)).toBe(4095);
    for (const bad of [-1, 4096, 1.5, "10", Number.NaN]) expect(() => checkVlan(bad)).toThrow("VLAN invalide");
  });
});

describe("SOAP bodies", () => {
  it("builds add, update and remove with escaping", () => {
    expect(addPortgroupBody("ns-1", "a<b", "vSwitch0", 10)).toBe(
      '<AddPortGroup><_this type="HostNetworkSystem">ns-1</_this><portgrp><name>a&lt;b</name><vlanId>10</vlanId><vswitchName>vSwitch0</vswitchName><policy/></portgrp></AddPortGroup>',
    );
    expect(removePortgroupBody("ns-1", "x")).toBe(
      '<RemovePortGroup><_this type="HostNetworkSystem">ns-1</_this><pgName>x</pgName></RemovePortGroup>',
    );
    const pol = parseXml("<policy><security><allowPromiscuous>false</allowPromiscuous></security><x/></policy>");
    const u = updatePortgroupBody("ns-1", "old", "new", "vSwitch0", 4095, pol);
    expect(u).toContain("<pgName>old</pgName><portgrp><name>new</name><vlanId>4095</vlanId>");
    expect(u).toContain("<policy><security><allowPromiscuous>false</allowPromiscuous></security><x></x></policy>");
    expect(updatePortgroupBody("ns-1", "o", "n", "v", 1)).toContain("<policy/>");
  });
});

describe("distributed portgroups (vim25 docs, not measured)", () => {
  it("reads VLAN, switch and VMs", async () => {
    const { s } = caller((b) => {
      if (b.includes("<type>DistributedVirtualPortgroup</type>")) {
        return RP(
          `<objects><obj type="DistributedVirtualPortgroup">dvportgroup-20</obj>` +
            `<propSet><name>config.defaultPortConfig</name><val xsi:type="VMwareDVSPortSetting"><vlan xsi:type="VmwareDistributedVirtualSwitchVlanIdSpec"><inherited>false</inherited><vlanId>42</vlanId></vlan></val></propSet>` +
            `<propSet><name>config.distributedVirtualSwitch</name><val type="VmwareDistributedVirtualSwitch" xsi:type="ManagedObjectReference">dvs-19</val></propSet>` +
            `<propSet><name>config.uplink</name><val xsi:type="xsd:boolean">false</val></propSet>` +
            prop("vm", `<ManagedObjectReference type="VirtualMachine">vm-1</ManagedObjectReference>`) +
            `</objects>`,
        );
      }
      if (b.includes("<type>VmwareDistributedVirtualSwitch</type>")) {
        return RP(
          `<objects><obj type="VmwareDistributedVirtualSwitch">dvs-19</obj>${prop("name", "dvSwitch")}${prop("uuid", "50 1c")}${prop("config.maxMtu", "9000")}</objects>`,
        );
      }
      return undefined;
    });
    expect(await readDvsInfo(s, "dvportgroup-20")).toEqual({
      distributed: true,
      vlan: "42",
      switchName: "dvSwitch",
      switchUuid: "50 1c",
      maxMtu: 9000,
      vms: ["web01"],
    });
  });
  it("formats trunk, PVLAN and VLAN id specs", () => {
    const n = (x: string) => parseXml(x);
    expect(
      vlanText(
        n(
          '<vlan xsi:type="TrunkVlanSpec"><vlanId><start>0</start><end>4094</end></vlanId><vlanId><start>7</start><end>7</end></vlanId></vlan>',
        ),
      ),
    ).toBe("trunk 0-4094, 7");
    expect(vlanText(n('<vlan xsi:type="PvlanSpec"><pvlanId>5</pvlanId></vlan>'))).toBe("PVLAN 5");
    expect(vlanText(n('<vlan xsi:type="VlanIdSpec"><vlanId>0</vlanId></vlan>'))).toBe("0 (aucun)");
    expect(vlanText(undefined)).toBeUndefined();
  });
  it("flags an uplink portgroup", async () => {
    const { s } = caller((b) =>
      b.includes("<type>DistributedVirtualPortgroup</type>")
        ? RP(
            `<objects><obj type="DistributedVirtualPortgroup">dvportgroup-21</obj>` +
              `<propSet><name>config.uplink</name><val xsi:type="xsd:boolean">true</val></propSet></objects>`,
          )
        : undefined,
    );
    expect(await readDvsInfo(s, "dvportgroup-21")).toEqual({ distributed: true, uplink: true, vms: [] });
  });
  it("keeps VLAN and VMs when the uplink read fails", async () => {
    const { s } = caller((b) => {
      if (b.includes("<pathSet>config.uplink</pathSet>")) throw new Error("InvalidProperty");
      if (b.includes("<type>DistributedVirtualPortgroup</type>")) {
        return RP(
          `<objects><obj type="DistributedVirtualPortgroup">dvportgroup-20</obj>` +
            `<propSet><name>config.defaultPortConfig</name><val><vlan xsi:type="VmwareDistributedVirtualSwitchVlanIdSpec"><vlanId>5</vlanId></vlan></val></propSet></objects>`,
        );
      }
      return undefined;
    });
    expect(await readDvsInfo(s, "dvportgroup-20")).toEqual({ distributed: true, vlan: "5", vms: [] });
  });
  it("renders a trunk without ranges", () => {
    expect(vlanText(parseXml('<vlan xsi:type="TrunkVlanSpec"/>'))).toBe("trunk (tous)");
  });
  it("reads a standard network as VM list only", async () => {
    const { s } = caller();
    expect((await readDvsInfo(s, "network-12")).distributed).toBe(false);
  });
});
