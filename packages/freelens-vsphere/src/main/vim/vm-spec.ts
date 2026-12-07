import { moRefType } from "../../common/inventory";
import { isIsoPath, isMoRef } from "../../common/validate";
import { child, children, text, xmlEscape } from "../../common/xml";
import { fetchPropNodes, fetchProps } from "./props";

import type { VmCdrom, VmChange, VmDisk, VmHardware, VmNic, VmNicNetwork, VmQuestion } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimCaller } from "./inventory";

/** Hardware of a VM as read in vCenter, devices kept as parsed nodes so edits can send the full device back. */
export interface VmState {
  poweredOn: boolean;
  template: boolean;
  numCPU: number;
  coresPerSocket: number;
  memoryMB: number;
  cpuHotAdd: boolean;
  memoryHotAdd: boolean;
  devices: XmlNode[];
  /** runtime.question, when the VM waits for an answer. */
  question?: VmQuestion;
}

/** A network resolved in vCenter and checked visible to the host of the VM. */
export type NetworkTarget =
  | { kind: "standard"; ref: string; name: string }
  | { kind: "dvs"; ref: string; name: string; switchUuid: string; portgroupKey: string };

const SCSI_CONTROLLERS = new Set([
  "ParaVirtualSCSIController",
  "VirtualLsiLogicController",
  "VirtualLsiLogicSASController",
  "VirtualBusLogicController",
]);
const NIC_TYPES = new Set([
  "VirtualE1000",
  "VirtualE1000e",
  "VirtualVmxnet",
  "VirtualVmxnet2",
  "VirtualVmxnet3",
  "VirtualVmxnet3Vrdma",
  "VirtualPCNet32",
  "VirtualSriovEthernetCard",
]);
const MAX_NICS = 10;
const MIN_DISK_GB = 1;
const MAX_DISK_GB = 16384;
const KB_PER_GB = 1048576;
const MAX_CPU = 128;
const MIN_MEMORY_MB = 128;
const MAX_MEMORY_MB = 1048576;
const SCSI_RESERVED_UNIT = 7;
const SCSI_MAX_UNIT = 15;
const MAX_KEY = 2147483647;

/** Bounds shared with the creation of a VM. */
export const VM_LIMITS = {
  maxCpu: MAX_CPU,
  minMemoryMB: MIN_MEMORY_MB,
  maxMemoryMB: MAX_MEMORY_MB,
  minDiskGB: MIN_DISK_GB,
  maxDiskGB: MAX_DISK_GB,
} as const;

const STATE_PROPS = [
  "runtime.powerState",
  "config.template",
  "config.hardware.numCPU",
  "config.hardware.numCoresPerSocket",
  "config.hardware.memoryMB",
  "config.cpuHotAddEnabled",
  "config.memoryHotAddEnabled",
  "config.hardware.device",
  "runtime.question",
];

const xsiOf = (d: XmlNode): string => d.attrs.xsiType ?? "";
const int = (n: XmlNode, name: string): number => Number.parseInt(text(n, name) ?? "", 10);
const isTrue = (n: XmlNode | undefined, name: string): boolean => (n ? text(n, name)?.trim() === "true" : false);

function questionOf(n: XmlNode | undefined): VmQuestion | undefined {
  if (!n) return undefined;
  const id = text(n, "id")?.trim();
  if (!id) return undefined;
  const choices = children(child(n, "choice") ?? n, "choiceInfo").map((c) => (text(c, "label") ?? "").trim());
  return { id, text: (text(n, "text") ?? "").trim(), choices: choices.filter((c) => c !== "") };
}

/** Reads CPU, memory, hot-add flags, power state and the device list of a VM. */
export async function readVmState(s: VimCaller, vmId: string): Promise<VmState> {
  const p = await fetchPropNodes(s, "VirtualMachine", vmId, STATE_PROPS);
  const t = (k: string): string => p.get(k)?.text.trim() ?? "";
  const numCPU = Number.parseInt(t("config.hardware.numCPU"), 10);
  const memoryMB = Number.parseInt(t("config.hardware.memoryMB"), 10);
  if (!Number.isFinite(numCPU) || !Number.isFinite(memoryMB)) throw new Error("materiel de la VM illisible");
  const question = questionOf(p.get("runtime.question"));
  return {
    poweredOn: t("runtime.powerState") === "poweredOn",
    template: t("config.template") === "true",
    numCPU,
    // 0 means assigned automatically (vSphere 8, vmx-20 and later), kept as is.
    coresPerSocket: Math.max(0, Number.parseInt(t("config.hardware.numCoresPerSocket"), 10) || 0),
    memoryMB,
    cpuHotAdd: t("config.cpuHotAddEnabled") === "true",
    memoryHotAdd: t("config.memoryHotAddEnabled") === "true",
    devices: p.get("config.hardware.device")?.children ?? [],
    ...(question ? { question } : {}),
  };
}

const hasParent = (disk: XmlNode): boolean => child(child(disk, "backing") ?? disk, "parent") !== undefined;
const labelOf = (d: XmlNode): string => text(child(d, "deviceInfo") ?? d, "label") ?? "";

function nicNetworkOf(d: XmlNode): VmNicNetwork {
  const b = child(d, "backing");
  if (b && xsiOf(b) === "VirtualEthernetCardDistributedVirtualPortBackingInfo") {
    const key = text(child(b, "port") ?? b, "portgroupKey")?.trim() ?? "";
    return { kind: "dvs", ref: key, name: key };
  }
  return { kind: "standard", ref: text(b ?? d, "network")?.trim() ?? "", name: text(b ?? d, "deviceName") ?? "" };
}

/** Pure parse of the measured hardware shape (config.hardware.device) into the editable view. */
export function hardwareOf(st: VmState): VmHardware {
  const disks: VmDisk[] = [];
  const nics: VmNic[] = [];
  const cdroms: VmCdrom[] = [];
  for (const d of st.devices) {
    const type = xsiOf(d);
    const key = int(d, "key");
    if (!Number.isFinite(key)) continue;
    if (type === "VirtualDisk") {
      disks.push({
        key,
        label: labelOf(d),
        capacityKB: int(d, "capacityInKB"),
        fileName: text(child(d, "backing") ?? d, "fileName") ?? "",
        controllerKey: int(d, "controllerKey"),
        unitNumber: int(d, "unitNumber"),
        hasSnapshots: hasParent(d),
      });
    } else if (NIC_TYPES.has(type)) {
      nics.push({
        key,
        label: labelOf(d),
        network: nicNetworkOf(d),
        connected: isTrue(child(d, "connectable"), "connected"),
      });
    } else if (type === "VirtualCdrom") {
      const b = child(d, "backing");
      const iso = b && xsiOf(b) === "VirtualCdromIsoBackingInfo" ? text(b, "fileName") : undefined;
      cdroms.push({
        key,
        label: labelOf(d),
        ...(iso ? { iso } : {}),
        connected: isTrue(child(d, "connectable"), "connected"),
      });
    }
  }
  return {
    poweredOn: st.poweredOn,
    template: st.template,
    numCPU: st.numCPU,
    coresPerSocket: st.coresPerSocket,
    memoryMB: st.memoryMB,
    cpuHotAdd: st.cpuHotAdd,
    memoryHotAdd: st.memoryHotAdd,
    disks,
    nics,
    cdroms,
    ...(st.question ? { question: st.question } : {}),
  };
}

/** Hardware of a VM for the editor; names of distributed portgroups are looked up when the key is a MoRef. */
export async function readVmHardware(s: VimCaller, vmId: string): Promise<VmHardware> {
  const hw = hardwareOf(await readVmState(s, vmId));
  for (const n of hw.nics) {
    if (
      n.network.kind !== "dvs" ||
      !isMoRef(n.network.ref) ||
      moRefType(n.network.ref) !== "DistributedVirtualPortgroup"
    ) {
      continue;
    }
    try {
      const name = (await fetchProps(s, "DistributedVirtualPortgroup", n.network.ref, ["name"])).get("name");
      if (name) n.network.name = name;
    } catch {
      // The key stays as the displayed name.
    }
  }
  return hw;
}

/** Strict validation of what the renderer sends: unknown kind, extra or mistyped fields are refused. */
export function parseVmChange(raw: unknown): VmChange {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw new Error("modification invalide");
  const o = raw as Record<string, unknown>;
  const shape = (fields: Record<string, "int" | "bool" | "moref" | "string">): void => {
    const names = Object.keys(o);
    if (names.length !== Object.keys(fields).length + 1) throw new Error("modification invalide, champs inattendus");
    for (const [k, t] of Object.entries(fields)) {
      const v = o[k];
      const ok =
        (t === "int" && typeof v === "number" && Number.isInteger(v)) ||
        (t === "bool" && typeof v === "boolean") ||
        (t === "moref" && isMoRef(v)) ||
        (t === "string" && typeof v === "string");
      if (!ok) throw new Error(`modification invalide, champ ${k}`);
    }
  };
  const key = (): number => {
    const k = o.key as number;
    if (k < 1 || k > MAX_KEY) throw new Error("cle de peripherique invalide");
    return k;
  };
  const range = (name: string, v: unknown, min: number, max: number): number => {
    const n = v as number;
    if (n < min || n > max) throw new Error(`${name} hors limites ${min} a ${max}`);
    return n;
  };
  switch (o.kind) {
    case "cpu":
      shape({ numCPU: "int", coresPerSocket: "int" });
      range("nombre de CPU", o.numCPU, 1, MAX_CPU);
      range("coeurs par socket", o.coresPerSocket, 0, MAX_CPU);
      if ((o.coresPerSocket as number) > 0 && (o.numCPU as number) % (o.coresPerSocket as number) !== 0) {
        throw new Error("les coeurs par socket doivent diviser le nombre de CPU");
      }
      return { kind: "cpu", numCPU: o.numCPU as number, coresPerSocket: o.coresPerSocket as number };
    case "memory":
      shape({ memoryMB: "int" });
      range("memoire en Mio", o.memoryMB, MIN_MEMORY_MB, MAX_MEMORY_MB);
      if ((o.memoryMB as number) % 4 !== 0) throw new Error("la memoire doit etre un multiple de 4 Mio");
      return { kind: "memory", memoryMB: o.memoryMB as number };
    case "diskGrow":
      shape({ key: "int", capacityGB: "int" });
      return {
        kind: "diskGrow",
        key: key(),
        capacityGB: range("taille en Gio", o.capacityGB, MIN_DISK_GB, MAX_DISK_GB),
      };
    case "diskAdd":
      shape({ capacityGB: "int" });
      return { kind: "diskAdd", capacityGB: range("taille en Gio", o.capacityGB, MIN_DISK_GB, MAX_DISK_GB) };
    case "diskRemove":
      shape({ key: "int", deleteFile: "bool" });
      return { kind: "diskRemove", key: key(), deleteFile: o.deleteFile as boolean };
    case "nicAdd":
      shape({ network: "moref" });
      return { kind: "nicAdd", network: networkRefOf(o.network) };
    case "nicNetwork":
      shape({ key: "int", network: "moref" });
      return { kind: "nicNetwork", key: key(), network: networkRefOf(o.network) };
    case "nicRemove":
      shape({ key: "int" });
      return { kind: "nicRemove", key: key() };
    case "cdIso": {
      shape({ key: "int", iso: "string" });
      const iso = o.iso as string;
      if (!isIsoPath(iso)) {
        throw new Error("chemin ISO invalide, attendu [datastore] chemin.iso");
      }
      return { kind: "cdIso", key: key(), iso };
    }
    case "cdEject":
      shape({ key: "int" });
      return { kind: "cdEject", key: key() };
    default:
      throw new Error("type de modification inconnu");
  }
}

function networkRefOf(v: unknown): string {
  const t = isMoRef(v) ? moRefType(v) : undefined;
  if (!isMoRef(v) || (t !== "Network" && t !== "DistributedVirtualPortgroup")) throw new Error("reseau invalide");
  return v;
}

/** Network by MoRef, resolved in vCenter and refused unless the host of the VM sees it; the renderer never gives names or uuids. */
export async function resolveNetwork(s: VimCaller, vmId: string, ref: string): Promise<NetworkTarget> {
  const host = (await fetchProps(s, "VirtualMachine", vmId, ["runtime.host"])).get("runtime.host");
  if (!host || !isMoRef(host) || moRefType(host) !== "HostSystem") throw new Error("hote de la VM introuvable");
  return resolveNetworkOnHost(s, host, ref);
}

/** Network by MoRef, resolved in vCenter and refused unless that host sees it. */
export async function resolveNetworkOnHost(s: VimCaller, host: string, ref: string): Promise<NetworkTarget> {
  const type = moRefType(ref);
  const visible = (await fetchPropNodes(s, "HostSystem", host, ["network"])).get("network");
  if (!visible || !children(visible, "ManagedObjectReference").some((m) => m.text.trim() === ref)) {
    throw new Error("reseau non visible depuis l hote de la VM");
  }
  if (type === "Network") {
    const name = (await fetchProps(s, "Network", ref, ["name"])).get("name");
    if (!name) throw new Error("reseau introuvable");
    return { kind: "standard", ref, name };
  }
  const pg = await fetchPropNodes(s, "DistributedVirtualPortgroup", ref, [
    "name",
    "key",
    "config.distributedVirtualSwitch",
  ]);
  const name = pg.get("name")?.text.trim();
  const portgroupKey = pg.get("key")?.text.trim();
  const swNode = pg.get("config.distributedVirtualSwitch");
  const sw = swNode?.text.trim();
  if (!name || !portgroupKey || !sw || !isMoRef(sw)) throw new Error("portgroup distribue introuvable");
  // The switch class (DistributedVirtualSwitch or VmwareDistributedVirtualSwitch) comes from the MoRef itself.
  const swType = swNode?.attrs.type;
  if (!swType || !/^[A-Za-z]+$/.test(swType)) throw new Error("switch distribue introuvable");
  const switchUuid = (await fetchProps(s, swType, sw, ["uuid"])).get("uuid");
  if (!switchUuid) throw new Error("switch distribue introuvable");
  return { kind: "dvs", ref, name, switchUuid, portgroupKey };
}

/** Serialises a parsed device back to XML, attributes (xsi:type, MoRef type) kept. */
function ser(n: XmlNode): string {
  const attrs = Object.entries(n.attrs)
    .map(([k, v]) => ` ${k === "xsiType" ? "xsi:type" : k}="${xmlEscape(v)}"`)
    .join("");
  const body = n.children.length > 0 ? n.children.map(ser).join("") : xmlEscape(n.text);
  return `<${n.name}${attrs}>${body}</${n.name}>`;
}

const leaf = (name: string, value: string): XmlNode => ({ name, attrs: {}, children: [], text: value });
const clone = (n: XmlNode): XmlNode => ({ ...n, attrs: { ...n.attrs }, children: n.children.map(clone) });
/** Copy of a device read from the array, as the `device` element of a deviceChange. */
const asDevice = (n: XmlNode): XmlNode => ({ ...clone(n), name: "device" });

/** Replaces the text of a direct child, or appends it when absent. */
function setLeaf(n: XmlNode, name: string, value: string): void {
  const c = child(n, name);
  if (c) c.text = value;
  else n.children.push(leaf(name, value));
}
/** Replaces a direct child at the same position (element order matters in vim25), or inserts it after `after`. */
function setChild(n: XmlNode, repl: XmlNode, after: string): void {
  const i = n.children.findIndex((c) => c.name === repl.name);
  if (i >= 0) {
    n.children[i] = repl;
    return;
  }
  const a = n.children.findIndex((c) => c.name === after);
  n.children.splice(a >= 0 ? a + 1 : 0, 0, repl);
}

const deviceChange = (op: "add" | "edit" | "remove", device: string, fileOp?: "create" | "destroy"): string =>
  `<deviceChange><operation>${op}</operation>${fileOp ? `<fileOperation>${fileOp}</fileOperation>` : ""}${device}</deviceChange>`;

/** Device of that VM by key and expected class; a key that is not in the VM, or of another class, is refused. */
function deviceOf(st: VmState, key: number, kind: "disk" | "nic" | "cdrom"): XmlNode {
  const d = st.devices.find((x) => int(x, "key") === key);
  const type = d ? xsiOf(d) : "";
  const ok =
    kind === "disk" ? type === "VirtualDisk" : kind === "cdrom" ? type === "VirtualCdrom" : NIC_TYPES.has(type);
  if (!d || !ok) throw new Error("peripherique introuvable sur cette VM");
  return d;
}

/** Controller and unit for a new disk: first SCSI controller with a free unit, never unit 7. */
function freeScsiSlot(st: VmState): { controllerKey: number; unitNumber: number } {
  const controllers = st.devices.filter((d) => SCSI_CONTROLLERS.has(xsiOf(d)));
  if (controllers.length === 0) throw new Error("aucun controleur SCSI sur la VM");
  for (const c of controllers) {
    const ck = int(c, "key");
    const used = new Set<number>([SCSI_RESERVED_UNIT]);
    const own = int(c, "scsiCtlrUnitNumber");
    if (Number.isFinite(own)) used.add(own);
    for (const d of st.devices) if (int(d, "controllerKey") === ck) used.add(int(d, "unitNumber"));
    for (let u = 0; u <= SCSI_MAX_UNIT; u++) if (!used.has(u)) return { controllerKey: ck, unitNumber: u };
  }
  throw new Error("controleur SCSI plein, aucune unite libre");
}

const backingOf = (net: NetworkTarget): XmlNode => {
  const tag = (name: string, value: string, attrs: Record<string, string> = {}): XmlNode => ({
    name,
    attrs,
    children: [],
    text: value,
  });
  if (net.kind === "standard") {
    return {
      name: "backing",
      attrs: { xsiType: "VirtualEthernetCardNetworkBackingInfo" },
      children: [tag("deviceName", net.name), tag("network", net.ref, { type: "Network" })],
      text: "",
    };
  }
  return {
    name: "backing",
    attrs: { xsiType: "VirtualEthernetCardDistributedVirtualPortBackingInfo" },
    children: [
      {
        name: "port",
        attrs: {},
        children: [tag("switchUuid", net.switchUuid), tag("portgroupKey", net.portgroupKey)],
        text: "",
      },
    ],
    text: "",
  };
};

function requireHotAdd(st: VmState, what: string, hotAdd: boolean, reduces: boolean): void {
  if (!st.poweredOn) return;
  if (!hotAdd) throw new Error(`${what} : ajout a chaud non active, eteindre la VM d abord`);
  if (reduces) throw new Error(`${what} : reduction impossible VM allumee`);
}

/**
 * Body of the VirtualMachineConfigSpec for one change, from the current state of the VM. Throws, before any call to
 * vCenter, when the change is refused (shrink, full controller, device of another VM, hot-add missing).
 */
export function buildReconfigSpec(st: VmState, change: VmChange, net?: NetworkTarget): string {
  if (st.template) throw new Error("la VM est un modele, la convertir en VM d abord");
  switch (change.kind) {
    case "cpu": {
      if (st.poweredOn) {
        requireHotAdd(st, "CPU", st.cpuHotAdd, change.numCPU < st.numCPU);
        if (change.coresPerSocket !== st.coresPerSocket) {
          throw new Error("CPU : coeurs par socket non modifiables VM allumee");
        }
      }
      // numCoresPerSocket is sent only when it changes: vCenter may refuse the field on a running VM.
      return (
        `<numCPUs>${change.numCPU}</numCPUs>` +
        (change.coresPerSocket === st.coresPerSocket
          ? ""
          : `<numCoresPerSocket>${change.coresPerSocket}</numCoresPerSocket>`)
      );
    }
    case "memory":
      requireHotAdd(st, "memoire", st.memoryHotAdd, change.memoryMB < st.memoryMB);
      return `<memoryMB>${change.memoryMB}</memoryMB>`;
    case "diskGrow": {
      const disk = asDevice(deviceOf(st, change.key, "disk"));
      if (hasParent(disk)) {
        throw new Error("disque avec snapshots : agrandissement impossible, supprimer les snapshots d abord");
      }
      const kb = change.capacityGB * KB_PER_GB;
      if (kb <= int(disk, "capacityInKB")) throw new Error("la nouvelle taille doit depasser la taille actuelle");
      setLeaf(disk, "capacityInKB", String(kb));
      if (child(disk, "capacityInBytes")) setLeaf(disk, "capacityInBytes", String(kb * 1024));
      return deviceChange("edit", ser(disk));
    }
    case "diskAdd": {
      const { controllerKey, unitNumber } = freeScsiSlot(st);
      const dev =
        `<device xsi:type="VirtualDisk"><key>-1</key>` +
        `<backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName></fileName><diskMode>persistent</diskMode>` +
        `<thinProvisioned>true</thinProvisioned></backing>` +
        `<controllerKey>${controllerKey}</controllerKey><unitNumber>${unitNumber}</unitNumber>` +
        `<capacityInKB>${change.capacityGB * KB_PER_GB}</capacityInKB></device>`;
      return deviceChange("add", dev, "create");
    }
    case "diskRemove":
      return deviceChange(
        "remove",
        ser(asDevice(deviceOf(st, change.key, "disk"))),
        change.deleteFile ? "destroy" : undefined,
      );
    case "nicAdd": {
      if (!net) throw new Error("reseau non resolu");
      if (st.devices.filter((d) => NIC_TYPES.has(xsiOf(d))).length >= MAX_NICS) {
        throw new Error("nombre maximal de cartes reseau atteint");
      }
      const dev =
        `<device xsi:type="VirtualVmxnet3"><key>-1</key>${ser(backingOf(net))}` +
        `<connectable><startConnected>true</startConnected><allowGuestControl>true</allowGuestControl>` +
        `<connected>${st.poweredOn}</connected></connectable>` +
        `<addressType>generated</addressType><wakeOnLanEnabled>true</wakeOnLanEnabled></device>`;
      return deviceChange("add", dev);
    }
    case "nicNetwork": {
      if (!net) throw new Error("reseau non resolu");
      const nic = asDevice(deviceOf(st, change.key, "nic"));
      setChild(nic, backingOf(net), "deviceInfo");
      return deviceChange("edit", ser(nic));
    }
    case "nicRemove":
      return deviceChange("remove", ser(asDevice(deviceOf(st, change.key, "nic"))));
    case "cdIso": {
      const cd = asDevice(deviceOf(st, change.key, "cdrom"));
      setChild(
        cd,
        {
          name: "backing",
          attrs: { xsiType: "VirtualCdromIsoBackingInfo" },
          children: [leaf("fileName", change.iso)],
          text: "",
        },
        "deviceInfo",
      );
      const con = child(cd, "connectable") ?? { name: "connectable", attrs: {}, children: [], text: "" };
      setLeaf(con, "startConnected", "true");
      setLeaf(con, "connected", String(st.poweredOn));
      setChild(cd, con, "backing");
      return deviceChange("edit", ser(cd));
    }
    case "cdEject": {
      const cd = asDevice(deviceOf(st, change.key, "cdrom"));
      setChild(
        cd,
        {
          name: "backing",
          attrs: { xsiType: "VirtualCdromRemotePassthroughBackingInfo" },
          children: [leaf("deviceName", ""), leaf("exclusive", "false")],
          text: "",
        },
        "deviceInfo",
      );
      const con = child(cd, "connectable") ?? { name: "connectable", attrs: {}, children: [], text: "" };
      setLeaf(con, "startConnected", "false");
      setLeaf(con, "connected", "false");
      setChild(cd, con, "backing");
      return deviceChange("edit", ser(cd));
    }
  }
}

export type ScsiType = "ParaVirtualSCSIController" | "VirtualLsiLogicSASController" | "VirtualLsiLogicController";
export type NicType = "VirtualVmxnet3" | "VirtualE1000e" | "VirtualE1000";
export interface GuestDevices {
  scsi: ScsiType;
  nic: NicType;
}
const SUPPORTED_SCSI: ReadonlySet<string> = new Set([
  "ParaVirtualSCSIController",
  "VirtualLsiLogicSASController",
  "VirtualLsiLogicController",
]);
const SUPPORTED_NIC: ReadonlySet<string> = new Set(["VirtualVmxnet3", "VirtualE1000e", "VirtualE1000"]);
const PV: GuestDevices = { scsi: "ParaVirtualSCSIController", nic: "VirtualVmxnet3" };
const LEGACY: GuestDevices = { scsi: "VirtualLsiLogicSASController", nic: "VirtualE1000e" };

/** Recommendations measured on vCenter 8 (QueryConfigOption), used when the descriptor is missing or unsupported. */
export const FALLBACK_GUEST_DEVICES: Readonly<Record<string, GuestDevices>> = {
  windows2022srvNext_64Guest: PV,
  windows2019srvNext_64Guest: PV,
  windows2019srv_64Guest: LEGACY,
  windows9_64Guest: LEGACY,
  rhel9_64Guest: PV,
  rhel8_64Guest: PV,
  centos9_64Guest: PV,
  ubuntu64Guest: PV,
  other5xLinux64Guest: PV,
  debian12_64Guest: PV,
  debian11_64Guest: PV,
  otherGuest64: { scsi: "VirtualLsiLogicController", nic: "VirtualE1000e" },
};

/** Controller and NIC for a guest: the vCenter recommendation when supported, else the measured table, else PVSCSI and vmxnet3. */
export function guestDevicesOf(
  guestId: string,
  recommended?: Partial<GuestDevices> | Record<string, string>,
): GuestDevices {
  const fb = FALLBACK_GUEST_DEVICES[guestId] ?? PV;
  const scsi = recommended?.scsi;
  const nic = recommended?.nic;
  return {
    scsi: scsi && SUPPORTED_SCSI.has(scsi) ? (scsi as ScsiType) : fb.scsi,
    nic: nic && SUPPORTED_NIC.has(nic) ? (nic as NicType) : fb.nic,
  };
}

/** Recommended devices per guest id from the guestOSDescriptor list of a QueryConfigOption response. */
export function parseGuestDescriptors(resp: XmlNode): Map<string, Partial<GuestDevices>> {
  const out = new Map<string, Partial<GuestDevices>>();
  for (const d of children(child(resp, "returnval") ?? resp, "guestOSDescriptor")) {
    const id = text(d, "id")?.trim();
    if (!id) continue;
    const scsi = text(d, "recommendedSCSIController")?.trim();
    const nic = text(d, "recommendedEthernetCard")?.trim();
    out.set(id, {
      ...(scsi && SUPPORTED_SCSI.has(scsi) && { scsi: scsi as ScsiType }),
      ...(nic && SUPPORTED_NIC.has(nic) && { nic: nic as NicType }),
    });
  }
  return out;
}

export interface CreateSpecInput {
  name: string;
  guestId: string;
  datastoreName: string;
  cpus: number;
  coresPerSocket: number;
  memoryMB: number;
  diskGB: number;
  iso?: string;
  net?: NetworkTarget;
  /** Controller and NIC recommended for the guest; defaults to the measured table. */
  devices?: Partial<GuestDevices>;
}

/**
 * Body of the VirtualMachineConfigSpec of CreateVM_Task, children in WSDL order: name, guestId, files, CPU, memory,
 * devices. Temporary keys are negative: SCSI controller (recommended for the guest, PVSCSI by default) -100 with the thin disk -101 on unit 0, AHCI controller -102
 * with the CD -103 (ISO or remote passthrough), optional NIC (recommended for the guest) -104.
 */
export function buildCreateSpec(i: CreateSpecInput): string {
  const cdBacking = i.iso
    ? `<backing xsi:type="VirtualCdromIsoBackingInfo"><fileName>${xmlEscape(i.iso)}</fileName></backing>`
    : `<backing xsi:type="VirtualCdromRemotePassthroughBackingInfo"><deviceName></deviceName><exclusive>false</exclusive></backing>`;
  const { scsi, nic } = guestDevicesOf(i.guestId, i.devices);
  const devices = [
    deviceChange(
      "add",
      `<device xsi:type="${scsi}"><key>-100</key><busNumber>0</busNumber><sharedBus>noSharing</sharedBus></device>`,
    ),
    deviceChange(
      "add",
      `<device xsi:type="VirtualDisk"><key>-101</key>` +
        `<backing xsi:type="VirtualDiskFlatVer2BackingInfo"><fileName></fileName><diskMode>persistent</diskMode>` +
        `<thinProvisioned>true</thinProvisioned></backing>` +
        `<controllerKey>-100</controllerKey><unitNumber>0</unitNumber>` +
        `<capacityInKB>${i.diskGB * KB_PER_GB}</capacityInKB></device>`,
      "create",
    ),
    deviceChange("add", `<device xsi:type="VirtualAHCIController"><key>-102</key><busNumber>0</busNumber></device>`),
    deviceChange(
      "add",
      `<device xsi:type="VirtualCdrom"><key>-103</key>${cdBacking}` +
        `<connectable><startConnected>${i.iso !== undefined}</startConnected><allowGuestControl>true</allowGuestControl>` +
        `<connected>false</connected></connectable><controllerKey>-102</controllerKey><unitNumber>0</unitNumber></device>`,
    ),
  ];
  if (i.net) {
    devices.push(
      deviceChange(
        "add",
        `<device xsi:type="${nic}"><key>-104</key>${ser(backingOf(i.net))}` +
          `<connectable><startConnected>true</startConnected><allowGuestControl>true</allowGuestControl>` +
          `<connected>false</connected></connectable>` +
          `<addressType>generated</addressType><wakeOnLanEnabled>true</wakeOnLanEnabled></device>`,
      ),
    );
  }
  return (
    `<name>${xmlEscape(i.name)}</name><guestId>${xmlEscape(i.guestId)}</guestId>` +
    `<files><vmPathName>[${xmlEscape(i.datastoreName)}]</vmPathName></files>` +
    `<numCPUs>${i.cpus}</numCPUs><numCoresPerSocket>${i.coresPerSocket}</numCoresPerSocket>` +
    `<memoryMB>${i.memoryMB}</memoryMB>${devices.join("")}`
  );
}
