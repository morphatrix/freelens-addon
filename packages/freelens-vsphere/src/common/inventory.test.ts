import { describe, expect, it } from "vitest";
import { fixture } from "../../test/vim-server";
import { buildTree, moRefType, parseEvents, parseObjects, parsePrivileges, parseTasks } from "./inventory";
import { children, parseXml } from "./xml";

import type { TreeNode, VsObject } from "./types";
import type { XmlNode } from "./xml";

const response = (name: string): XmlNode => {
  const env = parseXml(fixture(name));
  const body = env.children.find((c) => c.name === "Body");
  const resp = body?.children[0];
  if (!resp) throw new Error("reponse absente");
  return resp;
};
const returnvals = (name: string): XmlNode[] => children(response(name), "returnval");
const objectsOf = (name: string): XmlNode[] => returnvals(name).flatMap((r) => children(r, "objects"));
const load = (name: string): VsObject[] => parseObjects(objectsOf(name));
const outline = (nodes: TreeNode[], depth = 0): string[] =>
  nodes.flatMap((n) => [`${"  ".repeat(depth)}${n.kind}:${n.name}`, ...outline(n.children, depth + 1)]);
const ids = (nodes: TreeNode[]): string[] => nodes.flatMap((n) => [n.id, ...ids(n.children)]);

describe("parseObjects", () => {
  const objs = load("RetrievePropertiesEx-inventory.xml");
  const by = (id: string) => objs.find((o) => o.id === id);

  it("maps the lab VM", () => {
    expect(by("vm-14")).toMatchObject({
      kind: "vm",
      name: "test",
      parent: "group-v4",
      resourcePool: "resgroup-11",
      host: "host-9",
      powerState: "poweredOn",
      connectionState: "connected",
      template: false,
      cpuUsageMhz: 35,
      cpuCount: 2,
      memUsedMiB: 61,
      memTotalMiB: 2048,
      storageUsed: 12970896426,
      storageTotal: 12970896426,
      uptimeSec: 1695,
      guestOs: "Debian GNU/Linux 12 (64-bit)",
      toolsStatus: "guestToolsRunning",
      ip: "10.0.0.58",
    });
  });

  it("maps the lab host with unit conversions", () => {
    expect(by("host-9")).toMatchObject({
      kind: "host",
      connectionState: "connected",
      powerState: "poweredOn",
      maintenance: false,
      cpuUsageMhz: 102,
      cpuCount: 4,
      cpuMhzTotal: 3593 * 4,
      memUsedMiB: 3875,
      memTotalMiB: 8191,
      uptimeSec: 2890,
    });
  });

  it("maps datastores, networks and other kinds", () => {
    expect(by("datastore-13")).toMatchObject({
      kind: "datastore",
      dsType: "VMFS",
      accessible: true,
      storageTotal: 21206401024,
      storageUsed: 21206401024 - 6719275008,
    });
    expect(by("network-12")).toMatchObject({ kind: "network", netKind: "standard" });
    expect(by("datacenter-3")?.kind).toBe("datacenter");
    expect(by("domain-s10")?.kind).toBe("computeResource");
    expect(by("resgroup-11")?.kind).toBe("resourcePool");
  });

  it("maps cluster, vApp and distributed portgroup kinds", () => {
    const c = load("inventory-cluster.xml");
    expect(c.find((o) => o.id === "domain-c30")?.kind).toBe("cluster");
    expect(c.find((o) => o.id === "dvportgroup-70")).toMatchObject({ kind: "network", netKind: "distributed" });
    expect(c.find((o) => o.id === "vm-51")?.template).toBe(true);
  });

  it("keeps a disconnected VM without quickStats, fields undefined", () => {
    const vm = load("inventory-disconnected.xml").find((o) => o.id === "vm-14");
    expect(vm).toMatchObject({ name: "gone", connectionState: "disconnected" });
    expect(vm?.cpuUsageMhz).toBeUndefined();
    expect(vm?.memUsedMiB).toBeUndefined();
    expect(vm?.storageUsed).toBeUndefined();
    expect(vm?.ip).toBeUndefined();
    expect(vm?.toolsStatus).toBeUndefined();
  });

  it("does not throw on a missingSet entry or an unknown type", () => {
    const vm = load("inventory-missingset.xml");
    expect(vm).toEqual([{ id: "vm-99", kind: "vm", name: "vm-99" }]);
    const odd = parseXml(`<objects><obj type="Weird">x-1</obj></objects>`);
    expect(parseObjects([odd])).toEqual([]);
  });
});

describe("buildTree", () => {
  it("builds the lab tree and hides vCLS and Resources", () => {
    const tree = buildTree(load("RetrievePropertiesEx-inventory.xml"));
    expect(outline(tree)).toEqual([
      "datacenter:Datacenter",
      "  host:10.0.0.49",
      "    vm:test",
      "  storageGroup:Stockages",
      "    datastore:Datastore",
      "  networkGroup:Réseaux",
      "    network:VM Network",
    ]);
    const all = ids(tree);
    expect(all).not.toContain("group-v8");
    expect(all).not.toContain("resgroup-11");
    expect(all).toContain("datacenter-3/storage");
    expect(all).toContain("datacenter-3/network");
  });

  it("builds a cluster with nested folder, hosts, pool and VMs", () => {
    const tree = buildTree(load("inventory-cluster.xml"));
    expect(outline(tree)).toEqual([
      "datacenter:DC1",
      "  folder:Prod",
      "    cluster:Cluster A",
      "      host:esx-a",
      "        vm:tmpl",
      "      host:esx-b",
      "      resourcePool:web",
      "        vm:web1",
      "      vm:root-vm",
      "  storageGroup:Stockages",
      "    datastore:ds1",
      "  networkGroup:Réseaux",
      "    network:dvpg",
    ]);
  });

  it("puts a template without pool under its host", () => {
    const tree = buildTree(load("inventory-cluster.xml"));
    expect(ids(tree)).toContain("vm-51");
  });

  it("handles a disconnected VM and a notResponding host", () => {
    const tree = buildTree(load("inventory-disconnected.xml"));
    expect(outline(tree).slice(0, 3)).toEqual(["datacenter:DC1", "  host:h9", "    vm:gone"]);
  });

  it("puts a vApp under its pool and its VMs under the vApp", () => {
    const objs: VsObject[] = [
      { id: "datacenter-1", kind: "datacenter", name: "D" },
      { id: "group-h2", kind: "folder", name: "host", parent: "datacenter-1" },
      { id: "domain-c3", kind: "cluster", name: "C", parent: "group-h2" },
      { id: "resgroup-4", kind: "resourcePool", name: "Resources", parent: "domain-c3" },
      { id: "resgroup-v5", kind: "vapp", name: "app", parent: "resgroup-4" },
      { id: "vm-6", kind: "vm", name: "v", resourcePool: "resgroup-v5" },
    ];
    expect(outline(buildTree(objs)).slice(0, 4)).toEqual(["datacenter:D", "  cluster:C", "    vapp:app", "      vm:v"]);
  });

  it("sorts numerically by name within a kind", () => {
    const objs: VsObject[] = [
      { id: "datacenter-1", kind: "datacenter", name: "D" },
      { id: "group-h2", kind: "folder", name: "host", parent: "datacenter-1" },
      { id: "domain-c3", kind: "cluster", name: "C", parent: "group-h2" },
      { id: "host-10", kind: "host", name: "esx10", parent: "domain-c3" },
      { id: "host-9", kind: "host", name: "esx9", parent: "domain-c3" },
    ];
    expect(outline(buildTree(objs)).slice(2, 4)).toEqual(["    host:esx9", "    host:esx10"]);
  });

  it("sends orphans to the root and loses no visible node", () => {
    const objs: VsObject[] = [
      { id: "vm-1", kind: "vm", name: "lost" },
      { id: "host-2", kind: "host", name: "h", parent: "domain-c99" },
      { id: "datastore-3", kind: "datastore", name: "d", parent: "group-s9" },
    ];
    expect(ids(buildTree(objs)).sort()).toEqual(["datastore-3", "host-2", "vm-1"]);
  });

  it("survives parent cycles", () => {
    const objs: VsObject[] = [
      { id: "group-h1", kind: "folder", name: "a", parent: "group-h2" },
      { id: "group-h2", kind: "folder", name: "b", parent: "group-h1" },
      { id: "vm-1", kind: "vm", name: "v", parent: "group-h1" },
    ];
    expect(() => buildTree(objs)).not.toThrow();
  });
});

describe("parseTasks", () => {
  it("parses a task in error with localizedMessage and user", () => {
    const tasks = parseTasks(objectsOf("tasks-error.xml"));
    expect(tasks).toHaveLength(2);
    expect(tasks[1]).toEqual({
      key: "task-100",
      descriptionId: "VirtualMachine.powerOn",
      entityId: "vm-14",
      entityName: "test",
      user: "VSPHERE.LOCAL\\Administrator",
      state: "error",
      progress: undefined,
      error: "La machine est deja allumee",
      queued: "2026-12-06T10:00:00.1Z",
      started: "2026-12-06T10:00:01.1Z",
      completed: "2026-12-06T10:00:02.1Z",
    });
  });

  it("ignores non-user reasons and reads progress", () => {
    const t = parseTasks(objectsOf("tasks-error.xml"))[0];
    expect(t).toMatchObject({ key: "task-101", state: "running", progress: 40, user: undefined });
    expect(t.error).toBeUndefined();
  });

  it("returns nothing for the empty recentTask answer", () => {
    expect(parseTasks(objectsOf("recentTask.xml"))).toEqual([]);
  });
});

describe("parseEvents", () => {
  it("maps a lab event", () => {
    const events = parseEvents(returnvals("QueryEvents-vm.xml"));
    expect(events.length).toBeGreaterThan(0);
    expect(events.length).toBeLessThanOrEqual(100);
    const e = events.find((x) => x.key === 1106);
    expect(e).toMatchObject({
      kind: "info",
      user: "VSPHERE.LOCAL\\Administrator",
      entityId: "vm-14",
      message: "Creating test on 10.0.0.49,  in Datacenter",
    });
    for (let i = 1; i < events.length; i++) expect(events[i - 1].created >= events[i].created).toBe(true);
  });

  const ev = (type: string, extra = "", key = 1) =>
    parseXml(
      `<returnval xsi:type="${type}"><key>${key}</key><createdTime>2026-12-06T10:00:0${key}Z</createdTime><fullFormattedMessage>m</fullFormattedMessage>${extra}</returnval>`,
    );

  it("masks licence keys in the message, keeping the last 5 characters", () => {
    const n = parseXml(
      `<returnval xsi:type="LicenseAssignedEvent"><key>1</key><createdTime>2026-12-06T10:00:01Z</createdTime><fullFormattedMessage>License aaaaa-BBBBB-CCCCC-DDDDD-EEFGH assigned to vc, again 11111-22222-33333-44444-55555.</fullFormattedMessage></returnval>`,
    );
    const m = parseEvents([n])[0]?.message ?? "";
    expect(m).toBe("License …EEFGH assigned to vc, again …55555.");
    expect(m).not.toMatch(/AAAAA|BBBBB|DDDDD|11111/i);
  });

  it("classifies by type name and severity", () => {
    const kinds = parseEvents([
      ev("VmPoweredOnEvent", "", 1),
      ev("VmFailedToPowerOnEvent", "", 2),
      ev("AlarmStatusChangedEvent", "", 3),
      ev("EventEx", "<severity>warning</severity>", 4),
      ev("ExtendedEvent", "<severity>error</severity>", 5),
      ev("EventEx", "<severity>info</severity>", 6),
      ev("BadUsernameSessionEvent", "", 7),
    ]);
    const k = Object.fromEntries(kinds.map((e) => [e.key, e.kind]));
    expect(k).toEqual({ 1: "info", 2: "error", 3: "warning", 4: "warning", 5: "error", 6: "info", 7: "info" });
  });

  it("picks the first entity among vm, host, ds, net, computeResource, datacenter", () => {
    const e = parseEvents([
      ev(
        "VmEvent",
        '<host><name>h</name><host type="HostSystem">host-9</host></host><ds><name>d</name><datastore type="Datastore">datastore-1</datastore></ds>',
      ),
    ]);
    expect(e[0].entityId).toBe("host-9");
    const d = parseEvents([
      ev("DrsEvent", '<ds><name>d</name><datastore type="Datastore">datastore-1</datastore></ds>'),
    ]);
    expect(d[0].entityId).toBe("datastore-1");
    expect(parseEvents([ev("Event")])[0].entityId).toBeUndefined();
  });

  it("keeps the 100 most recent", () => {
    const many = Array.from({ length: 150 }, (_, i) =>
      parseXml(
        `<returnval xsi:type="Event"><key>${i}</key><createdTime>2026-12-06T10:${String(Math.floor(i / 60)).padStart(2, "0")}:${String(i % 60).padStart(2, "0")}Z</createdTime><fullFormattedMessage>m</fullFormattedMessage></returnval>`,
      ),
    );
    const out = parseEvents(many);
    expect(out).toHaveLength(100);
    expect(out[0].key).toBe(149);
    expect(out[99].key).toBe(50);
  });
});

describe("parsePrivileges and moRefType", () => {
  it("maps granted and denied", () => {
    expect(parsePrivileges(returnvals("HasPrivilegeOnEntities-denied.xml"))).toEqual({
      "vm-14": { "VirtualMachine.Interact.PowerOn": false },
    });
    expect(parsePrivileges(returnvals("HasPrivilegeOnEntities.xml"))["host-9"]).toEqual({
      "VirtualMachine.Interact.PowerOn": true,
      "Host.Config.Maintenance": true,
    });
  });

  it("derives the MoRef type from the id", () => {
    expect(moRefType("vm-14")).toBe("VirtualMachine");
    expect(moRefType("host-9")).toBe("HostSystem");
    expect(moRefType("datacenter-3")).toBe("Datacenter");
    expect(moRefType("domain-c30")).toBe("ClusterComputeResource");
    expect(moRefType("domain-s10")).toBe("ComputeResource");
    expect(moRefType("resgroup-11")).toBe("ResourcePool");
    expect(moRefType("resgroup-v5")).toBe("VirtualApp");
    expect(moRefType("group-v4")).toBe("Folder");
    expect(moRefType("datastore-13")).toBe("Datastore");
    expect(moRefType("network-12")).toBe("Network");
    expect(moRefType("dvportgroup-7")).toBe("DistributedVirtualPortgroup");
    expect(moRefType("bogus")).toBeUndefined();
  });
});
