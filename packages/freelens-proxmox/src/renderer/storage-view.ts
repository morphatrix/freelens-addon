import type { NetIface } from "../common/network";
import type { StorageItem } from "../common/storage-content";

const GROUPS: { content: string; label: string }[] = [
  { content: "iso", label: "ISO" },
  { content: "vztmpl", label: "Templates CT" },
  { content: "images", label: "Disques" },
  { content: "rootdir", label: "Volumes CT" },
  { content: "backup", label: "Sauvegardes" },
  { content: "snippets", label: "Snippets" },
  { content: "import", label: "Import" },
];

export interface ContentGroup {
  content: string;
  label: string;
  items: StorageItem[];
}

/** Items grouped by content kind in a fixed order; empty groups are dropped, unknown kinds come last. */
export function groupContent(items: StorageItem[]): ContentGroup[] {
  const out: ContentGroup[] = [];
  const known = new Set(GROUPS.map((g) => g.content));
  for (const g of GROUPS) {
    const list = items.filter((i) => i.content === g.content);
    if (list.length > 0) out.push({ ...g, items: list });
  }
  const other = [...new Set(items.filter((i) => !known.has(i.content)).map((i) => i.content))].sort();
  for (const content of other) out.push({ content, label: content, items: items.filter((i) => i.content === content) });
  return out;
}

/** Why a volume cannot be deleted, or null when it can. */
export function deleteBlocker(item: StorageItem, vmids: Set<number>): string | null {
  if (item.protected) return "Protégé";
  if ((item.content === "images" || item.content === "rootdir") && item.vmid !== undefined && vmids.has(item.vmid)) {
    return `Disque de l’invité ${item.vmid}`;
  }
  if (item.usedBy !== undefined && item.usedBy.length > 0) return `Utilisé par ${item.usedBy.join(", ")}`;
  if (item.usedUnknown === true) return "Utilisation inconnue";
  return null;
}

/** A volume may be deleted unless it is protected, a disk of an existing guest, or in use by a guest. */
export const deletable = (item: StorageItem, vmids: Set<number>): boolean => deleteBlocker(item, vmids) === null;

/** Content kind to download to, from the file name and mime type; the only kind the storage has wins. */
export function pickDownloadKind(
  filename: string | undefined,
  mimetype: string | undefined,
  kinds: ("iso" | "vztmpl")[],
): "iso" | "vztmpl" | undefined {
  if (kinds.length === 1) return kinds[0];
  const name = (filename ?? "").toLowerCase();
  const guess =
    /\.(iso|img)$/.test(name) || (mimetype ?? "").toLowerCase().includes("iso9660")
      ? "iso"
      : /\.tar\.(gz|xz|zst)$/.test(name)
        ? "vztmpl"
        : undefined;
  return guess !== undefined && kinds.includes(guess) ? guess : undefined;
}

const IPV4 = /^\d{1,3}(\.\d{1,3}){3}$/;

/**
 * Canonical form of an IP for comparison: IPv4 as is, IPv6 expanded to 8 lowercase groups without leading zeros.
 * A CIDR suffix, brackets, a port after brackets and a zone id are dropped. Anything else gives undefined.
 */
export function canonicalIp(raw: string | undefined): string | undefined {
  if (raw === undefined) return undefined;
  let s = raw.trim();
  const br = s.match(/^\[([^\]]*)\](?::\d+)?(?:\/\d+)?$/);
  if (br?.[1] !== undefined) s = br[1];
  s = (s.split("/")[0] ?? "").split("%")[0] ?? "";
  if (IPV4.test(s)) return s.split(".").every((o) => Number(o) <= 255) ? s : undefined;
  if (!s.includes(":") || !/^[0-9A-Fa-f:.]+$/.test(s)) return undefined;
  const halves = s.toLowerCase().split("::");
  if (halves.length > 2) return undefined;
  const groups = (h: string): string[] | undefined => {
    if (h === "") return [];
    const parts = h.split(":");
    const last = parts[parts.length - 1] ?? "";
    if (last.includes(".")) {
      if (!IPV4.test(last)) return undefined;
      const o = last.split(".").map(Number);
      if (o.some((n) => n > 255)) return undefined;
      parts.splice(
        parts.length - 1,
        1,
        ((o[0] ?? 0) * 256 + (o[1] ?? 0)).toString(16),
        ((o[2] ?? 0) * 256 + (o[3] ?? 0)).toString(16),
      );
    }
    return parts.every((g) => /^[0-9a-f]{1,4}$/.test(g)) ? parts.map((g) => g.replace(/^0+(?=.)/, "")) : undefined;
  };
  const head = groups(halves[0] ?? "");
  const tail = halves.length === 2 ? groups(halves[1] ?? "") : [];
  if (head === undefined || tail === undefined) return undefined;
  let all: string[];
  if (halves.length === 2) {
    const fill = 8 - head.length - tail.length;
    if (fill < 1) return undefined;
    all = [...head, ...Array<string>(fill).fill("0"), ...tail];
  } else all = head;
  return all.length === 8 ? all.join(":") : undefined;
}

const below = (i: NetIface): string[] => [
  ...(i.bridgePorts?.split(/\s+/) ?? []),
  ...(i.slaves?.split(/\s+/) ?? []),
  ...(i.vlanRawDevice !== undefined ? [i.vlanRawDevice] : []),
];

/** Names of the interface and of everything under it (bridge ports, bond slaves, vlan raw device). */
function tree(byName: Map<string, NetIface>, top: string): Set<string> {
  const seen = new Set<string>();
  const walk = (name: string) => {
    if (seen.has(name)) return;
    seen.add(name);
    const i = byName.get(name);
    if (i !== undefined) below(i).forEach(walk);
  };
  walk(top);
  return seen;
}

/** Interfaces that carry one of the host IPs. */
function carriers(ifaces: NetIface[], hostIps: string[]): NetIface[] {
  const ips = new Set(hostIps.map(canonicalIp).filter((x): x is string => x !== undefined));
  return ifaces.filter((c) =>
    [c.cidr, c.cidr6].some((a) => {
      const ip = canonicalIp(a);
      return ip !== undefined && ips.has(ip);
    }),
  );
}

/**
 * True when changing the interface may cut the connection: it carries a host IP, or lies under a carrier
 * (bridge port, bond slave, vlan raw device, recursively).
 */
export function touchesHostAddress(ifaces: NetIface[], hostIps: string[], iface: string): boolean {
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  return carriers(ifaces, hostIps).some((c) => tree(byName, c.iface).has(iface));
}

export interface NetRisk {
  warn: boolean;
  reason: string;
}

const NO_WARN: NetRisk = { warn: false, reason: "" };
const UNKNOWN: NetRisk = { warn: true, reason: "adresse de connexion inconnue" };
const CHANGE_KEY =
  /^(source|source-directory|iface|auto|allow-[a-z0-9-]+|address6?|netmask|gateway6?|mtu|hwaddress|bridge[-_][a-z0-9_-]+|bond[-_][a-z0-9_-]+|slaves|vlan[-_][a-z0-9_-]+|vlan-raw-device|ovs_[a-z0-9_]+|post-up|pre-up|up|down|pre-down|post-down)$/;

/** Edit or delete of one interface: warns when it touches the connection, or when the host address is unknown. */
export function ifaceRisk(ifaces: NetIface[], hostIps: string[], iface: string, addressChanged = false): NetRisk {
  if (hostIps.length === 0) return UNKNOWN;
  if (touchesHostAddress(ifaces, hostIps, iface)) {
    return { warn: true, reason: "cette interface porte la connexion ou en dépend" };
  }
  if (addressChanged) return { warn: true, reason: "l’adresse de l’interface change" };
  return NO_WARN;
}

/** Warning before applying the pending changes; errs toward warning. */
export function applyRisk(ifaces: NetIface[], changes: string | undefined, hostIps: string[]): NetRisk {
  if (hostIps.length === 0) return UNKNOWN;
  const found = carriers(ifaces, hostIps);
  if (found.length === 0) return { warn: true, reason: "l’interface portant la connexion change ou disparaît" };
  const text = changes ?? "";
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  const names = new Set(found.flatMap((c) => [...tree(byName, c.iface)]));
  for (const n of names) {
    if (new RegExp(`(?<![A-Za-z0-9_.-])${escape(n)}(?![A-Za-z0-9_.-])`).test(text)) {
      return { warn: true, reason: `l’interface ${n} portant la connexion apparaît dans les changements` };
    }
  }
  const lines = text.split("\n").filter((l) => /^[+-]/.test(l) && !/^(\+\+\+|---)/.test(l));
  if (lines.some((l) => CHANGE_KEY.test(l.slice(1).trim().split(/\s+/, 1)[0] ?? ""))) {
    return {
      warn: true,
      reason: "une clé de configuration d’interface (adresse, passerelle, mtu, ports, bond, vlan...) change",
    };
  }
  return NO_WARN;
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
