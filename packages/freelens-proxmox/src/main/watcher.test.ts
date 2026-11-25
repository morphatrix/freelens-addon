import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { HostWatcher } from "./watcher";

import type { HostConfig, HostState, PveResource, PveTask } from "../common/types";
import type { PveTransport } from "./pve/client";

const host = (id: string): HostConfig => ({
  id,
  name: id,
  address: `${id}.lan`,
  port: 8006,
  tokenId: "root@pam!freelens",
});

const upid = (n: number) => `UPID:pve1:0000ABCD:0000000${n}:0000000${n}:qmstart:100:root@pam:`;

interface Call {
  path: string;
  resolve: (v: unknown) => void;
  reject: (e: unknown) => void;
}

/** Transport whose requests stay pending until the test settles them. */
function manual() {
  const calls: Call[] = [];
  const t: PveTransport = {
    openWebSocket: () => Promise.reject(new Error("not implemented")),
    requestRaw: () => Promise.reject(new Error("not implemented")),
    upload: () => Promise.reject(new Error("not implemented")),
    request<T>(_m: string, path: string) {
      return new Promise<T>((resolve, reject) => {
        calls.push({ path, resolve: resolve as (v: unknown) => void, reject });
      });
    },
  };
  return { t, calls };
}

/** Transport answering immediately from a table. */
function table(answers: Record<string, () => unknown>) {
  const seen: string[] = [];
  const t: PveTransport = {
    openWebSocket: () => Promise.reject(new Error("not implemented")),
    requestRaw: () => Promise.reject(new Error("not implemented")),
    upload: () => Promise.reject(new Error("not implemented")),
    async request<T>(_m: string, path: string) {
      seen.push(path);
      const a = answers[path];
      if (!a) throw new Error(`unexpected ${path}`);
      return a() as T;
    },
  };
  return { t, seen };
}

const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(hosts: HostConfig[], transports: Record<string, PveTransport>) {
  const emitted: [string, ...unknown[]][] = [];
  const w = new HostWatcher({
    hosts: () => hosts,
    transport: async (id) => transports[id]!,
    emit: (channel, ...args) => emitted.push([channel, ...args]),
  });
  const on = (ch: string) => emitted.filter((e) => e[0] === ch).map((e) => e.slice(1));
  return { w, emitted, on };
}

describe("HostWatcher", () => {
  it("polls the selected host every 5 s and the others every 30 s", async () => {
    const a = table({
      "/cluster/resources": () => [],
      "/cluster/tasks": () => [],
      "/version": () => ({ version: "8.2" }),
    });
    const b = table({ "/version": () => ({ version: "8.1" }) });
    const { w } = setup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    const aFirst = a.seen.filter((p) => p === "/cluster/resources").length;
    const bFirst = b.seen.length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.seen.filter((p) => p === "/cluster/resources").length).toBe(aFirst + 1);
    expect(b.seen.length).toBe(bFirst);
    await vi.advanceTimersByTimeAsync(25000);
    expect(a.seen.filter((p) => p === "/cluster/resources").length).toBe(aFirst + 6);
    expect(b.seen.length).toBe(bFirst + 1);
    w.stop();
  });

  it("emits resources (unknown types filtered) and the 50 most recent tasks, newest first", async () => {
    const tasks: unknown[] = Array.from({ length: 60 }, (_, i) => ({
      upid: upid(i % 10),
      node: "pve1",
      type: "qmstart",
      id: "100",
      user: "root@pam",
      starttime: 1000 + i,
    }));
    tasks.push({ upid: "garbage", node: "pve1", type: "x", user: "u", starttime: 99999 });
    const a = table({
      "/cluster/resources": () => [
        { id: "qemu/100", type: "qemu", node: "pve1", name: "vm", status: "running", vmid: 100 },
        { id: "sdn/x", type: "sdn", node: "pve1" },
        { id: "pool/p", type: "pool" },
        { id: "network/n", type: "network", node: "pve1" },
      ],
      "/cluster/tasks": () => tasks,
      "/version": () => ({ version: "8.2" }),
    });
    const { w, on } = setup([host("a")], { a: a.t });
    w.start();
    w.select("a");
    await flush();
    const res = on(IPC.evResources)[0]!;
    expect(res[0]).toBe("a");
    expect((res[1] as PveResource[]).map((r) => r.id)).toEqual(["qemu/100"]);
    const ts = on(IPC.evTasks)[0]![1] as PveTask[];
    expect(ts).toHaveLength(50);
    expect(ts[0]!.starttime).toBe(1059);
    expect(ts[49]!.starttime).toBe(1010);
    w.stop();
  });

  it("never has two requests in flight for one host", async () => {
    const m = manual();
    const { w } = setup([host("a")], { a: m.t });
    w.start();
    w.select("a");
    await flush();
    expect(m.calls).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20000);
    expect(m.calls).toHaveLength(1);
    w.refresh();
    await flush();
    expect(m.calls).toHaveLength(1);
    w.stop();
  });

  it("refresh during a poll in flight is followed by a fresh poll", async () => {
    const m = manual();
    const { w } = setup([host("a")], { a: m.t });
    w.start();
    w.select("a");
    await flush();
    void w.refresh();
    await flush();
    expect(m.calls).toHaveLength(1);
    m.calls[0]!.reject(new Error("x"));
    await flush();
    expect(m.calls).toHaveLength(2);
    w.stop();
  });

  it("a rerun requested during a poll is not dropped by a reconfiguration", async () => {
    const m = manual();
    const hosts = [host("a")];
    const { w } = setup(hosts, { a: m.t });
    w.start();
    w.select("a");
    await flush();
    expect(m.calls).toHaveLength(1);
    hosts[0] = { ...host("a"), address: "other.lan" };
    void w.refresh();
    await flush();
    expect(m.calls).toHaveLength(1);
    m.calls[0]!.reject(new Error("x"));
    await flush();
    expect(m.calls).toHaveLength(2);
    w.stop();
  });

  it("survives a throwing emit", async () => {
    const t = table({
      "/cluster/resources": () => [],
      "/cluster/tasks": () => [],
      "/version": () => ({ version: "8" }),
    });
    const w = new HostWatcher({
      hosts: () => [host("a")],
      transport: async () => t.t,
      emit: () => {
        throw new Error("broadcast");
      },
    });
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toMatchObject({ status: "up" });
    w.stop();
  });

  it("goes down with the error then back up, without a tight loop", async () => {
    let fail = true;
    let n = 0;
    const t: PveTransport = {
      openWebSocket: () => Promise.reject(new Error("not implemented")),
      requestRaw: () => Promise.reject(new Error("not implemented")),
      upload: () => Promise.reject(new Error("not implemented")),
      async request<T>(_m: string, path: string) {
        n++;
        if (fail) throw new Error("connect ECONNREFUSED");
        return (path === "/version" ? { version: "8.2" } : []) as T;
      },
    };
    const { w, on } = setup([host("a")], { a: t });
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toMatchObject({ hostId: "a", status: "down", error: "connect ECONNREFUSED" });
    const afterFirst = n;
    await vi.advanceTimersByTimeAsync(4000);
    expect(n).toBe(afterFirst);
    fail = false;
    await vi.advanceTimersByTimeAsync(1500);
    await flush();
    expect(w.states()[0]).toMatchObject({ status: "up" });
    expect(w.states()[0]!.error).toBeUndefined();
    const states = on(IPC.evHostsState).map((a) => (a[0] as HostState[])[0]!.status);
    expect(states).toContain("down");
    expect(states.at(-1)).toBe("up");
    w.stop();
  });

  it("ignores a late response of the previously selected host", async () => {
    const ma = manual();
    const b = table({
      "/cluster/resources": () => [{ id: "node/b", type: "node", node: "b", status: "online" }],
      "/cluster/tasks": () => [],
      "/version": () => ({ version: "8" }),
    });
    const { w, on } = setup([host("a"), host("b")], { a: ma.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    w.select("b");
    await flush();
    ma.calls[0]!.resolve([{ id: "node/a", type: "node", node: "a", status: "online" }]);
    await flush();
    await vi.advanceTimersByTimeAsync(0);
    const hostsEmitted = on(IPC.evResources).map((a) => a[0]);
    expect(hostsEmitted).not.toContain("a");
    expect(hostsEmitted).toContain("b");
    w.stop();
  });

  it("deselects and stops polling a deleted host", async () => {
    const a = table({
      "/cluster/resources": () => [],
      "/cluster/tasks": () => [],
      "/version": () => ({ version: "8" }),
    });
    const hosts = [host("a")];
    const emitted: unknown[][] = [];
    const w = new HostWatcher({
      hosts: () => hosts,
      transport: async () => a.t,
      emit: (...x) => emitted.push(x),
    });
    w.start();
    w.select("a");
    await flush();
    hosts.length = 0;
    w.refresh();
    await flush();
    const n = a.seen.length;
    await vi.advanceTimersByTimeAsync(60000);
    expect(a.seen.length).toBe(n);
    expect(w.states()).toEqual([]);
    w.stop();
  });
});
