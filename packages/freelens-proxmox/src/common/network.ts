import { isIpv4 } from "./validate";

export interface NetIface {
  iface: string;
  type: string;
  active: boolean;
  autostart: boolean;
  method?: string;
  cidr?: string;
  gateway?: string;
  cidr6?: string;
  gateway6?: string;
  bridgePorts?: string;
  bridgeVlanAware: boolean;
  vlanId?: number;
  vlanRawDevice?: string;
  slaves?: string;
  bondMode?: string;
  mtu?: number;
  comments?: string;
}

export type BondMode =
  | "balance-rr"
  | "active-backup"
  | "balance-xor"
  | "broadcast"
  | "802.3ad"
  | "balance-tlb"
  | "balance-alb";

export interface NetDraft {
  iface: string;
  type: "bridge" | "vlan" | "bond";
  autostart: boolean;
  cidr?: string;
  gateway?: string;
  /** Only with dualStack. */
  cidr6?: string;
  gateway6?: string;
  /**
   * Update only: cidr/gateway are the IPv4 pair and cidr6/gateway6 the IPv6 pair, each stated in full.
   * A pair left out is deleted from the interface, the other pair is never touched.
   */
  dualStack?: boolean;
  bridgePorts?: string;
  bridgeVlanAware?: boolean;
  vlanId?: number;
  vlanRawDevice?: string;
  slaves?: string;
  bondMode?: BondMode;
  mtu?: number;
  comments?: string;
}

/** Update of an existing interface: same fields, and eth is allowed (comments, mtu, autostart, addresses only). */
export type NetUpdateDraft = Omit<NetDraft, "type"> & { type: NetDraft["type"] | "eth" };

const BOND_MODES: readonly string[] = [
  "balance-rr",
  "active-backup",
  "balance-xor",
  "broadcast",
  "802.3ad",
  "balance-tlb",
  "balance-alb",
];
const IFACE = /^[A-Za-z][A-Za-z0-9_.-]{0,14}$/;
const BRIDGE_NAME = /^vmbr\d{1,4}$/;
const BOND_NAME = /^bond\d{1,4}$/;
const VLAN_DOTTED = /^([A-Za-z][A-Za-z0-9_-]{0,9})\.(\d{1,4})$/;
const VLAN_PLAIN = /^vlan\d{1,4}$/;
const COMMENTS_MAX_BYTES = 1024;
const KEYS: readonly string[] = [
  "iface",
  "type",
  "autostart",
  "cidr",
  "gateway",
  "cidr6",
  "gateway6",
  "dualStack",
  "bridgePorts",
  "bridgeVlanAware",
  "vlanId",
  "vlanRawDevice",
  "slaves",
  "bondMode",
  "mtu",
  "comments",
];

const isRecord = (x: unknown): x is Record<string, unknown> => typeof x === "object" && x !== null && !Array.isArray(x);
const num = (v: unknown): number | undefined => {
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && /^\d+$/.test(v)) return Number(v);
  return undefined;
};
const text = (v: unknown): string | undefined => (typeof v === "string" && v !== "" ? v : undefined);
const flag = (v: unknown): boolean => v === 1 || v === true || v === "1";

/** Interfaces of /nodes/{node}/network, sorted by name; entries without a name or a type are dropped. */
export function parseNetwork(raw: unknown): NetIface[] {
  if (!Array.isArray(raw)) return [];
  const out: NetIface[] = [];
  for (const r of raw) {
    if (!isRecord(r)) continue;
    const iface = text(r.iface);
    const type = text(r.type);
    if (iface === undefined || type === undefined) continue;
    const e: NetIface = {
      iface,
      type,
      active: flag(r.active),
      autostart: flag(r.autostart),
      bridgeVlanAware: flag(r.bridge_vlan_aware),
    };
    const set = <
      K extends
        | "method"
        | "cidr"
        | "gateway"
        | "cidr6"
        | "gateway6"
        | "bridgePorts"
        | "vlanRawDevice"
        | "slaves"
        | "bondMode"
        | "comments",
    >(
      k: K,
      v: unknown,
    ) => {
      const s = text(v);
      if (s !== undefined) e[k] = s;
    };
    set("method", r.method);
    set("cidr", r.cidr);
    set("gateway", r.gateway);
    set("cidr6", r.cidr6);
    set("gateway6", r.gateway6);
    set("bridgePorts", r.bridge_ports);
    set("vlanRawDevice", r["vlan-raw-device"]);
    set("slaves", r.slaves);
    set("bondMode", r.bond_mode);
    set("comments", r.comments);
    const vlanId = num(r["vlan-id"]);
    if (vlanId !== undefined) e.vlanId = vlanId;
    const mtu = num(r.mtu);
    if (mtu !== undefined) e.mtu = mtu;
    out.push(e);
  }
  return out.sort((a, b) => a.iface.localeCompare(b.iface));
}

export function isIpv6(s: unknown): s is string {
  if (typeof s !== "string" || !/^[0-9A-Fa-f:]{2,39}$/.test(s) || !s.includes(":")) return false;
  const halves = s.split("::");
  if (halves.length > 2) return false;
  const groups = (h: string) => (h === "" ? [] : h.split(":"));
  const all = halves.flatMap(groups);
  if (!all.every((g) => /^[0-9A-Fa-f]{1,4}$/.test(g))) return false;
  return halves.length === 2 ? all.length <= 7 : all.length === 8;
}

const familyOf = (ip: string): 4 | 6 | null => (isIpv4(ip) ? 4 : isIpv6(ip) ? 6 : null);

/** Address with prefix length, IPv4 (0-32) or IPv6 (0-128); returns its family or null. */
function cidrFamily(s: unknown): 4 | 6 | null {
  if (typeof s !== "string") return null;
  const [ip, len, ...rest] = s.split("/");
  if (rest.length > 0 || ip === undefined || !/^(0|[1-9]\d{0,2})$/.test(len ?? "")) return null;
  const f = familyOf(ip);
  if (f === null) return null;
  return Number(len) <= (f === 4 ? 32 : 128) ? f : null;
}

/** PVE parameters of a draft; address fields go to cidr/gateway for IPv4 and cidr6/gateway6 for IPv6. */
export function netParams(d: NetUpdateDraft): Record<string, string | number> {
  const p: Record<string, string | number> = { autostart: d.autostart ? 1 : 0 };
  const v6 = d.dualStack !== true && d.cidr !== undefined && cidrFamily(d.cidr) === 6;
  if (d.cidr !== undefined) p[v6 ? "cidr6" : "cidr"] = d.cidr;
  if (d.gateway !== undefined) p[v6 ? "gateway6" : "gateway"] = d.gateway;
  if (d.cidr6 !== undefined) p.cidr6 = d.cidr6;
  if (d.gateway6 !== undefined) p.gateway6 = d.gateway6;
  if (d.bridgePorts !== undefined) p.bridge_ports = d.bridgePorts;
  if (d.bridgeVlanAware === true) p.bridge_vlan_aware = 1;
  if (d.vlanId !== undefined) p["vlan-id"] = d.vlanId;
  if (d.vlanRawDevice !== undefined) p["vlan-raw-device"] = d.vlanRawDevice;
  if (d.slaves !== undefined) p.slaves = d.slaves;
  if (d.bondMode !== undefined) p.bond_mode = d.bondMode;
  if (d.mtu !== undefined) p.mtu = d.mtu;
  if (d.comments !== undefined) p.comments = d.comments;
  return p;
}

/** PVE names of the optional fields set on the existing interface that the draft clears. */
export function netDeletes(d: NetUpdateDraft, existing: NetIface): string[] {
  const out: string[] = [];
  if (d.dualStack === true) {
    // Each family is cleared on its own: a field left out deletes that one only.
    if (existing.cidr !== undefined && d.cidr === undefined) out.push("cidr");
    if (existing.gateway !== undefined && d.gateway === undefined) out.push("gateway");
    if (existing.cidr6 !== undefined && d.cidr6 === undefined) out.push("cidr6");
    if (existing.gateway6 !== undefined && d.gateway6 === undefined) out.push("gateway6");
  }
  const v6 = d.cidr !== undefined && cidrFamily(d.cidr) === 6;
  const v4 = d.cidr !== undefined && !v6;
  // An address in one family leaves the other family alone; no address at all clears both.
  if (d.dualStack !== true) {
    if (existing.cidr !== undefined && !v6 && !v4) out.push("cidr");
    if (existing.gateway !== undefined && d.gateway === undefined && !v6) out.push("gateway");
    if (existing.cidr6 !== undefined && !v6 && !v4) out.push("cidr6");
    if (existing.gateway6 !== undefined && d.gateway === undefined && !v4) out.push("gateway6");
  }
  if (existing.bridgePorts !== undefined && d.bridgePorts === undefined) out.push("bridge_ports");
  if (existing.bridgeVlanAware && d.bridgeVlanAware !== true) out.push("bridge_vlan_aware");
  if (existing.bondMode !== undefined && d.bondMode === undefined) out.push("bond_mode");
  if (existing.mtu !== undefined && d.mtu === undefined) out.push("mtu");
  if (existing.comments !== undefined && d.comments === undefined) out.push("comments");
  return out;
}

function checkNames(value: unknown, field: string, known: Set<string>, self: string): string | undefined {
  if (value === undefined || value === "") return undefined;
  if (typeof value !== "string") throw new Error(`${field} invalide`);
  const list = value.split(" ");
  const seen = new Set<string>();
  for (const n of list) {
    if (!IFACE.test(n) || n === self || !known.has(n) || seen.has(n)) throw new Error(`${field} invalide`);
    seen.add(n);
  }
  return value;
}

/**
 * Validates a draft sent by the renderer against the current interface list.
 * Returns a clean copy; every failure is a French error without echoing the input.
 */
export function checkNetDraft(raw: unknown, ifaces: NetIface[], mode: "create" | "update"): NetUpdateDraft {
  if (!isRecord(raw)) throw new Error("interface invalide");
  if (Object.keys(raw).some((k) => !KEYS.includes(k))) throw new Error("champ inconnu");
  const iface = raw.iface;
  if (typeof iface !== "string" || !IFACE.test(iface)) throw new Error("nom d interface invalide");
  const current = ifaces.find((i) => i.iface === iface);
  const type = raw.type;
  if (mode === "create") {
    if (type !== "bridge" && type !== "vlan" && type !== "bond") throw new Error("type d interface invalide");
    if (current !== undefined) throw new Error("interface deja existante");
  } else {
    if (current === undefined) throw new Error("interface inconnue");
    if (!["bridge", "vlan", "bond", "eth"].includes(current.type)) throw new Error("type d interface non modifiable");
    if (type !== current.type) throw new Error("type d interface invalide");
  }
  const t = type as NetUpdateDraft["type"];
  let dotted: RegExpMatchArray | null = null;
  if (mode === "create") {
    if (t === "bridge" && !BRIDGE_NAME.test(iface)) throw new Error("nom de bridge invalide");
    if (t === "bond" && !BOND_NAME.test(iface)) throw new Error("nom de bond invalide");
    if (t === "vlan") {
      dotted = iface.match(VLAN_DOTTED);
      if (dotted === null && !VLAN_PLAIN.test(iface)) throw new Error("nom de vlan invalide");
    }
  } else if (t === "vlan") {
    dotted = iface.match(VLAN_DOTTED);
  }
  if (typeof raw.autostart !== "boolean") throw new Error("autostart invalide");

  const known = new Set(ifaces.map((i) => i.iface));
  const out: NetUpdateDraft = { iface, type: t, autostart: raw.autostart };

  if (raw.dualStack !== undefined && typeof raw.dualStack !== "boolean") throw new Error("option invalide");
  const dual = raw.dualStack === true;
  if (dual && mode !== "update") throw new Error("champ non applicable");
  if (!dual && (raw.cidr6 !== undefined || raw.gateway6 !== undefined)) throw new Error("champ non applicable");
  const fam = raw.cidr === undefined || raw.cidr === "" ? null : cidrFamily(raw.cidr);
  if (raw.cidr !== undefined && raw.cidr !== "") {
    if (fam === null || (dual && fam !== 4)) throw new Error("adresse invalide");
    out.cidr = raw.cidr as string;
  }
  if (raw.gateway !== undefined && raw.gateway !== "") {
    if (typeof raw.gateway !== "string" || out.cidr === undefined || familyOf(raw.gateway) !== fam) {
      throw new Error("passerelle invalide");
    }
    out.gateway = raw.gateway;
  }
  if (dual) {
    out.dualStack = true;
    if (raw.cidr6 !== undefined && raw.cidr6 !== "") {
      if (cidrFamily(raw.cidr6) !== 6) throw new Error("adresse invalide");
      out.cidr6 = raw.cidr6 as string;
    }
    if (raw.gateway6 !== undefined && raw.gateway6 !== "") {
      if (typeof raw.gateway6 !== "string" || out.cidr6 === undefined || familyOf(raw.gateway6) !== 6) {
        throw new Error("passerelle invalide");
      }
      out.gateway6 = raw.gateway6;
    }
  }
  if (raw.mtu !== undefined) {
    if (!Number.isInteger(raw.mtu) || (raw.mtu as number) < 1280 || (raw.mtu as number) > 65520) {
      throw new Error("mtu invalide");
    }
    out.mtu = raw.mtu as number;
  }
  if (raw.comments !== undefined && raw.comments !== "") {
    if (
      typeof raw.comments !== "string" ||
      /[\u0000-\u001F\u007F-\u009F]/.test(raw.comments) ||
      new TextEncoder().encode(raw.comments).length > COMMENTS_MAX_BYTES
    ) {
      throw new Error("commentaire invalide");
    }
    out.comments = raw.comments;
  }

  const only = (fields: string[], ok: boolean) => {
    if (!ok && fields.some((f) => raw[f] !== undefined)) throw new Error("champ non applicable");
  };
  only(["bridgePorts", "bridgeVlanAware"], t === "bridge");
  only(["vlanId", "vlanRawDevice"], t === "vlan");
  only(["slaves", "bondMode"], t === "bond");

  if (t === "bridge") {
    const ports = checkNames(raw.bridgePorts, "ports", known, iface);
    if (ports !== undefined) out.bridgePorts = ports;
    if (raw.bridgeVlanAware !== undefined && typeof raw.bridgeVlanAware !== "boolean") {
      throw new Error("option invalide");
    }
    if (raw.bridgeVlanAware === true) out.bridgeVlanAware = true;
  } else if (t === "vlan") {
    let id = raw.vlanId;
    let dev = raw.vlanRawDevice;
    if (dotted !== null) {
      if ((id !== undefined && id !== Number(dotted[2])) || (dev !== undefined && dev !== dotted[1])) {
        throw new Error("vlan incoherent avec le nom");
      }
      id = Number(dotted[2]);
      dev = dotted[1];
    }
    if (!Number.isInteger(id) || (id as number) < 1 || (id as number) > 4094) throw new Error("vlan-id invalide");
    if (typeof dev !== "string" || !IFACE.test(dev) || dev === iface || !known.has(dev)) {
      throw new Error("peripherique du vlan invalide");
    }
    out.vlanId = id as number;
    out.vlanRawDevice = dev;
  } else if (t === "bond") {
    const slaves = checkNames(raw.slaves, "slaves", known, iface);
    if (slaves === undefined) throw new Error("slaves invalide");
    out.slaves = slaves;
    if (raw.bondMode !== undefined) {
      if (typeof raw.bondMode !== "string" || !BOND_MODES.includes(raw.bondMode))
        throw new Error("mode de bond invalide");
      out.bondMode = raw.bondMode as BondMode;
    }
  }
  return out;
}

/** Interface that may be deleted: a bridge, vlan or bond that exists. */
export function checkNetDelete(iface: unknown, ifaces: NetIface[]): string {
  const cur = typeof iface === "string" ? ifaces.find((i) => i.iface === iface) : undefined;
  if (cur === undefined) throw new Error("interface inconnue");
  if (!["bridge", "vlan", "bond"].includes(cur.type)) throw new Error("type d interface non supprimable");
  return cur.iface;
}
