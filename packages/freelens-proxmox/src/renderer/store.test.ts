import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { ProxmoxStore } from "./store";

import type { SearchEntry } from "../common/search";
import type { HostConfig, HostState, PveResource, PveTask } from "../common/types";
import type { IpcLike } from "./store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...unknown[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  replies: Record<string, unknown> = {};

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invokes.push([channel, ...args]);
    return this.replies[channel];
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
}

const host = (id: string): HostConfig => ({ id, name: id, address: `${id}.lan`, port: 8006, tokenId: "a@pve!t" });
const res = (type: PveResource["type"], name: string, vmid?: number, node = "pve1"): PveResource => ({
  id: vmid ? `${type}/${vmid}` : `${type}/${node}/${name}`,
  type,
  node,
  name,
  status: "running",
  ...(vmid ? { vmid } : {}),
});
const task = (n: number): PveTask => ({
  upid: `UPID:pve1:0000000${n}:00000001:00000001:qmstart:100:root@pam:`,
  node: "pve1",
  type: "qmstart",
  id: "100",
  user: "root@pam",
  starttime: n,
});
const flush = () => new Promise((r) => setTimeout(r, 0));

async function setup() {
  const ipc = new FakeIpc();
  ipc.replies[IPC.hostsList] = [host("a"), host("b")];
  ipc.replies[IPC.hostsStates] = [{ hostId: "a", status: "up" }] satisfies HostState[];
  const store = new ProxmoxStore();
  store.attach(ipc);
  await flush();
  return { ipc, store };
}

describe("ProxmoxStore", () => {
  it("loads hosts and selects the first one, asking main to watch it", async () => {
    const { ipc, store } = await setup();
    expect(store.hosts.map((h) => h.id)).toEqual(["a", "b"]);
    expect(store.selectedHostId).toBe("a");
    expect(store.states.get("a")?.status).toBe("up");
    expect(ipc.invokes).toContainEqual([IPC.watchSelect, "a"]);
  });

  it("select asks main to watch once, without an extra refresh", async () => {
    const { ipc, store } = await setup();
    ipc.invokes.length = 0;
    store.select("b");
    expect(ipc.invokes).toEqual([[IPC.watchSelect, "b"]]);
  });

  it("ignores resources and tasks of a host that is not selected", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evResources, "a", [res("qemu", "vm", 100)]);
    ipc.emit(IPC.evResources, "b", [res("qemu", "late", 101)]);
    ipc.emit(IPC.evTasks, "a", [task(1)]);
    ipc.emit(IPC.evTasks, "b", [task(2), task(3)]);
    expect(store.resources.map((r) => r.name)).toEqual(["vm"]);
    expect(store.tasks).toHaveLength(1);
  });

  it("clears resources, tasks and selection when the host changes", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evResources, "a", [res("qemu", "vm", 100)]);
    store.selectResource("qemu/100");
    store.select("b");
    expect(store.resources).toEqual([]);
    expect(store.tasks).toEqual([]);
    expect(store.selectedResourceId).toBeNull();
    ipc.emit(IPC.evResources, "a", [res("qemu", "stale", 100)]);
    expect(store.resources).toEqual([]);
  });

  it("sorts by type then vmid and filters by text and type", async () => {
    const { ipc, store } = await setup();
    ipc.emit(IPC.evResources, "a", [
      res("storage", "local"),
      res("lxc", "web", 200),
      res("qemu", "db", 150),
      res("node", "pve1"),
      res("qemu", "app", 100),
    ]);
    expect(store.visibleResources.map((r) => r.name)).toEqual(["pve1", "app", "db", "web", "local"]);
    store.setTypeFilter("qemu");
    expect(store.visibleResources.map((r) => r.name)).toEqual(["app", "db"]);
    store.setTypeFilter("all");
    store.setFilter("WE");
    expect(store.visibleResources.map((r) => r.name)).toEqual(["web"]);
    store.setFilter("150");
    expect(store.visibleResources.map((r) => r.name)).toEqual(["db"]);
  });

  it("limits tasks to the 50 latest, newest first", async () => {
    const { ipc, store } = await setup();
    const many = Array.from({ length: 60 }, (_, i) => ({ ...task(1), upid: `u${i}`, starttime: i }));
    ipc.emit(IPC.evTasks, "a", many);
    expect(store.tasks).toHaveLength(50);
    expect(store.tasks[0]?.starttime).toBe(59);
  });

  it("guestAction invokes main for the selected host and returns the upid", async () => {
    const { ipc, store } = await setup();
    ipc.replies[IPC.guestAction] = "UPID:x";
    const upid = await store.guestAction(res("qemu", "vm", 100), "start");
    expect(upid).toBe("UPID:x");
    expect(ipc.invokes).toContainEqual([IPC.guestAction, "a", "pve1", "qemu", 100, "start"]);
  });

  describe("openSearchHit", () => {
    const hit = (hostId: string, id = "qemu/100"): SearchEntry => ({
      hostId,
      id,
      name: "web",
      kind: "qemu",
      node: "pve1",
      vmid: 100,
      status: "running",
    });

    it("selects the resource on the current host", async () => {
      const { ipc, store } = await setup();
      ipc.emit(IPC.evResources, "a", [res("qemu", "web", 100)]);
      store.setFilter("zz");
      store.setTypeFilter("lxc");
      store.openSearchHit(hit("a"));
      expect(store.selectedResourceId).toBe("qemu/100");
      expect(store.filter).toBe("");
      expect(store.typeFilter).toBe("all");
      expect(store.pendingOpen).toBeNull();
    });

    it("switches host and selects the resource once its list arrives", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b"));
      expect(store.selectedHostId).toBe("b");
      expect(store.pendingOpen).toEqual({ hostId: "b", id: "qemu/100" });
      ipc.emit(IPC.evResources, "b", [res("qemu", "web", 100)]);
      expect(store.selectedResourceId).toBe("qemu/100");
      expect(store.pendingOpen).toBeNull();
    });

    it("gives up when the received list lacks the resource", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b"));
      ipc.emit(IPC.evResources, "b", [res("qemu", "other", 101)]);
      expect(store.pendingOpen).toBeNull();
      expect(store.selectedResourceId).toBeNull();
    });

    it("a second hit on the selected host before its list arrives is applied when it arrives", async () => {
      const { ipc, store } = await setup();
      store.openSearchHit(hit("b", "qemu/100"));
      store.openSearchHit(hit("b", "qemu/101"));
      expect(store.pendingOpen).toEqual({ hostId: "b", id: "qemu/101" });
      ipc.emit(IPC.evResources, "b", [res("qemu", "web", 100), res("qemu", "other", 101)]);
      expect(store.selectedResourceId).toBe("qemu/101");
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
      const store = new ProxmoxStore();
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
