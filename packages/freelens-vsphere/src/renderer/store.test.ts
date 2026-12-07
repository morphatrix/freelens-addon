import { runInAction } from "mobx";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { VsphereStore } from "./store";

import type { SearchEntry } from "../common/search";
import type { HostConfig, HostState, TreeNode, VsObject, VsTask } from "../common/types";
import type { IpcLike } from "./store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...unknown[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  replies: Record<string, unknown> = {};

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invokes.push([channel, ...args]);
    const r = this.replies[channel];
    return typeof r === "function" ? r(...args) : r;
  }

  listen(channel: string, listener: Listener): () => void {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(listener);
    this.listeners.set(channel, set);
    return () => set.delete(listener);
  }

  emit(channel: string, ...args: unknown[]): void {
    for (const l of this.listeners.get(channel) ?? []) l({}, ...args);
  }

  calls(channel: string) {
    return this.invokes.filter(([c]) => c === channel);
  }
}

const host = (id: string): HostConfig => ({
  id,
  name: id,
  address: `${id}.lan`,
  port: 443,
  username: "admin@vsphere.local",
});

// datacenter-1 > cluster domain-c1 > host-1 (vm-1 web, vm-2 db), standalone host-2 (vm-3 app), datastore-1, network-1
const objects: VsObject[] = [
  { id: "datacenter-1", kind: "datacenter", name: "DC" },
  { id: "domain-c1", kind: "cluster", name: "Prod", parent: "group-h1" },
  { id: "host-1", kind: "host", name: "esx1", parent: "domain-c1", connectionState: "connected" },
  { id: "host-2", kind: "host", name: "esx2", parent: "domain-s1", connectionState: "connected" },
  { id: "vm-1", kind: "vm", name: "web", host: "host-1", powerState: "poweredOn", ip: "10.0.0.5" },
  { id: "vm-2", kind: "vm", name: "db", host: "host-1", powerState: "poweredOff" },
  { id: "vm-3", kind: "vm", name: "app", host: "host-2", powerState: "poweredOn" },
  { id: "datastore-1", kind: "datastore", name: "ds-web" },
  { id: "network-1", kind: "network", name: "VM Network" },
];
const node = (id: string, kind: TreeNode["kind"], name: string, children: TreeNode[] = []): TreeNode => ({
  id,
  kind,
  name,
  children,
});
// The cluster keeps its VMs (DRS root pool), the hosts sit beside them.
const tree: TreeNode[] = [
  node("datacenter-1", "datacenter", "DC", [
    node("domain-c1", "cluster", "Prod", [node("host-1", "host", "esx1"), node("vm-1", "vm", "web")]),
    node("host-2", "host", "esx2", [node("vm-3", "vm", "app")]),
    node("vm-2", "vm", "db"),
    node("datacenter-1/storage", "storageGroup", "Stockages", [node("datastore-1", "datastore", "ds-web")]),
    node("datacenter-1/network", "networkGroup", "Réseaux", [node("network-1", "network", "VM Network")]),
  ]),
];
const task = (key: string, queued: string, state: VsTask["state"] = "success"): VsTask => ({
  key,
  descriptionId: "VirtualMachine.powerOn",
  state,
  queued,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const ipc = new FakeIpc();
  ipc.replies[IPC.hostsList] = [host("a"), host("b")];
  ipc.replies[IPC.hostsStates] = [{ hostId: "a", status: "up" }] satisfies HostState[];
  ipc.replies[IPC.privileges] = {};
  const store = new VsphereStore();
  store.attach(ipc);
  await flush();
  return { ipc, store };
}

const names = (store: VsphereStore) => store.visibleObjects.map((o) => o.name);

describe("VsphereStore", () => {
  it("loads hosts and selects the first one, asking main to watch it", async () => {
    const { ipc, store } = await setup();
    expect(store.hosts.map((h) => h.id)).toEqual(["a", "b"]);
    expect(store.selectedHostId).toBe("a");
    expect(store.states.get("a")?.status).toBe("up");
    expect(ipc.calls(IPC.watchSelect)).toEqual([[IPC.watchSelect, "a"]]);
  });

  it("ignores inventory and tasks of a host that is not selected", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    ipc.emit(IPC.evInventory, "b", [{ id: "vm-9", kind: "vm", name: "late" }], []);
    ipc.emit(IPC.evTasks, "a", [task("task-1", "2026-12-06T10:00:00Z")]);
    ipc.emit(IPC.evTasks, "b", [task("task-2", "2026-12-06T11:00:00Z")]);
    expect(store.objects).toBe(objects);
    expect(store.tree).toBe(tree);
    expect(store.tasks.map((t) => t.key)).toEqual(["task-1"]);
  });

  it("leaves the default uplink portgroups out of the networks offered to VMs", async () => {
    const { ipc, store } = await setup();
    const objs: VsObject[] = [
      ...objects,
      { id: "dvportgroup-1", kind: "network", name: "dvs-DVUplinks-22", netKind: "distributed" },
      { id: "dvportgroup-2", kind: "network", name: "prod", netKind: "distributed" },
      { id: "network-2", kind: "network", name: "x-DVUplinks-1", netKind: "standard" },
    ];
    const t: TreeNode[] = [
      node("datacenter-1", "datacenter", "DC", [
        node("datacenter-1/network", "networkGroup", "Réseaux", [
          node("network-1", "network", "VM Network"),
          node("dvportgroup-1", "network", "dvs-DVUplinks-22"),
          node("dvportgroup-2", "network", "prod"),
          node("network-2", "network", "x-DVUplinks-1"),
        ]),
      ]),
    ];
    ipc.emit(IPC.evInventory, "a", objs, t);
    expect(store.networksOf("network-1").map((n) => n.name)).toEqual(["prod", "VM Network", "x-DVUplinks-1"]);
  });

  it("drops what was shown for the previous host when the selection changes", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    store.selectObject("vm-1");
    store.selectTreeNode("domain-c1");
    store.select("b");
    expect(store.objects).toEqual([]);
    expect(store.tree).toEqual([]);
    expect(store.selectedId).toBeNull();
    expect(store.selectedTreeId).toBeNull();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    expect(store.objects).toEqual([]);
  });

  it("selecting the vCenter already selected keeps what is shown and asks main nothing", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    ipc.emit(IPC.evTasks, "a", [task("task-1", "2026-12-06T10:00:00Z")]);
    store.selectObject("vm-1");
    store.selectTreeNode("domain-c1");
    const selects = ipc.calls(IPC.watchSelect).length;
    store.select("a");
    expect(store.objects).toBe(objects);
    expect(store.tree).toBe(tree);
    expect(store.tasks.map((t) => t.key)).toEqual(["task-1"]);
    expect(store.selectedId).toBe("vm-1");
    expect(store.selectedTreeId).toBe("domain-c1");
    expect(ipc.calls(IPC.watchSelect)).toHaveLength(selects);
  });

  it("lists VMs, hosts, datastores and networks, sorted by type then name, with their displayed parent", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    expect(names(store)).toEqual(["esx1", "esx2", "app", "db", "web", "ds-web", "VM Network"]);
    expect(store.locationOf("vm-1")).toBe("Prod");
    expect(store.locationOf("vm-3")).toBe("esx2");
    expect(store.locationOf("host-1")).toBe("Prod");
    // A datastore sits in the Stockages group: its location is the datacenter.
    expect(store.locationOf("datastore-1")).toBe("DC");
    expect(store.locationOf("datacenter-1")).toBe("");
  });

  it("filters the table to the subtree of the selected tree node", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    // A cluster or host also shows the VMs its hosts run, wherever the tree puts them.
    store.selectTreeNode("domain-c1");
    expect(names(store)).toEqual(["esx1", "db", "web"]);
    store.selectTreeNode("host-1");
    expect(names(store)).toEqual(["esx1", "db", "web"]);
    store.selectTreeNode("datacenter-1/storage");
    expect(names(store)).toEqual(["ds-web"]);
    store.selectTreeNode(null);
    expect(names(store)).toHaveLength(7);
  });

  it("forgets a tree selection whose node disappeared", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    store.selectTreeNode("host-2");
    ipc.emit(IPC.evInventory, "a", objects, [node("datacenter-1", "datacenter", "DC")]);
    expect(store.selectedTreeId).toBeNull();
  });

  it("filters by type and by text, on the name, the location and the address", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    store.setTypeFilter("vm");
    expect(names(store)).toEqual(["app", "db", "web"]);
    store.setFilter("WE");
    expect(names(store)).toEqual(["web"]);
    store.setFilter("10.0.0");
    expect(names(store)).toEqual(["web"]);
    store.setFilter("esx2");
    expect(names(store)).toEqual(["app"]);
    store.setTypeFilter("host");
    expect(names(store)).toEqual(["esx2"]);
    store.setTypeFilter("datastore");
    store.setFilter("");
    expect(names(store)).toEqual(["ds-web"]);
    store.setTypeFilter("network");
    expect(names(store)).toEqual(["VM Network"]);
    store.setTypeFilter("all");
    store.selectTreeNode("domain-c1");
    store.setFilter("web");
    expect(names(store)).toEqual(["web"]);
  });

  describe("privileges", () => {
    beforeEach(() => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    });
    afterEach(() => {
      vi.useRealTimers();
    });

    const ready = async () => {
      const ipc = new FakeIpc();
      ipc.replies[IPC.hostsList] = [host("a"), host("b")];
      ipc.replies[IPC.hostsStates] = [];
      ipc.replies[IPC.privileges] = (_h: string, ids: string[]) =>
        Object.fromEntries(ids.map((id) => [id, { "VirtualMachine.Interact.PowerOn": id !== "vm-3" }]));
      const store = new VsphereStore();
      store.attach(ipc);
      await vi.advanceTimersByTimeAsync(0);
      return { ipc, store };
    };

    it("asks for the selected object and the visible rows in one call, 300 ms after the change", async () => {
      const { ipc, store } = await ready();
      ipc.emit(IPC.evInventory, "a", objects, tree);
      store.selectTreeNode("domain-c1");
      store.selectObject("vm-3");
      await vi.advanceTimersByTimeAsync(299);
      expect(ipc.calls(IPC.privileges)).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      // Datastores and networks have no action: they are not asked for.
      expect(ipc.calls(IPC.privileges)).toEqual([[IPC.privileges, "a", ["vm-3", "host-1", "vm-2", "vm-1"]]]);
      expect(store.missingPrivilege("vm-3", "powerOn")).toBe("VirtualMachine.Interact.PowerOn");
      expect(store.missingPrivilege("vm-1", "powerOn")).toBeUndefined();
      // Not loaded yet: the action stays offered.
      expect(store.missingPrivilege("vm-9", "powerOn")).toBeUndefined();
    });

    it("does not ask again while the ids stay the same, nor once per row", async () => {
      const { ipc, store } = await ready();
      ipc.emit(IPC.evInventory, "a", objects, tree);
      await vi.advanceTimersByTimeAsync(300);
      expect(ipc.calls(IPC.privileges)).toHaveLength(1);
      ipc.emit(IPC.evInventory, "a", [...objects], tree);
      await vi.advanceTimersByTimeAsync(300);
      expect(ipc.calls(IPC.privileges)).toHaveLength(1);
      store.setFilter("w");
      store.setFilter("we");
      store.setFilter("web");
      await vi.advanceTimersByTimeAsync(300);
      expect(ipc.calls(IPC.privileges)).toEqual([
        [IPC.privileges, "a", ["host-1", "host-2", "vm-3", "vm-2", "vm-1"]],
        [IPC.privileges, "a", ["vm-1"]],
      ]);
    });

    it("drops the privileges of the previous host and ignores a late answer", async () => {
      const { ipc, store } = await ready();
      let resolve: (v: unknown) => void = () => undefined;
      ipc.replies[IPC.privileges] = () => new Promise((r) => (resolve = r));
      ipc.emit(IPC.evInventory, "a", objects, tree);
      await vi.advanceTimersByTimeAsync(300);
      store.select("b");
      resolve({ "vm-1": { "VirtualMachine.Interact.PowerOn": false } });
      await vi.advanceTimersByTimeAsync(0);
      expect(store.missingPrivilege("vm-1", "powerOn")).toBeUndefined();
    });
  });

  it("merges task updates by key, newest queued first, 50 at most", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evTasks, "a", [task("task-2", "2026-12-06T10:02:00Z"), task("task-1", "2026-12-06T10:01:00Z")]);
    ipc.emit(IPC.evTasks, "a", [task("task-3", "2026-12-06T10:03:00Z", "running")]);
    expect(store.tasks.map((t) => t.key)).toEqual(["task-3", "task-2", "task-1"]);
    store.mergeTask({ ...task("task-3", "2026-12-06T10:03:00Z"), progress: 100 });
    expect(store.tasks[0]?.state).toBe("success");
    const many = Array.from({ length: 60 }, (_, i) =>
      task(`task-${100 + i}`, `2026-12-06T11:${String(i).padStart(2, "0")}:00Z`),
    );
    ipc.emit(IPC.evTasks, "a", many);
    expect(store.tasks).toHaveLength(50);
    expect(store.tasks[0]?.key).toBe("task-159");
  });

  it("runs actions on the host given by the caller, not on the one selected at call time", async () => {
    const { ipc, store } = await setup();
    ipc.replies[IPC.vmAction] = "task-7";
    ipc.replies[IPC.hostAction] = "task-8";
    store.select("b");
    await expect(store.vmAction("a", "vm-1", "powerOff")).resolves.toBe("task-7");
    await expect(store.hostAction("a", "host-1", "enterMaintenance")).resolves.toBe("task-8");
    expect(ipc.invokes).toContainEqual([IPC.vmAction, "a", "vm-1", "powerOff"]);
    expect(ipc.invokes).toContainEqual([IPC.hostAction, "a", "host-1", "enterMaintenance"]);
  });

  it("unblock asks main to reconnect the host", async () => {
    const { ipc, store } = await setup();
    await store.unblock("a");
    expect(ipc.invokes).toContainEqual([IPC.hostsUnblock, "a"]);
  });

  it("knows the powered-on VMs of a host and whether it is in a cluster", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", [...objects, { id: "domain-s1", kind: "computeResource", name: "esx2" }], tree);
    expect(store.poweredOnVmsOf("host-1")).toBe(1);
    expect(store.inCluster("host-1")).toBe(true);
    expect(store.inCluster("host-2")).toBe(false);
  });

  it("opens one console tab per VM, activates it, and restarts it only once its session ended", async () => {
    const { store } = await setup();
    store.openConsole("a", { id: "vm-1", name: "web" });
    store.setPanelTab("events");
    store.openConsole("a", { id: "vm-1", name: "web" });
    expect(store.consoleTabs).toEqual([
      { key: "a/vm-1", hostId: "a", vmId: "vm-1", vmName: "web", title: "Console : web", gen: 0 },
    ]);
    expect(store.panelTab).toBe("a/vm-1");
    store.consoleEnded("a/vm-1", null);
    store.openConsole("a", { id: "vm-1", name: "web" });
    expect(store.consoleTabs[0]?.gen).toBe(1);
    store.openConsole("a", { id: "vm-1", name: "web" });
    expect(store.consoleTabs[0]?.gen).toBe(1);
  });

  it("closing the active console tab activates its neighbour, then the tasks", async () => {
    const { store } = await setup();
    store.openConsole("a", { id: "vm-1", name: "web" });
    store.openConsole("a", { id: "vm-3", name: "app" });
    store.setPanelTab("a/vm-1");
    store.closeConsole("a/vm-1");
    expect(store.panelTab).toBe("a/vm-3");
    store.setPanelTab("events");
    store.closeConsole("a/vm-3");
    expect(store.panelTab).toBe("events");
    store.openConsole("a", { id: "vm-1", name: "web" });
    store.closeConsole("a/vm-1");
    expect(store.panelTab).toBe("tasks");
    expect(store.consoleTabs).toEqual([]);
  });

  it("keeps the console tabs of the previous vCenter, closes those of a deleted or modified one", async () => {
    const { ipc, store } = await setup();
    store.openConsole("a", { id: "vm-1", name: "web" });
    store.openConsole("b", { id: "vm-7", name: "mail" });
    store.select("b");
    expect(store.consoleTabs.map((t) => t.key)).toEqual(["a/vm-1", "b/vm-7"]);
    store.consoleEnded("b/vm-7", "hote supprime ou modifie");
    expect(store.consoleTabs.map((t) => t.key)).toEqual(["a/vm-1"]);
    store.consoleEnded("a/vm-1", "connexion perdue");
    expect(store.consoleTabs.map((t) => t.key)).toEqual(["a/vm-1"]);
    ipc.replies[IPC.hostsList] = [host("b")];
    await store.reloadHosts();
    expect(store.consoleTabs).toEqual([]);
  });

  it("offers the console only for a powered-on VM whose privilege is not refused", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evInventory, "a", objects, tree);
    const vm1 = store.byId.get("vm-1")!;
    const vm2 = store.byId.get("vm-2")!;
    expect(store.consoleUnavailable(vm1)).toBeUndefined();
    expect(store.consoleUnavailable(vm2)).toBe("VM éteinte");
    runInAction(() => (store.privileges = { "vm-1": { "VirtualMachine.Interact.ConsoleInteract": false } }));
    expect(store.consoleUnavailable(vm1)).toBe("droit manquant : VirtualMachine.Interact.ConsoleInteract");
  });

  describe("openSearchHit", () => {
    const hit = (hostId: string, id = "vm-1", kind: SearchEntry["kind"] = "vm"): SearchEntry => ({
      hostId,
      id,
      name: "web",
      kind,
    });

    it("selects the object on the current host and resets the filters", async () => {
      const { ipc, store } = await setup();
      ipc.emit(IPC.evInventory, "a", objects, tree);
      store.setFilter("zz");
      store.setTypeFilter("host");
      store.selectTreeNode("domain-c1");
      store.openSearchHit(hit("a"));
      expect(store.selectedId).toBe("vm-1");
      expect(store.filter).toBe("");
      expect(store.typeFilter).toBe("all");
      expect(store.selectedTreeId).toBeNull();
      expect(store.pendingOpen).toBeNull();
    });

    it("opens a template", async () => {
      const { ipc, store } = await setup();
      ipc.emit(IPC.evInventory, "a", [{ id: "vm-7", kind: "vm", name: "tpl", template: true }], []);
      store.openSearchHit(hit("a", "vm-7", "template"));
      expect(store.selectedId).toBe("vm-7");
    });

    it("switches host and selects the object once its inventory arrives", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b", "vm-3"));
      expect(store.selectedHostId).toBe("b");
      expect(store.pendingOpen).toEqual({ hostId: "b", id: "vm-3" });
      ipc.emit(IPC.evInventory, "b", objects, tree);
      expect(store.selectedId).toBe("vm-3");
      expect(store.pendingOpen).toBeNull();
    });

    it("gives up when the received inventory lacks the object", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b", "vm-99"));
      ipc.emit(IPC.evInventory, "b", objects, tree);
      expect(store.pendingOpen).toBeNull();
      expect(store.selectedId).toBeNull();
    });

    it("a second hit on the selected host before its inventory arrives is applied when it arrives", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b", "vm-3"));
      store.openSearchHit(hit("b", "vm-1"));
      expect(store.pendingOpen).toEqual({ hostId: "b", id: "vm-1" });
      ipc.emit(IPC.evInventory, "b", objects, tree);
      expect(store.selectedId).toBe("vm-1");
      expect(store.pendingOpen).toBeNull();
    });

    it("a manual select cancels the pending open", async () => {
      const { store } = await setup();
      store.openSearchHit(hit("b"));
      store.select("a");
      expect(store.pendingOpen).toBeNull();
    });

    it("does nothing for an unknown host", async () => {
      const { store } = await setup();
      store.openSearchHit(hit("absent"));
      expect(store.selectedHostId).toBe("a");
      expect(store.pendingOpen).toBeNull();
    });
  });

  describe("searchVms", () => {
    it("returns an empty result without IPC", async () => {
      const store = new VsphereStore();
      expect(await store.searchVms("web")).toEqual({ hits: [], total: 0, hosts: [] });
    });

    it("asks main over vm:search", async () => {
      const { ipc, store } = await setup();
      const result = { hits: [], total: 3, hosts: [] };
      ipc.replies[IPC.vmSearch] = result;
      expect(await store.searchVms("web")).toBe(result);
      expect(ipc.invokes).toContainEqual([IPC.vmSearch, "web"]);
    });
  });
});
