import { moRefType, parseEvents, parseObjects, parsePrivileges, parseTasks } from "../../common/inventory";
import { isMoRef, isTaskRef } from "../../common/validate";
import { child, children, text, xmlEscape } from "../../common/xml";

import type { Privileges, VsEvent, VsObject, VsTask } from "../../common/types";
import type { XmlNode } from "../../common/xml";
import type { VimSession } from "./session";

/** What the queries need from a session; tests pass a fake. */
export type VimCaller = Pick<VimSession, "call" | "serviceContent" | "sessionKey">;

const VIEW_TYPES = [
  "Datacenter",
  "Folder",
  "ClusterComputeResource",
  "ComputeResource",
  "HostSystem",
  "ResourcePool",
  "VirtualApp",
  "VirtualMachine",
  "Datastore",
  "Network",
  "DistributedVirtualPortgroup",
];
const PAGE_SIZE = 500;
const MAX_EVENTS = 100;
const DAY_MS = 24 * 60 * 60 * 1000;

const VM_PROPS = [
  "name",
  "parent",
  "resourcePool",
  "runtime.host",
  "runtime.powerState",
  "runtime.connectionState",
  "config.template",
  "summary.quickStats.overallCpuUsage",
  "summary.quickStats.guestMemoryUsage",
  "summary.quickStats.uptimeSeconds",
  "summary.config.numCpu",
  "summary.config.memorySizeMB",
  "summary.config.guestFullName",
  "summary.storage.committed",
  "summary.storage.uncommitted",
  "guest.toolsRunningStatus",
  "guest.ipAddress",
];
const HOST_PROPS = [
  "name",
  "parent",
  "runtime.connectionState",
  "runtime.powerState",
  "runtime.inMaintenanceMode",
  "summary.quickStats.overallCpuUsage",
  "summary.quickStats.overallMemoryUsage",
  "summary.quickStats.uptime",
  "summary.hardware.cpuMhz",
  "summary.hardware.numCpuCores",
  "summary.hardware.memorySize",
  "overallStatus",
];
const DS_PROPS = [
  "name",
  "parent",
  "summary.capacity",
  "summary.freeSpace",
  "summary.type",
  "summary.accessible",
  "overallStatus",
];
const BASE_PROPS = ["name", "parent"];

export const propSet = (type: string, paths: string[]): string =>
  `<propSet><type>${xmlEscape(type)}</type><all>false</all>${paths.map((p) => `<pathSet>${xmlEscape(p)}</pathSet>`).join("")}</propSet>`;

const returnvalOf = (resp: XmlNode): XmlNode | undefined => child(resp, "returnval");

/** Runs RetrievePropertiesEx then ContinueRetrievePropertiesEx while a token comes back; returns every `objects`. */
export async function retrieveAll(s: VimCaller, specSet: string, maxObjects?: number): Promise<XmlNode[]> {
  const sc = await s.serviceContent();
  const pc = `<_this type="PropertyCollector">${xmlEscape(sc.propertyCollector)}</_this>`;
  const options = maxObjects ? `<options><maxObjects>${maxObjects}</maxObjects></options>` : "<options/>";
  let resp = await s.call(`<RetrievePropertiesEx>${pc}${specSet}${options}</RetrievePropertiesEx>`);
  const out: XmlNode[] = [];
  for (let page = 0; page < 10000; page++) {
    const rv = returnvalOf(resp);
    if (!rv) break;
    out.push(...children(rv, "objects"));
    const token = text(rv, "token");
    if (!token) break;
    resp = await s.call(
      `<ContinueRetrievePropertiesEx>${pc}<token>${xmlEscape(token)}</token></ContinueRetrievePropertiesEx>`,
    );
  }
  return out;
}

export async function createInventoryView(s: VimCaller): Promise<string> {
  const sc = await s.serviceContent();
  const resp = await s.call(
    `<CreateContainerView><_this type="ViewManager">${xmlEscape(sc.viewManager)}</_this>` +
      `<container type="Folder">${xmlEscape(sc.rootFolder)}</container>` +
      VIEW_TYPES.map((t) => `<type>${t}</type>`).join("") +
      `<recursive>true</recursive></CreateContainerView>`,
  );
  const id = child(resp, "returnval")?.text;
  if (!id) throw new Error("creation de la vue d inventaire impossible");
  return id;
}

export async function fetchInventory(s: VimCaller, viewId: string): Promise<VsObject[]> {
  const specSet =
    `<specSet>${propSet("VirtualMachine", VM_PROPS)}${propSet("HostSystem", HOST_PROPS)}${propSet("Datastore", DS_PROPS)}` +
    [
      "Datacenter",
      "Folder",
      "ClusterComputeResource",
      "ComputeResource",
      "ResourcePool",
      "VirtualApp",
      "Network",
      "DistributedVirtualPortgroup",
    ]
      .map((t) => propSet(t, BASE_PROPS))
      .join("") +
    `<objectSet><obj type="ContainerView">${xmlEscape(viewId)}</obj><skip>true</skip>` +
    `<selectSet xsi:type="TraversalSpec"><name>view</name><type>ContainerView</type><path>view</path><skip>false</skip></selectSet>` +
    `</objectSet></specSet>`;
  return parseObjects(await retrieveAll(s, specSet, PAGE_SIZE));
}

const taskSpec = (objectSet: string): string => `<specSet>${propSet("Task", ["info"])}${objectSet}</specSet>`;

export async function fetchRecentTasks(s: VimCaller): Promise<VsTask[]> {
  const sc = await s.serviceContent();
  const tm = xmlEscape(sc.taskManager);
  const spec = taskSpec(
    `<objectSet><obj type="TaskManager">${tm}</obj><skip>true</skip>` +
      `<selectSet xsi:type="TraversalSpec"><name>recent</name><type>TaskManager</type><path>recentTask</path><skip>false</skip></selectSet></objectSet>`,
  );
  return parseTasks(await retrieveAll(s, spec));
}

export async function fetchTask(s: VimCaller, ref: string): Promise<VsTask> {
  if (!isTaskRef(ref)) throw new Error("identifiant de tache invalide");
  const spec = taskSpec(`<objectSet><obj type="Task">${xmlEscape(ref)}</obj><skip>false</skip></objectSet>`);
  const all = parseTasks(await retrieveAll(s, spec));
  const t = all.find((x) => x.key === ref) ?? all[0];
  if (!t) throw new Error("tache introuvable");
  return t;
}

const entityRef = (id: string): string => {
  const type = isMoRef(id) ? moRefType(id) : undefined;
  if (!type) throw new Error("identifiant invalide");
  return `<entity type="${type}">${xmlEscape(id)}</entity>`;
};

export async function fetchEvents(s: VimCaller, entityId?: string): Promise<VsEvent[]> {
  const entity = entityId === undefined ? "" : `<entity>${entityRef(entityId)}<recursion>self</recursion></entity>`;
  const sc = await s.serviceContent();
  const begin = new Date(Date.now() - DAY_MS).toISOString();
  const created = await s.call(
    `<CreateCollectorForEvents><_this type="EventManager">${xmlEscape(sc.eventManager)}</_this>` +
      `<filter>${entity}<time><beginTime>${begin}</beginTime></time></filter></CreateCollectorForEvents>`,
  );
  const collector = child(created, "returnval")?.text;
  if (!collector) throw new Error("creation du collecteur d evenements impossible");
  const ref = `<_this type="EventHistoryCollector">${xmlEscape(collector)}</_this>`;
  try {
    await s.call(`<SetCollectorPageSize>${ref}<maxCount>${MAX_EVENTS}</maxCount></SetCollectorPageSize>`);
    const spec =
      `<specSet>${propSet("EventHistoryCollector", ["latestPage"])}` +
      `<objectSet><obj type="EventHistoryCollector">${xmlEscape(collector)}</obj><skip>false</skip></objectSet></specSet>`;
    const objects = await retrieveAll(s, spec);
    const events = objects.flatMap((o) =>
      children(o, "propSet")
        .filter((ps) => text(ps, "name") === "latestPage")
        .flatMap((ps) => children(child(ps, "val") ?? ps, "Event")),
    );
    return parseEvents(events);
  } finally {
    // Best effort: a failure here must hide neither the result nor the original error.
    await s.call(`<DestroyCollector>${ref}</DestroyCollector>`).catch(() => undefined);
  }
}

/**
 * HasPrivilegeOnEntities names the session in its body. When the call hits NotAuthenticated, VimSession logs in
 * again and replays the same body, with the old (or, before any login, empty) key: the vCenter then answers
 * isGranted false for everything, without a fault. So the key is read again after the call, and when it changed
 * the request is sent once more with the new key.
 */
export async function fetchPrivileges(s: VimCaller, ids: string[], privIds: string[]): Promise<Privileges> {
  if (ids.length === 0 || privIds.length === 0) return {};
  const entities = ids.map(entityRef).join("");
  const sc = await s.serviceContent();
  const request = (key: string) =>
    s.call(
      `<HasPrivilegeOnEntities><_this type="AuthorizationManager">${xmlEscape(sc.authorizationManager)}</_this>` +
        `${entities}<sessionId>${xmlEscape(key)}</sessionId>` +
        privIds.map((p) => `<privId>${xmlEscape(p)}</privId>`).join("") +
        `</HasPrivilegeOnEntities>`,
    );
  const used = s.sessionKey();
  let resp = await request(used);
  const current = s.sessionKey();
  if (current !== used) resp = await request(current);
  return parsePrivileges(children(resp, "returnval"));
}
