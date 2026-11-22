import { describe, expect, it } from "vitest";
import { IPC } from "../common/types";
import { DockerStore } from "./store";

import type { ContainerStats, ContainerSummary, HostConfig, HostState } from "../common/types";
import type { IpcLike } from "./store";

type Listener = (event: unknown, ...args: any[]) => any;

/** Stand-in for the renderer IPC: records invokes, answers from `replies`, emits to listeners. */
class FakeIpc implements IpcLike {
  invokes: [string, ...unknown[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  replies: Record<string, unknown> = {};
  failures: Record<string, Error> = {};

  async invoke(channel: string, ...args: unknown[]): Promise<unknown> {
    this.invokes.push([channel, ...args]);
    const failure = this.failures[channel];
    if (failure) throw failure;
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

  channels(): string[] {
    return this.invokes.map(([ch]) => ch);
  }
}

const host = (id: string): HostConfig => ({
  id,
  name: id,
  transport: "ssh",
  address: `${id}.lan`,
  port: 22,
  username: "docker",
  auth: "key",
  dockerCommand: "docker system dial-stdio",
  hostKeyFingerprint: "SHA256:x",
});

const container = (id: string, name: string, image: string, state = "running"): ContainerSummary => ({
  id,
  name,
  image,
  state,
  status: state === "running" ? "Up 2 hours" : "Exited (0) 1 hour ago",
  ports: [],
});

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("DockerStore", () => {
  it("filter matches name and image case-insensitively", () => {
    const store = new DockerStore();
    store.containers.set("a", [
      container("1", "Traefik", "traefik:v3"),
      container("2", "db", "Postgres:16"),
      container("3", "web", "nginx"),
    ]);
    store.selected = "a";
    store.filter = "TRAEF";
    expect(store.visibleContainers.map((c) => c.id)).toEqual(["1"]);
    store.filter = "postgres";
    expect(store.visibleContainers.map((c) => c.id)).toEqual(["2"]);
    store.filter = "";
    expect(store.visibleContainers.map((c) => c.id)).toEqual(["1", "2", "3"]);
  });

  it("events update containers and states", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();

    const states: HostState[] = [{ hostId: "a", status: "up", running: 1, total: 2 }];
    ipc.emit(IPC.evHostsState, states);
    ipc.emit(IPC.evContainers, "a", [container("1", "web", "nginx"), container("2", "db", "postgres", "exited")]);

    expect(store.states.get("a")).toEqual(states[0]);
    expect(store.containers.get("a")?.map((c) => c.id)).toEqual(["1", "2"]);
    expect(store.visibleContainers.map((c) => c.id)).toEqual(["1", "2"]);

    ipc.emit(IPC.evHostsState, [{ hostId: "a", status: "down", error: "boom", running: 0, total: 0 }]);
    expect(store.states.get("a")?.status).toBe("down");
  });

  it("attach loads hosts and current states, and selects the first host", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [{ hostId: "b", status: "connecting", running: 0, total: 0 }];
    const store = new DockerStore();
    store.attach(ipc);
    expect(store.hostsLoaded).toBe(false);
    await flush();

    expect(store.hostsLoaded).toBe(true);
    expect(store.hosts.map((h) => h.id)).toEqual(["a", "b"]);
    expect(store.states.get("b")?.status).toBe("connecting");
    expect(store.selected).toBe("a");
    expect(ipc.invokes).toContainEqual([IPC.watchSelect, "a"]);
  });

  it("select sends watch:select and clears previous stats", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();

    const stats: ContainerStats[] = [{ id: "1", cpuPercent: 3, memBytes: 100, memLimit: null }];
    ipc.emit(IPC.evStats, "a", stats);
    expect(store.stats.get("a")?.get("1")?.cpuPercent).toBe(3);

    ipc.invokes = [];
    store.select("b");
    expect(ipc.invokes).toContainEqual([IPC.watchSelect, "b"]);
    expect(ipc.invokes).toContainEqual([IPC.watchRefresh, "b"]);
    expect(store.selected).toBe("b");
    expect(store.stats.size).toBe(0);

    // A late sample of the previous host is ignored.
    ipc.emit(IPC.evStats, "a", stats);
    expect(store.stats.size).toBe(0);

    store.select(null);
    expect(ipc.invokes).toContainEqual([IPC.watchSelect, null]);
    expect(store.selected).toBeNull();
  });

  it("the attach disposer stops following events", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    const dispose = store.attach(ipc);
    await flush();
    dispose();
    ipc.emit(IPC.evContainers, "a", [container("1", "web", "nginx")]);
    expect(store.containers.size).toBe(0);
    expect([...ipc.listeners.values()].every((s) => s.size === 0)).toBe(true);
  });

  it("reloadHosts drops the selection of a removed host", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    store.select("b");
    ipc.replies[IPC.hostsList] = [host("a")];
    await store.reloadHosts();
    expect(store.selected).toBe("a");
  });

  it("containerAction targets the selected host", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    await store.containerAction("c1", "restart");
    expect(ipc.invokes).toContainEqual([IPC.containersAction, "a", "c1", "restart"]);
  });

  it("a failed first load sets loadError instead of loading forever, and a retry clears it", async () => {
    const ipc = new FakeIpc();
    ipc.failures[IPC.hostsList] = new Error("Error invoking remote method 'hosts:list': Error: no handler");
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    expect(store.loadError).toBe("no handler");
    expect(store.hostsLoaded).toBe(false);

    delete ipc.failures[IPC.hostsList];
    ipc.replies[IPC.hostsList] = [host("a")];
    await store.reloadHosts();
    expect(store.loadError).toBeNull();
    expect(store.hostsLoaded).toBe(true);
    expect(store.selected).toBe("a");
  });

  it("a failed watch:select or watch:refresh is surfaced as watchError", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    expect(store.watchError).toBeNull();

    ipc.failures[IPC.watchRefresh] = new Error("unknown host: b");
    store.select("b");
    await flush();
    expect(store.watchError).toBe("unknown host: b");

    delete ipc.failures[IPC.watchRefresh];
    store.select("a");
    expect(store.watchError).toBeNull();
  });

  it("reloadHosts resolving after dispose changes nothing", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    const dispose = store.attach(ipc);
    dispose();
    await flush();
    expect(store.selected).toBeNull();
    expect(store.hostsLoaded).toBe(false);
    expect(ipc.channels()).not.toContain(IPC.watchSelect);
  });

  it("reloadHosts selects the fallback host through watch:select", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    store.select("b");
    ipc.invokes = [];
    ipc.replies[IPC.hostsList] = [host("a")];
    await store.reloadHosts();
    expect(ipc.invokes).toContainEqual([IPC.watchSelect, "a"]);
  });

  it("refresh lists the selected host and reloads hosts and states", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    ipc.invokes = [];
    ipc.replies[IPC.hostsStates] = [{ hostId: "a", status: "up", running: 3, total: 4 }];
    await store.refresh();
    expect(ipc.invokes).toContainEqual([IPC.watchRefresh, "a"]);
    expect(ipc.channels()).toEqual(expect.arrayContaining([IPC.hostsList, IPC.hostsStates]));
    expect(store.states.get("a")?.running).toBe(3);
  });

  it("deleteHost deletes in main, then reloads and moves the selection", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a"), host("b")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    ipc.emit(IPC.evContainers, "a", [container("1", "web", "nginx")]);
    ipc.replies[IPC.hostsList] = [host("b")];
    await store.deleteHost("a");
    expect(ipc.invokes).toContainEqual([IPC.hostsDelete, "a"]);
    expect(store.hosts.map((h) => h.id)).toEqual(["b"]);
    expect(store.containers.has("a")).toBe(false);
    expect(store.selected).toBe("b");
  });

  it("deleteHost rejects with main's error and keeps the host", async () => {
    const ipc = new FakeIpc();
    ipc.replies[IPC.hostsList] = [host("a")];
    ipc.replies[IPC.hostsStates] = [];
    const store = new DockerStore();
    store.attach(ipc);
    await flush();
    ipc.failures[IPC.hostsDelete] = new Error("disk full");
    await expect(store.deleteHost("a")).rejects.toThrow("disk full");
    expect(store.hosts.map((h) => h.id)).toEqual(["a"]);
  });
});
