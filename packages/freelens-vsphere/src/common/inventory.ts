import { child, children, text } from "./xml";

import type { Privileges, TreeNode, VsEvent, VsKind, VsObject, VsTask } from "./types";
import type { XmlNode } from "./xml";

const KIND_BY_TYPE: Record<string, VsKind> = {
  Datacenter: "datacenter",
  Folder: "folder",
  ClusterComputeResource: "cluster",
  ComputeResource: "computeResource",
  HostSystem: "host",
  ResourcePool: "resourcePool",
  VirtualApp: "vapp",
  VirtualMachine: "vm",
  Datastore: "datastore",
  Network: "network",
  DistributedVirtualPortgroup: "network",
};

const MIB = 1024 * 1024;

const num = (s: string | undefined): number | undefined => {
  if (s === undefined || s.trim() === "") return undefined;
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
};
const bool = (s: string | undefined): boolean | undefined => (s === "true" ? true : s === "false" ? false : undefined);
const POWER = new Set(["poweredOn", "poweredOff", "suspended"]);

/** MoRef type from the id prefix, for the calls that need a typed reference. */
export const moRefType = (id: string): string | undefined => {
  if (/^vm-\d+$/.test(id)) return "VirtualMachine";
  if (/^host-\d+$/.test(id)) return "HostSystem";
  if (/^datacenter-\d+$/.test(id)) return "Datacenter";
  if (/^domain-c\d+$/.test(id)) return "ClusterComputeResource";
  if (/^domain-s\d+$/.test(id)) return "ComputeResource";
  if (/^resgroup-v\d+$/.test(id)) return "VirtualApp";
  if (/^resgroup-\d+$/.test(id)) return "ResourcePool";
  if (/^group-[a-z]*\d+$/.test(id)) return "Folder";
  if (/^datastore-\d+$/.test(id)) return "Datastore";
  if (/^network-\d+$/.test(id)) return "Network";
  if (/^dvportgroup-\d+$/.test(id)) return "DistributedVirtualPortgroup";
  return undefined;
};

/** One VsObject per `objects` element; absent properties stay undefined, missingSet and unknown types are ignored. */
export function parseObjects(nodes: XmlNode[]): VsObject[] {
  const out: VsObject[] = [];
  for (const n of nodes) {
    const obj = child(n, "obj");
    const kind = obj ? KIND_BY_TYPE[obj.attrs.type ?? ""] : undefined;
    if (!obj || !kind || !obj.text) continue;
    const props = new Map<string, XmlNode>();
    for (const ps of children(n, "propSet")) {
      const name = text(ps, "name");
      const val = child(ps, "val");
      if (name && val) props.set(name, val);
    }
    const s = (k: string) => props.get(k)?.text;
    const o: VsObject = { id: obj.text, kind, name: s("name") ?? obj.text };
    const set = <K extends keyof VsObject>(k: K, v: VsObject[K] | undefined) => {
      if (v !== undefined) o[k] = v;
    };
    set("parent", s("parent"));
    if (kind === "host" || kind === "datastore") set("overallStatus", s("overallStatus")?.trim());
    if (kind === "vm") {
      set("resourcePool", s("resourcePool"));
      set("host", s("runtime.host"));
      const ps = s("runtime.powerState");
      if (ps && POWER.has(ps)) o.powerState = ps as VsObject["powerState"];
      set("connectionState", s("runtime.connectionState"));
      set("template", bool(s("config.template")));
      set("cpuUsageMhz", num(s("summary.quickStats.overallCpuUsage")));
      set("memUsedMiB", num(s("summary.quickStats.guestMemoryUsage")));
      set("uptimeSec", num(s("summary.quickStats.uptimeSeconds")));
      set("cpuCount", num(s("summary.config.numCpu")));
      set("memTotalMiB", num(s("summary.config.memorySizeMB")));
      set("guestOs", s("summary.config.guestFullName"));
      const committed = num(s("summary.storage.committed"));
      if (committed !== undefined) {
        o.storageUsed = committed;
        o.storageTotal = committed + (num(s("summary.storage.uncommitted")) ?? 0);
      }
      set("toolsStatus", s("guest.toolsRunningStatus"));
      set("ip", s("guest.ipAddress"));
    } else if (kind === "host") {
      set("connectionState", s("runtime.connectionState"));
      const ps = s("runtime.powerState");
      if (ps && POWER.has(ps)) o.powerState = ps as VsObject["powerState"];
      set("maintenance", bool(s("runtime.inMaintenanceMode")));
      set("cpuUsageMhz", num(s("summary.quickStats.overallCpuUsage")));
      set("memUsedMiB", num(s("summary.quickStats.overallMemoryUsage")));
      set("uptimeSec", num(s("summary.quickStats.uptime")));
      const mhz = num(s("summary.hardware.cpuMhz"));
      const cores = num(s("summary.hardware.numCpuCores"));
      set("cpuCount", cores);
      if (mhz !== undefined && cores !== undefined) o.cpuMhzTotal = mhz * cores;
      const mem = num(s("summary.hardware.memorySize"));
      if (mem !== undefined) o.memTotalMiB = Math.round(mem / MIB);
    } else if (kind === "datastore") {
      const cap = num(s("summary.capacity"));
      const free = num(s("summary.freeSpace"));
      if (cap !== undefined) {
        o.storageTotal = cap;
        if (free !== undefined) o.storageUsed = cap - free;
      }
      set("dsType", s("summary.type"));
      set("accessible", bool(s("summary.accessible")));
    } else if (kind === "network") {
      o.netKind = obj.attrs.type === "DistributedVirtualPortgroup" ? "distributed" : "standard";
    }
    out.push(o);
  }
  return out;
}

const RANK: Record<string, number> = {
  folder: 0,
  cluster: 1,
  computeResource: 1,
  host: 2,
  resourcePool: 3,
  vapp: 4,
  vm: 5,
  storageGroup: 6,
  networkGroup: 7,
};
const MAX_DEPTH = 64;

type Area = "host" | "vm" | "datastore" | "network";

const areaOfBuiltin = (o: VsObject): Area | undefined => {
  const m = /^group-([hvsn])\d+$/.exec(o.id);
  if (m) return ({ h: "host", v: "vm", s: "datastore", n: "network" } as const)[m[1] as "h" | "v" | "s" | "n"];
  return o.name === "host" || o.name === "vm" || o.name === "datastore" || o.name === "network" ? o.name : undefined;
};

/**
 * Tree per datacenter: folders, clusters, hosts, pools, vApps and VMs under the host folder, then the Stockages and
 * Reseaux groups. The root pool is replaced by its cluster or host, a standalone ComputeResource by its host, and the
 * builtin folders (host, vm, datastore, network) and the vm-side folders (vCLS) are not shown. Orphans go to the root.
 */
export function buildTree(objs: VsObject[]): TreeNode[] {
  const byId = new Map(objs.map((o) => [o.id, o]));
  const get = (id: string | undefined) => (id === undefined ? undefined : byId.get(id));

  const dcOf = (o: VsObject): VsObject | undefined => {
    const seen = new Set<string>();
    let cur: VsObject | undefined = o;
    for (let i = 0; cur && i < MAX_DEPTH && !seen.has(cur.id); i++) {
      if (cur.kind === "datacenter") return cur;
      seen.add(cur.id);
      cur = get(cur.parent);
    }
    return undefined;
  };

  const isBuiltin = (o: VsObject): boolean => o.kind === "folder" && get(o.parent)?.kind === "datacenter";

  const areaOf = (o: VsObject): Area | undefined => {
    const seen = new Set<string>();
    let cur: VsObject | undefined = o;
    for (let i = 0; cur && i < MAX_DEPTH && !seen.has(cur.id); i++) {
      if (isBuiltin(cur)) return areaOfBuiltin(cur);
      seen.add(cur.id);
      cur = get(cur.parent);
    }
    return undefined;
  };

  const hostsOfCr = new Map<string, VsObject[]>();
  for (const o of objs) {
    if (o.kind === "host" && o.parent && get(o.parent)?.kind === "computeResource") {
      hostsOfCr.set(o.parent, [...(hostsOfCr.get(o.parent) ?? []), o]);
    }
  }
  const crReplaced = (o: VsObject) => o.kind === "computeResource" && (hostsOfCr.get(o.id)?.length ?? 0) > 0;
  const isRootPool = (o: VsObject) => {
    const p = get(o.parent)?.kind;
    return o.kind === "resourcePool" && (p === "cluster" || p === "computeResource");
  };

  /** Whether the object is a node of its own. */
  const visible = (o: VsObject): boolean => {
    switch (o.kind) {
      case "folder":
        return !isBuiltin(o) && areaOf(o) === "host";
      case "computeResource":
        return !crReplaced(o);
      case "resourcePool":
        return !isRootPool(o);
      default:
        return true;
    }
  };

  /** Id of the node where the children of o attach, undefined when o and its ancestors show nothing. */
  const target = (o: VsObject | undefined, depth = 0): string | undefined => {
    if (!o || depth > MAX_DEPTH) return undefined;
    if (o.kind === "folder" && isBuiltin(o)) return areaOfBuiltin(o) === "host" ? get(o.parent)?.id : undefined;
    if (visible(o)) return o.id;
    if (o.kind === "computeResource") return hostsOfCr.get(o.id)?.[0]?.id;
    if (o.kind === "resourcePool") return target(get(o.parent), depth + 1);
    return undefined;
  };

  const nodes = new Map<string, TreeNode>();
  const nodeOf = (o: VsObject): TreeNode => ({ id: o.id, kind: o.kind, name: o.name, children: [] });
  const groups = new Map<string, TreeNode>();
  const roots: TreeNode[] = [];

  const groupFor = (dc: VsObject, kind: "storageGroup" | "networkGroup"): TreeNode => {
    const id = `${dc.id}/${kind === "storageGroup" ? "storage" : "network"}`;
    let g = groups.get(id);
    if (!g) {
      g = { id, kind, name: kind === "storageGroup" ? "Stockages" : "Réseaux", children: [] };
      groups.set(id, g);
    }
    return g;
  };

  const shown = objs.filter(visible);
  for (const o of shown) nodes.set(o.id, nodeOf(o));
  for (const o of objs) {
    if (o.kind !== "datacenter") continue;
    groupFor(o, "storageGroup");
    groupFor(o, "networkGroup");
  }

  const attach = (o: VsObject, node: TreeNode): void => {
    if (o.kind === "datacenter") {
      roots.push(node);
      return;
    }
    const dc = dcOf(o) ?? (o.kind === "vm" ? (dcOf(get(o.host) ?? o) ?? dcOf(get(o.resourcePool) ?? o)) : undefined);
    if (o.kind === "datastore" || o.kind === "network") {
      const area = areaOf(o);
      if (dc && (area === undefined || area === "datastore" || area === "network" || area === "host")) {
        groupFor(dc, o.kind === "datastore" ? "storageGroup" : "networkGroup").children.push(node);
        return;
      }
      roots.push(node);
      return;
    }
    let parentId: string | undefined;
    if (o.kind === "vm") {
      const pool = get(o.resourcePool);
      parentId = pool ? target(pool) : undefined;
      parentId ??= target(get(o.host));
    } else {
      const parent = get(o.parent);
      parentId = o.kind === "host" && parent && crReplaced(parent) ? target(get(parent.parent)) : target(parent);
    }
    const parentNode = parentId ? nodes.get(parentId) : undefined;
    if (parentNode && parentNode !== node) {
      parentNode.children.push(node);
      return;
    }
    // Hidden or unknown parent: a node that is not part of the host tree sits under its datacenter when it has one.
    const dcNode = dc && dc !== o ? nodes.get(dc.id) : undefined;
    if (dcNode && (o.kind === "vapp" || o.kind === "vm" || o.kind === "resourcePool") && !parentId) {
      dcNode.children.push(node);
      return;
    }
    roots.push(node);
  };

  for (const o of shown) {
    const node = nodes.get(o.id);
    if (node) attach(o, node);
  }
  for (const g of groups.values()) {
    const dcId = g.id.slice(0, g.id.lastIndexOf("/"));
    nodes.get(dcId)?.children.push(g);
  }

  const cmp = (a: TreeNode, b: TreeNode) =>
    (RANK[a.kind] ?? 9) - (RANK[b.kind] ?? 9) || a.name.localeCompare(b.name, undefined, { numeric: true });
  const sortRec = (list: TreeNode[], depth = 0): void => {
    list.sort(cmp);
    if (depth > MAX_DEPTH) return;
    for (const n of list) sortRec(n.children, depth + 1);
  };
  sortRec(roots);
  return detach(roots);
}

/** Breaks any parent cycle left by corrupted input so the result is a finite tree (cannot happen for valid data). */
function detach(roots: TreeNode[]): TreeNode[] {
  const seen = new Set<TreeNode>();
  const walk = (list: TreeNode[]): TreeNode[] =>
    list.filter((n) => {
      if (seen.has(n)) return false;
      seen.add(n);
      n.children = walk(n.children);
      return true;
    });
  return walk(roots);
}

const TASK_STATES = new Set(["queued", "running", "success", "error"]);

/** Tasks from the `objects` elements of a RetrievePropertiesEx answer (propSet `info`), newest first. */
export function parseTasks(nodes: XmlNode[]): VsTask[] {
  const out: VsTask[] = [];
  for (const n of nodes) {
    const info = children(n, "propSet")
      .filter((ps) => text(ps, "name") === "info")
      .map((ps) => child(ps, "val"))[0];
    if (!info) continue;
    const key = text(info, "key") ?? child(n, "obj")?.text;
    const state = text(info, "state");
    if (!key || !state || !TASK_STATES.has(state)) continue;
    const reason = child(info, "reason");
    const err = child(info, "error");
    const t: VsTask = {
      key,
      descriptionId: text(info, "descriptionId") ?? "",
      entityId: text(info, "entity"),
      entityName: text(info, "entityName"),
      user: reason?.attrs.xsiType === "TaskReasonUser" ? text(reason, "userName") : undefined,
      state: state as VsTask["state"],
      progress: num(text(info, "progress")),
      error: err ? (text(err, "localizedMessage") ?? err.attrs.xsiType ?? "erreur") : undefined,
      queued: text(info, "queueTime") ?? "",
      started: text(info, "startTime"),
      completed: text(info, "completeTime"),
    };
    out.push(t);
  }
  return out.sort((a, b) => (a.queued < b.queued ? 1 : a.queued > b.queued ? -1 : 0));
}

const ENTITY_FIELDS: [string, string][] = [
  ["vm", "vm"],
  ["host", "host"],
  ["ds", "datastore"],
  ["net", "network"],
  ["computeResource", "computeResource"],
  ["datacenter", "datacenter"],
];
const MAX_EVENTS = 100;

/**
 * Event kind heuristic: EventEx and ExtendedEvent follow their severity; otherwise a type name containing Error or
 * Failed gives error, Warning or Alarm gives warning, everything else info.
 */
const eventKind = (type: string, severity: string | undefined): VsEvent["kind"] => {
  if ((type === "EventEx" || type === "ExtendedEvent") && severity) {
    if (severity === "error") return "error";
    if (severity === "warning") return "warning";
    return "info";
  }
  if (/Error|Failed/.test(type)) return "error";
  if (/Warning|Alarm/.test(type)) return "warning";
  return "info";
};

/** Events from the `returnval` elements of QueryEvents, the 100 most recent first. */
const LICENSE_KEY = /[A-Z0-9]{5}(-[A-Z0-9]{5}){4}/gi;

/** Licence keys inside a text, cut to their last 5 characters (…XXXXX): a full key never leaves main. */
export const maskLicenseKeys = (t: string): string => t.replace(LICENSE_KEY, (k) => `…${k.slice(-5)}`);

export function parseEvents(nodes: XmlNode[]): VsEvent[] {
  const out: VsEvent[] = [];
  for (const n of nodes) {
    const key = num(text(n, "key"));
    const created = text(n, "createdTime");
    if (key === undefined || !created) continue;
    let entityId: string | undefined;
    for (const [outer, inner] of ENTITY_FIELDS) {
      const o = child(n, outer);
      const ref = o && (child(o, inner) ?? child(o, "entity"));
      if (ref?.text) {
        entityId = ref.text;
        break;
      }
    }
    out.push({
      key,
      created,
      user: text(n, "userName") || undefined,
      message: maskLicenseKeys(text(n, "fullFormattedMessage") ?? ""),
      entityId,
      kind: eventKind(n.attrs.xsiType ?? "", text(n, "severity")),
    });
  }
  return out
    .sort((a, b) => (a.created < b.created ? 1 : a.created > b.created ? -1 : b.key - a.key))
    .slice(0, MAX_EVENTS);
}

/** Privileges from the `returnval` elements of HasPrivilegeOnEntities. */
export function parsePrivileges(nodes: XmlNode[]): Privileges {
  const out: Privileges = {};
  for (const n of nodes) {
    const id = child(n, "entity")?.text;
    if (!id) continue;
    const m = out[id] ?? {};
    for (const pa of children(n, "privAvailability")) {
      const pid = text(pa, "privId");
      if (pid) m[pid] = text(pa, "isGranted") === "true";
    }
    out[id] = m;
  }
  return out;
}
