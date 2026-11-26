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

/** A volume may be deleted unless it is protected or a disk of a guest that still exists. */
export function deletable(item: StorageItem, vmids: Set<number>): boolean {
  if (item.protected) return false;
  if ((item.content === "images" || item.content === "rootdir") && item.vmid !== undefined && vmids.has(item.vmid)) {
    return false;
  }
  return true;
}

const ipOf = (cidr: string | undefined): string | undefined => cidr?.split("/")[0]?.toLowerCase();

/**
 * True when changing the interface may cut the connection to the host address: the interface carries the
 * address, or sits under one that does (bridge port, bond slave, vlan raw device, recursively).
 * A host address that is a name rather than an IP matches nothing.
 */
export function touchesHostAddress(ifaces: NetIface[], hostAddress: string, iface: string): boolean {
  const addr = hostAddress
    .trim()
    .replace(/^\[|\]$/g, "")
    .toLowerCase();
  if (addr === "") return false;
  const byName = new Map(ifaces.map((i) => [i.iface, i]));
  return ifaces
    .filter((c) => ipOf(c.cidr) === addr || ipOf(c.cidr6) === addr)
    .some((c) => isUnder(byName, c.iface, iface));
}

/** True when target is the interface itself or one of its dependencies. */
function isUnder(byName: Map<string, NetIface>, top: string, target: string): boolean {
  const seen = new Set<string>();
  const walk = (name: string): boolean => {
    if (name === target) return true;
    if (seen.has(name)) return false;
    seen.add(name);
    const i = byName.get(name);
    if (i === undefined) return false;
    const below = [
      ...(i.bridgePorts?.split(/\s+/) ?? []),
      ...(i.slaves?.split(/\s+/) ?? []),
      ...(i.vlanRawDevice !== undefined ? [i.vlanRawDevice] : []),
    ];
    return below.some(walk);
  };
  return walk(top);
}

const escape = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** True when an interface touching the host address is named anywhere in the pending diff. */
export function changesTouchHost(ifaces: NetIface[], hostAddress: string, changes: string): boolean {
  return ifaces.some(
    (i) =>
      new RegExp(`(^|[^A-Za-z0-9_.-])${escape(i.iface)}($|[^A-Za-z0-9_-])`, "m").test(changes) &&
      touchesHostAddress(ifaces, hostAddress, i.iface),
  );
}
