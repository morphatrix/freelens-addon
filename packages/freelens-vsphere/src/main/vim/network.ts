import { isMoRef } from "../../common/validate";
import { child, children, text, xmlEscape } from "../../common/xml";
import { propSet, retrieveAll } from "./inventory";
import { fetchPropNodes, fetchProps } from "./props";

import type { DvsInfo, HostNetwork } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

export const MAX_PG_NAME = 80;
export const MAX_VLAN = 4095;
const MAX_VMS = 500;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;
const PNIC_KEY = "key-vim.host.PhysicalNic-";
const PG_KEY = "key-vim.host.PortGroup-";

/** Port group name: 1-80 characters, no control character, not blank. */
export function checkPortgroupName(v: unknown): string {
  if (typeof v !== "string" || v.length < 1 || v.length > MAX_PG_NAME || CONTROL.test(v) || v !== v.trim()) {
    throw new Error("nom de groupe de ports invalide, 1 a 80 caracteres, sans espace en debut ni en fin");
  }
  return v;
}

/** VLAN id 0-4095; 4095 is the trunk (all VLANs). */
export function checkVlan(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_VLAN) {
    throw new Error("VLAN invalide, 0 a 4095");
  }
  return v;
}

const num = (n: XmlNode | undefined, name: string): number | undefined => {
  const t = n === undefined ? undefined : text(n, name)?.trim();
  if (t === undefined || t === "") return undefined;
  const v = Number(t);
  return Number.isFinite(v) ? v : undefined;
};
const str = (n: XmlNode | undefined, name: string): string | undefined => {
  const t = n === undefined ? undefined : text(n, name)?.trim();
  return t === undefined || t === "" ? undefined : t;
};
const sub = (n: XmlNode | undefined, name: string): XmlNode | undefined =>
  n === undefined ? undefined : child(n, name);
const strip = (v: string, prefix: string): string => (v.startsWith(prefix) ? v.slice(prefix.length) : v);

/** XML of a parsed node, to send back an unchanged part of a spec (the policy of a port group). */
export function serializeNode(n: XmlNode): string {
  const attrs = Object.entries(n.attrs)
    .filter(([k]) => /^[A-Za-z_][A-Za-z0-9_.-]*$/.test(k) && k !== "xsiType")
    .map(([k, v]) => ` ${k}="${xmlEscape(v)}"`)
    .join("");
  const xsi = n.attrs.xsiType === undefined ? "" : ` xsi:type="${xmlEscape(n.attrs.xsiType)}"`;
  const inner = n.children.length > 0 ? n.children.map(serializeNode).join("") : xmlEscape(n.text.trim());
  return `<${n.name}${xsi}${attrs}>${inner}</${n.name}>`;
}

export interface HostNetworkRead {
  net: HostNetwork;
  /** spec.policy of each port group, by name, as read: UpdatePortGroup would reset it if sent empty. */
  policies: Map<string, XmlNode>;
}

type Parsed = Omit<HostNetworkRead, "net"> & { net: HostNetwork; networkRefs: string[]; vmRefs: string[] };

/** Parses the properties of the host; usedBy of the port groups only holds the VMkernel NICs, VMs come after. */
export function parseHostNetwork(props: Map<string, XmlNode>): Parsed {
  const list = (path: string, el: string): XmlNode[] => {
    const v = props.get(path);
    return v === undefined ? [] : children(v, el);
  };
  const vmknics: HostNetwork["vmknics"] = list("config.network.vnic", "HostVirtualNic").flatMap((n) => {
    const device = str(n, "device");
    const spec = child(n, "spec");
    const mac = str(spec, "mac");
    if (device === undefined || mac === undefined) return [];
    const ip = str(sub(spec, "ip"), "ipAddress");
    return [
      {
        device,
        portgroup: str(n, "portgroup") ?? str(spec, "portgroup") ?? "",
        ...(ip === undefined ? {} : { ip }),
        mac,
      },
    ];
  });
  const pnics: HostNetwork["pnics"] = list("config.network.pnic", "PhysicalNic").flatMap((n) => {
    const device = str(n, "device");
    const mac = str(n, "mac");
    if (device === undefined || mac === undefined) return [];
    const speedMb = num(child(n, "linkSpeed"), "speedMb");
    return [{ device, mac, ...(speedMb === undefined ? {} : { speedMb }) }];
  });
  const vswitches: HostNetwork["vswitches"] = list("config.network.vswitch", "HostVirtualSwitch").flatMap((n) => {
    const name = str(n, "name");
    if (name === undefined) return [];
    const mtu = num(n, "mtu");
    return [
      {
        name,
        ...(mtu === undefined ? {} : { mtu }),
        pnics: children(n, "pnic").map((p) => strip(p.text.trim(), PNIC_KEY)),
        portgroups: children(n, "portgroup").map((p) => strip(p.text.trim(), PG_KEY)),
      },
    ];
  });
  const policies = new Map<string, XmlNode>();
  const portgroups: HostNetwork["portgroups"] = list("config.network.portgroup", "HostPortGroup").flatMap((n) => {
    const spec = child(n, "spec");
    const name = str(spec, "name");
    if (name === undefined) return [];
    const pol = sub(spec, "policy");
    if (pol) policies.set(name, pol);
    return [
      {
        name,
        vswitch: str(spec, "vswitchName") ?? strip(str(n, "vswitch") ?? "", "key-vim.host.VirtualSwitch-"),
        vlanId: num(spec, "vlanId") ?? 0,
        usedBy: vmknics.filter((k) => k.portgroup === name).map((k) => k.device),
      },
    ];
  });
  const refs = (path: string): string[] =>
    list(path, "ManagedObjectReference")
      .map((m) => m.text.trim())
      .filter((r) => isMoRef(r));
  return {
    net: { vswitches, portgroups, pnics, vmknics },
    policies,
    networkRefs: refs("network").filter((r) => r.startsWith("network-")),
    vmRefs: refs("vm"),
  };
}

/** vCenter escapes %, / and \\ (and other characters) in the names of Network objects as %XX. */
export function unescapeName(v: string): string {
  try {
    return decodeURIComponent(v);
  } catch {
    return v;
  }
}

const objectsOf = (type: string, ids: string[]): string =>
  ids.map((id) => `<objectSet><obj type="${type}">${xmlEscape(id)}</obj><skip>false</skip></objectSet>`).join("");

/** name (and vm) of each object, by id. */
async function readObjects(
  s: VimCaller,
  type: string,
  ids: string[],
  paths: string[],
): Promise<Map<string, Map<string, XmlNode>>> {
  const out = new Map<string, Map<string, XmlNode>>();
  if (ids.length === 0) return out;
  for (const o of await retrieveAll(s, `<specSet>${propSet(type, paths)}${objectsOf(type, ids)}</specSet>`)) {
    const id = child(o, "obj")?.text.trim();
    if (!id) continue;
    const m = new Map<string, XmlNode>();
    for (const ps of children(o, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name && val) m.set(name, val);
    }
    out.set(id, m);
  }
  return out;
}

const refsOf = (n: XmlNode | undefined): string[] =>
  n === undefined
    ? []
    : children(n, "ManagedObjectReference")
        .map((m) => m.text.trim())
        .filter((r) => isMoRef(r));

async function vmNames(s: VimCaller, ids: string[]): Promise<Map<string, string>> {
  const got = await readObjects(s, "VirtualMachine", ids.slice(0, MAX_VMS), ["name"]);
  return new Map([...got].map(([id, m]) => [id, m.get("name")?.text.trim() ?? id]));
}

/** Reads the standard networking of a host, with the users of each port group (VMkernel NICs, then VMs by name). */
export async function readHostNetwork(s: VimCaller, hostRef: string): Promise<HostNetworkRead> {
  const props = await fetchPropNodes(s, "HostSystem", hostRef, [
    "config.network.vswitch",
    "config.network.portgroup",
    "config.network.pnic",
    "config.network.vnic",
    "network",
    "vm",
  ]);
  const p = parseHostNetwork(props);
  const nets = await readObjects(s, "Network", p.networkRefs, ["name", "vm"]);
  const onHost = new Set(p.vmRefs);
  const used = new Map<string, string[]>();
  const wanted = new Set<string>();
  for (const m of nets.values()) {
    const raw = m.get("name")?.text.trim();
    if (raw === undefined) continue;
    const name = unescapeName(raw);
    const vms = refsOf(m.get("vm")).filter((v) => onHost.has(v));
    used.set(name, vms);
    for (const v of vms) wanted.add(v);
  }
  const names = await vmNames(s, [...wanted]);
  for (const g of p.net.portgroups) {
    for (const v of used.get(g.name) ?? []) g.usedBy.push(`VM ${names.get(v) ?? v}`);
  }
  return { net: p.net, policies: p.policies };
}

/** The HostNetworkSystem of the host. */
export async function networkSystemOf(s: VimCaller, hostRef: string): Promise<string> {
  const ns = (await fetchProps(s, "HostSystem", hostRef, ["configManager.networkSystem"])).get(
    "configManager.networkSystem",
  );
  if (!ns || !/^[A-Za-z0-9_.-]{1,64}$/.test(ns)) throw new Error("gestionnaire reseau de l hote introuvable");
  return ns;
}

const nsRef = (ns: string): string => `<_this type="HostNetworkSystem">${xmlEscape(ns)}</_this>`;

export const addPortgroupBody = (ns: string, name: string, vswitch: string, vlanId: number): string =>
  `<AddPortGroup>${nsRef(ns)}<portgrp><name>${xmlEscape(name)}</name><vlanId>${vlanId}</vlanId>` +
  `<vswitchName>${xmlEscape(vswitch)}</vswitchName><policy/></portgrp></AddPortGroup>`;

/** The existing policy is sent back as read, so an edit of the name or the VLAN keeps the security and teaming settings. */
export const updatePortgroupBody = (
  ns: string,
  pgName: string,
  name: string,
  vswitch: string,
  vlanId: number,
  policy?: XmlNode,
): string =>
  `<UpdatePortGroup>${nsRef(ns)}<pgName>${xmlEscape(pgName)}</pgName><portgrp><name>${xmlEscape(name)}</name>` +
  `<vlanId>${vlanId}</vlanId><vswitchName>${xmlEscape(vswitch)}</vswitchName>` +
  `${policy ? serializeNode(policy) : "<policy/>"}</portgrp></UpdatePortGroup>`;

export const removePortgroupBody = (ns: string, pgName: string): string =>
  `<RemovePortGroup>${nsRef(ns)}<pgName>${xmlEscape(pgName)}</pgName></RemovePortGroup>`;

/** Text of the VLAN of a distributed port group (vim25 VmwareDistributedVirtualSwitch*VlanSpec). */
export function vlanText(spec: XmlNode | undefined): string | undefined {
  if (spec === undefined) return undefined;
  const t = spec.attrs.xsiType ?? "";
  if (t.endsWith("TrunkVlanSpec")) {
    const ranges = children(spec, "vlanId").map((r) => {
      const a = num(r, "start");
      const b = num(r, "end");
      return a === b || b === undefined ? `${a}` : `${a}-${b}`;
    });
    return ranges.length > 0 ? `trunk ${ranges.join(", ")}` : "trunk (tous)";
  }
  if (t.endsWith("PvlanSpec")) return `PVLAN ${text(spec, "pvlanId")?.trim() ?? "?"}`;
  const id = num(spec, "vlanId");
  if (id === undefined) return undefined;
  return id === 0 ? "0 (aucun)" : `${id}`;
}

/** Details of a Network or a DistributedVirtualPortgroup: VLAN and switch (distributed), connected VMs. Read from the vim25 docs for the distributed case. */
export async function readDvsInfo(s: VimCaller, ref: string): Promise<DvsInfo> {
  const distributed = ref.startsWith("dvportgroup-");
  const type = distributed ? "DistributedVirtualPortgroup" : "Network";
  const paths = distributed ? ["config.defaultPortConfig", "config.distributedVirtualSwitch", "vm"] : ["vm"];
  const props = await fetchPropNodes(s, type, ref, paths);
  const out: DvsInfo = { distributed, vms: [] };
  if (distributed) {
    const vlan = vlanText(sub(props.get("config.defaultPortConfig"), "vlan"));
    if (vlan !== undefined) out.vlan = vlan;
    // Best effort: an API without the property must not take the VLAN and the VMs down with it.
    try {
      const u = await fetchPropNodes(s, type, ref, ["config.uplink"]);
      if (u.get("config.uplink")?.text.trim() === "true") out.uplink = true;
    } catch {
      // uplink stays unknown
    }
    const sw = props.get("config.distributedVirtualSwitch");
    const swId = sw?.text.trim();
    if (sw && swId && isMoRef(swId)) {
      const swType = sw.attrs.type === "VmwareDistributedVirtualSwitch" ? sw.attrs.type : "DistributedVirtualSwitch";
      const d = await fetchPropNodes(s, swType, swId, ["name", "uuid", "config.maxMtu"]);
      const name = d.get("name")?.text.trim();
      if (name) out.switchName = name;
      const uuid = d.get("uuid")?.text.trim();
      if (uuid) out.switchUuid = uuid;
      const mtu = Number(d.get("config.maxMtu")?.text.trim());
      if (Number.isFinite(mtu) && mtu > 0) out.maxMtu = mtu;
    }
  }
  const vms = refsOf(props.get("vm"));
  const names = await vmNames(s, vms);
  out.vms = vms
    .slice(0, MAX_VMS)
    .map((v) => names.get(v) ?? v)
    .sort((a, b) => a.localeCompare(b));
  return out;
}
