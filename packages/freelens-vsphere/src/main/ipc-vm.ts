import { moRefType } from "../common/inventory";
import { GUEST_OS, IPC } from "../common/types";
import { isIsoPath, isMoRef } from "../common/validate";
import { children, xmlEscape } from "../common/xml";
import { fetchPropNodes, fetchProps } from "./vim/props";
import {
  buildCreateSpec,
  buildReconfigSpec,
  parseGuestDescriptors,
  parseVmChange,
  readVmHardware,
  readVmState,
  resolveNetwork,
  resolveNetworkOnHost,
  VM_LIMITS,
} from "./vim/vm-spec";

import type {
  HostVisible,
  VmChange,
  VmCloneRequest,
  VmCreateRequest,
  VmHardware,
  VmMigrateRequest,
} from "../common/types";
import type { XmlNode } from "../common/xml";
import type { VimCaller } from "./vim/inventory";

export interface VmDeps {
  on: (ch: string, fn: (...a: any[]) => unknown) => void;
  knownHost: (id: unknown) => string;
  sessions: { get(hostId: string): Promise<Pick<VimCaller, "call" | "serviceContent" | "sessionKey">> };
  /** Wakes the watcher after a mutation. */
  refresh: () => void;
  taskRefOf: (resp: XmlNode) => string;
}

const MAX_VM_NAME_LENGTH = 80;
const MAX_NOTES_LENGTH = 4096;
const NAME_REJECT = /[\u0000-\u001f\u007f-\u009f]/;
const NOTES_REJECT = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/;

/** VM MoRef, checked by id prefix and type. */
const vmRefOf = (id: unknown): string => {
  if (!isMoRef(id) || moRefType(id) !== "VirtualMachine") throw new Error("identifiant de VM invalide");
  return id;
};
const vmNameOf = (v: unknown): string => {
  if (
    typeof v !== "string" ||
    v.length < 1 ||
    v.length > MAX_VM_NAME_LENGTH ||
    NAME_REJECT.test(v) ||
    v.trim() === ""
  ) {
    throw new Error("nom de VM invalide, 1 a 80 caracteres");
  }
  return v;
};
const notesOf = (v: unknown): string => {
  if (typeof v !== "string" || v.length > MAX_NOTES_LENGTH || NOTES_REJECT.test(v)) {
    throw new Error("notes invalides, 4096 caracteres maximum");
  }
  return v;
};

const vmThis = (vmId: string): string => `<_this type="VirtualMachine">${xmlEscape(vmId)}</_this>`;

/** ReconfigVM_Task with an already serialised VirtualMachineConfigSpec body; later tasks (hardware) reuse it. */
const reconfigBody = (vmId: string, spec: string): string =>
  `<ReconfigVM_Task>${vmThis(vmId)}<spec>${spec}</spec></ReconfigVM_Task>`;

/**
 * Host and resource pool where a template comes back as a VM: the host the template sits on and the root pool of its
 * cluster or standalone compute resource, both read in vCenter, never given by the renderer.
 */
async function placementOf(s: VimCaller, vmId: string): Promise<{ host: string; pool: string }> {
  const vm = await fetchProps(s, "VirtualMachine", vmId, ["config.template", "runtime.host"]);
  if (vm.get("config.template") !== "true") throw new Error("la VM n est pas un modele");
  const host = vm.get("runtime.host");
  if (!isMoRef(host) || moRefType(host) !== "HostSystem") throw new Error("hote du modele introuvable");
  return { host, pool: await rootPoolOf(s, host) };
}

/** Root resource pool of the cluster or standalone compute resource holding a host, read in vCenter. */
async function rootPoolOf(s: VimCaller, host: string): Promise<string> {
  const cr = (await fetchProps(s, "HostSystem", host, ["parent"])).get("parent");
  const crType = isMoRef(cr) ? moRefType(cr) : undefined;
  if (!cr || (crType !== "ClusterComputeResource" && crType !== "ComputeResource")) {
    throw new Error("cluster de l hote introuvable");
  }
  const pool = (await fetchProps(s, crType, cr, ["resourcePool"])).get("resourcePool");
  if (!isMoRef(pool) || moRefType(pool) !== "ResourcePool") throw new Error("pool de ressources introuvable");
  return pool;
}

const MAX_PARENT_DEPTH = 32;

/** Datacenter above an inventory object, found by following `parent` in vCenter. */
async function datacenterOf(s: VimCaller, id: string): Promise<string> {
  let cur = id;
  for (let i = 0; i < MAX_PARENT_DEPTH; i++) {
    const t = moRefType(cur);
    if (t === "Datacenter") return cur;
    if (!t) break;
    const up = (await fetchProps(s, t, cur, ["parent"])).get("parent");
    if (!isMoRef(up)) break;
    cur = up;
  }
  throw new Error(`datacenter introuvable pour ${id}`);
}

const only = (o: object, allowed: string[]): void => {
  if (Object.keys(o).some((k) => !allowed.includes(k))) throw new Error("champ inconnu dans la demande");
};
const optRef = (v: unknown, type: string, what: string): string | undefined => {
  if (v === undefined) return undefined;
  if (!isMoRef(v) || moRefType(v) !== type) throw new Error(`${what} invalide`);
  return v;
};
const isObject = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

function parseCloneRequest(v: unknown): VmCloneRequest {
  if (!isObject(v)) throw new Error("demande de clonage invalide");
  only(v, ["name", "hostRef", "datastoreRef", "powerOn", "asTemplate"]);
  if (typeof v.powerOn !== "boolean" || typeof v.asTemplate !== "boolean")
    throw new Error("options de clonage invalides");
  if (v.powerOn && v.asTemplate) throw new Error("un modele ne peut pas etre allume");
  return {
    name: vmNameOf(v.name).trim(),
    hostRef: optRef(v.hostRef, "HostSystem", "hote"),
    datastoreRef: optRef(v.datastoreRef, "Datastore", "datastore"),
    powerOn: v.powerOn,
    asTemplate: v.asTemplate,
  };
}

function parseMigrateRequest(v: unknown): VmMigrateRequest {
  if (!isObject(v)) throw new Error("demande de migration invalide");
  only(v, ["hostRef", "datastoreRef"]);
  const hostRef = optRef(v.hostRef, "HostSystem", "hote");
  const datastoreRef = optRef(v.datastoreRef, "Datastore", "datastore");
  if (hostRef === undefined && datastoreRef === undefined) throw new Error("choisir un hote ou un datastore");
  return { hostRef, datastoreRef };
}

/** Refuses a datastore that the host does not list among its own. */
async function requireDatastoreOnHost(s: VimCaller, host: string, datastore: string): Promise<void> {
  const list = (await fetchPropNodes(s, "HostSystem", host, ["datastore"])).get("datastore");
  const seen = list ? children(list, "ManagedObjectReference").map((n) => n.text.trim()) : [];
  if (!seen.includes(datastore)) throw new Error("le datastore n est pas visible de l hote cible");
}

const GUEST_IDS: ReadonlySet<string> = new Set(GUEST_OS.map((g) => g.id));
const intIn = (v: unknown, min: number, max: number, what: string): number => {
  if (typeof v !== "number" || !Number.isInteger(v) || v < min || v > max) {
    throw new Error(`${what} hors limites ${min} a ${max}`);
  }
  return v;
};

function parseCreateRequest(v: unknown): VmCreateRequest {
  if (!isObject(v)) throw new Error("demande de creation invalide");
  only(v, [
    "name",
    "guestId",
    "hostRef",
    "datastoreRef",
    "cpus",
    "coresPerSocket",
    "memoryMB",
    "diskGB",
    "networkRef",
    "iso",
  ]);
  if (typeof v.guestId !== "string" || !GUEST_IDS.has(v.guestId)) throw new Error("systeme invite inconnu");
  const hostRef = optRef(v.hostRef, "HostSystem", "hote");
  const datastoreRef = optRef(v.datastoreRef, "Datastore", "datastore");
  if (hostRef === undefined || datastoreRef === undefined) throw new Error("hote et datastore obligatoires");
  const cpus = intIn(v.cpus, 1, VM_LIMITS.maxCpu, "nombre de CPU");
  const coresPerSocket = intIn(v.coresPerSocket, 1, VM_LIMITS.maxCpu, "coeurs par socket");
  if (cpus % coresPerSocket !== 0) throw new Error("les coeurs par socket doivent diviser le nombre de CPU");
  const memoryMB = intIn(v.memoryMB, VM_LIMITS.minMemoryMB, VM_LIMITS.maxMemoryMB, "memoire en Mio");
  if (memoryMB % 4 !== 0) throw new Error("la memoire doit etre un multiple de 4 Mio");
  const networkRef = v.networkRef === undefined ? undefined : v.networkRef;
  if (
    networkRef !== undefined &&
    (!isMoRef(networkRef) ||
      (moRefType(networkRef) !== "Network" && moRefType(networkRef) !== "DistributedVirtualPortgroup"))
  ) {
    throw new Error("reseau invalide");
  }
  if (v.iso !== undefined && !isIsoPath(v.iso)) throw new Error("chemin ISO invalide, attendu [datastore] chemin.iso");
  return {
    name: vmNameOf(v.name).trim(),
    guestId: v.guestId,
    hostRef,
    datastoreRef,
    cpus,
    coresPerSocket,
    memoryMB,
    diskGB: intIn(v.diskGB, VM_LIMITS.minDiskGB, VM_LIMITS.maxDiskGB, "taille en Gio"),
    ...(networkRef !== undefined && { networkRef }),
    ...(v.iso !== undefined && { iso: v.iso }),
  };
}

/** Placement of the source VM of a clone or migration, read in vCenter. */
interface VmSource {
  host?: string;
  pool?: string;
  datastores: string[];
  template: boolean;
  parent?: string;
}

async function readSource(s: VimCaller, vmId: string): Promise<VmSource> {
  const p = await fetchPropNodes(s, "VirtualMachine", vmId, [
    "parent",
    "config.template",
    "runtime.host",
    "resourcePool",
    "datastore",
  ]);
  const t = (k: string): string | undefined => p.get(k)?.text.trim();
  const ref = (k: string, type: string): string | undefined => {
    const v = t(k);
    return v !== undefined && isMoRef(v) && moRefType(v) === type ? v : undefined;
  };
  const poolRaw = t("resourcePool");
  if (poolRaw !== undefined && isMoRef(poolRaw) && moRefType(poolRaw) === "VirtualApp") {
    throw new Error("la VM est dans une vApp, operation non prise en charge");
  }
  const ds = p.get("datastore");
  return {
    host: ref("runtime.host", "HostSystem"),
    pool: ref("resourcePool", "ResourcePool"),
    datastores: ds ? children(ds, "ManagedObjectReference").map((n) => n.text.trim()) : [],
    template: t("config.template") === "true",
    parent: ref("parent", "Folder"),
  };
}

const computeResourceOf = async (s: VimCaller, host: string): Promise<string | undefined> =>
  (await fetchProps(s, "HostSystem", host, ["parent"])).get("parent");

/**
 * Target of a clone or migration, checked in vCenter: the host and the datastore are in the datacenter of the VM and
 * every datastore that stays in use is visible to the target host. The pool is returned only when it must be sent:
 * the root pool of the target compute resource when it differs from the current one, otherwise (clone) the pool of
 * the source, so that the VM keeps its resource pool.
 */
async function checkTarget(
  s: VimCaller,
  vmId: string,
  req: { hostRef?: string; datastoreRef?: string },
  src: VmSource,
  keepPool: boolean,
): Promise<{ pool?: string }> {
  if (req.hostRef === undefined && req.datastoreRef === undefined) return {};
  const dc = await datacenterOf(s, vmId);
  if (req.hostRef !== undefined && (await datacenterOf(s, req.hostRef)) !== dc) {
    throw new Error("l hote n est pas dans le datacenter de la VM");
  }
  if (req.datastoreRef !== undefined && (await datacenterOf(s, req.datastoreRef)) !== dc) {
    throw new Error("le datastore n est pas dans le datacenter de la VM");
  }
  const host = req.hostRef ?? src.host;
  if (req.datastoreRef !== undefined) {
    if (host === undefined) throw new Error("hote de la VM introuvable pour verifier le datastore");
    await requireDatastoreOnHost(s, host, req.datastoreRef);
  } else if (req.hostRef !== undefined && req.hostRef !== src.host) {
    for (const d of src.datastores) await requireDatastoreOnHost(s, req.hostRef, d);
  }
  if (req.hostRef === undefined) return {};
  const sameCr =
    src.host !== undefined && (await computeResourceOf(s, req.hostRef)) === (await computeResourceOf(s, src.host));
  if (sameCr)
    return keepPool && src.pool !== undefined
      ? { pool: src.pool }
      : keepPool
        ? { pool: await rootPoolOf(s, req.hostRef) }
        : {};
  return { pool: await rootPoolOf(s, req.hostRef) };
}

/** VirtualMachineRelocateSpec body, children in WSDL order: datastore, pool, host. */
const relocateBody = (datastore: string | undefined, pool: string | undefined, host: string | undefined): string =>
  (datastore === undefined ? "" : `<datastore type="Datastore">${xmlEscape(datastore)}</datastore>`) +
  (pool === undefined ? "" : `<pool type="ResourcePool">${xmlEscape(pool)}</pool>`) +
  (host === undefined ? "" : `<host type="HostSystem">${xmlEscape(host)}</host>`);

type GuestTable = ReturnType<typeof parseGuestDescriptors>;

/** Guest descriptors of the compute resource of a host (QueryConfigOption), empty when unreadable: the caller falls back to the table. */
async function queryGuestDescriptors(
  s: VimCaller,
  host: string,
): Promise<{ cr: string; table: GuestTable } | undefined> {
  try {
    const cr = (await fetchProps(s, "HostSystem", host, ["parent"])).get("parent");
    const crType = isMoRef(cr) ? moRefType(cr) : undefined;
    if (!cr || (crType !== "ClusterComputeResource" && crType !== "ComputeResource")) return undefined;
    const eb = (await fetchProps(s, crType, cr, ["environmentBrowser"])).get("environmentBrowser");
    if (!isMoRef(eb) || !/^envbrowser-\d+$/.test(eb)) return undefined;
    const resp = await s.call(
      `<QueryConfigOption><_this type="EnvironmentBrowser">${xmlEscape(eb)}</_this></QueryConfigOption>`,
    );
    return { cr, table: parseGuestDescriptors(resp) };
  } catch {
    return undefined;
  }
}

/** Lifecycle of a VM: delete, rename, notes, conversion to and from a template. */
export function registerVmHandlers(deps: VmDeps): void {
  const { on, knownHost, sessions, refresh, taskRefOf } = deps;
  // Descriptor lists are large: kept per host entry and compute resource for the session.
  const descriptors = new Map<string, GuestTable>();

  const guestTableOf = async (s: VimCaller, hostId: string, host: string): Promise<GuestTable> => {
    const cr = (await fetchProps(s, "HostSystem", host, ["parent"]).catch(() => new Map<string, string>())).get(
      "parent",
    );
    const key = `${hostId}/${cr ?? host}`;
    const hit = descriptors.get(key);
    if (hit) return hit;
    const got = await queryGuestDescriptors(s, host);
    if (!got) return new Map();
    descriptors.set(key, got.table);
    return got.table;
  };

  on(IPC.vmDelete, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    const resp = await s.call(`<Destroy_Task>${vmThis(vmId)}</Destroy_Task>`);
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmRename, async (hostId: string, vmId: string, name: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const n = vmNameOf(name).trim();
    const s = await sessions.get(hostId);
    const resp = await s.call(`<Rename_Task>${vmThis(vmId)}<newName>${xmlEscape(n)}</newName></Rename_Task>`);
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmNotesGet, async (hostId: string, vmId: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const props = await fetchProps(
      await sessions.get(hostId),
      "VirtualMachine",
      vmId,
      ["config.annotation"],
      new Set(["config.annotation"]),
    );
    return props.get("config.annotation") ?? "";
  });

  on(IPC.vmNotesSet, async (hostId: string, vmId: string, notes: string): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const n = notesOf(notes);
    const s = await sessions.get(hostId);
    const resp = await s.call(reconfigBody(vmId, `<annotation>${xmlEscape(n)}</annotation>`));
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmMarkTemplate, async (hostId: string, vmId: string): Promise<void> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    await s.call(`<MarkAsTemplate>${vmThis(vmId)}</MarkAsTemplate>`);
    refresh();
  });

  on(IPC.vmMarkVm, async (hostId: string, vmId: string): Promise<void> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const s = await sessions.get(hostId);
    const { host, pool } = await placementOf(s, vmId);
    await s.call(
      `<MarkAsVirtualMachine>${vmThis(vmId)}<pool type="ResourcePool">${xmlEscape(pool)}</pool>` +
        `<host type="HostSystem">${xmlEscape(host)}</host></MarkAsVirtualMachine>`,
    );
    refresh();
  });

  on(IPC.vmHardware, async (hostId: string, vmId: string): Promise<VmHardware> => {
    knownHost(hostId);
    vmRefOf(vmId);
    return readVmHardware(await sessions.get(hostId), vmId);
  });

  on(IPC.vmReconfigure, async (hostId: string, vmId: string, change: VmChange): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const c = parseVmChange(change);
    const s = await sessions.get(hostId);
    const net = c.kind === "nicAdd" || c.kind === "nicNetwork" ? await resolveNetwork(s, vmId, c.network) : undefined;
    const spec = buildReconfigSpec(await readVmState(s, vmId), c, net);
    const resp = await s.call(reconfigBody(vmId, spec));
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmClone, async (hostId: string, vmId: string, request: VmCloneRequest): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const req = parseCloneRequest(request);
    const s = await sessions.get(hostId);
    const src = await readSource(s, vmId);
    const folder = src.parent;
    if (folder === undefined) throw new Error("dossier de la VM introuvable");
    let { pool } = await checkTarget(s, vmId, req, src, true);
    let host = req.hostRef;
    if (src.template && host === undefined) {
      // A template is cloned with an explicit pool: its own host and the root pool of that host.
      ({ host, pool } = await placementOf(s, vmId));
    }
    const resp = await s.call(
      `<CloneVM_Task>${vmThis(vmId)}<folder type="Folder">${xmlEscape(folder)}</folder>` +
        `<name>${xmlEscape(req.name)}</name><spec><location>${relocateBody(req.datastoreRef, pool, host)}</location>` +
        `<template>${req.asTemplate}</template><powerOn>${req.powerOn}</powerOn></spec></CloneVM_Task>`,
    );
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.hostVisible, async (hostId: string, hostRef: string): Promise<HostVisible> => {
    knownHost(hostId);
    if (!isMoRef(hostRef) || moRefType(hostRef) !== "HostSystem") throw new Error("hote invalide");
    const p = await fetchPropNodes(await sessions.get(hostId), "HostSystem", hostRef, ["datastore", "network"]);
    const ids = (k: string): string[] => {
      const n = p.get(k);
      return n ? children(n, "ManagedObjectReference").map((m) => m.text.trim()) : [];
    };
    return { datastores: ids("datastore"), networks: ids("network") };
  });

  on(IPC.vmCreate, async (hostId: string, dcRef: string, request: VmCreateRequest): Promise<string> => {
    knownHost(hostId);
    if (!isMoRef(dcRef) || moRefType(dcRef) !== "Datacenter") throw new Error("datacenter invalide");
    const req = parseCreateRequest(request);
    const s = await sessions.get(hostId);
    if ((await datacenterOf(s, req.hostRef)) !== dcRef) throw new Error("l hote n est pas dans ce datacenter");
    if ((await datacenterOf(s, req.datastoreRef)) !== dcRef)
      throw new Error("le datastore n est pas dans ce datacenter");
    await requireDatastoreOnHost(s, req.hostRef, req.datastoreRef);
    // Folder, pool and datastore name are read in vCenter, never given by the renderer.
    const folder = (await fetchProps(s, "Datacenter", dcRef, ["vmFolder"])).get("vmFolder");
    if (!isMoRef(folder) || moRefType(folder) !== "Folder") throw new Error("dossier des VM du datacenter introuvable");
    const datastoreName = (await fetchProps(s, "Datastore", req.datastoreRef, ["name"])).get("name");
    if (!datastoreName) throw new Error("datastore introuvable");
    const pool = await rootPoolOf(s, req.hostRef);
    const net = req.networkRef === undefined ? undefined : await resolveNetworkOnHost(s, req.hostRef, req.networkRef);
    const guestTable = await guestTableOf(s, hostId, req.hostRef);
    const config = buildCreateSpec({
      devices: guestTable.get(req.guestId) ?? {},
      name: req.name,
      guestId: req.guestId,
      datastoreName,
      cpus: req.cpus,
      coresPerSocket: req.coresPerSocket,
      memoryMB: req.memoryMB,
      diskGB: req.diskGB,
      ...(req.iso !== undefined && { iso: req.iso }),
      ...(net && { net }),
    });
    const resp = await s.call(
      `<CreateVM_Task><_this type="Folder">${xmlEscape(folder)}</_this><config>${config}</config>` +
        `<pool type="ResourcePool">${xmlEscape(pool)}</pool><host type="HostSystem">${xmlEscape(req.hostRef)}</host></CreateVM_Task>`,
    );
    refresh();
    return taskRefOf(resp);
  });

  on(IPC.vmMigrate, async (hostId: string, vmId: string, request: VmMigrateRequest): Promise<string> => {
    knownHost(hostId);
    vmRefOf(vmId);
    const req = parseMigrateRequest(request);
    const s = await sessions.get(hostId);
    const src = await readSource(s, vmId);
    const currentHost = src.host;
    const currentDs = src.datastores;
    const hostChanges = req.hostRef !== undefined && req.hostRef !== currentHost;
    const dsChanges = req.datastoreRef !== undefined && !(currentDs.length === 1 && currentDs[0] === req.datastoreRef);
    if (!hostChanges && !dsChanges) throw new Error("la cible est identique a l emplacement actuel");
    const { pool } = await checkTarget(s, vmId, req, src, false);
    const resp = await s.call(
      `<RelocateVM_Task>${vmThis(vmId)}<spec>${relocateBody(req.datastoreRef, pool, req.hostRef)}</spec>` +
        `<priority>defaultPriority</priority></RelocateVM_Task>`,
    );
    refresh();
    return taskRefOf(resp);
  });
}
