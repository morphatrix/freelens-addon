import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entriesFromResources } from "../common/search";
import { IPC } from "../common/types";
import { parseResources } from "../common/validate";
import { HostWatcher, INDEX_INTERVAL_MS, MAINTAIN_INTERVAL_MS } from "./watcher";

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

const VM_RAW = [
  { id: "qemu/100", type: "qemu", node: "pve1", name: "web-1", status: "running", vmid: 100 },
  { id: "node/pve1", type: "node", node: "pve1", status: "online" },
];

function indexSetup(hosts: HostConfig[], transports: Record<string, PveTransport>) {
  const clock = { now: 1_000_000 };
  const log: string[] = [];
  const at = new Map<string, number>();
  const index = {
    set: vi.fn((id: string, _entries: unknown, when: number) => {
      log.push(`set:${id}`);
      at.set(id, when);
    }),
    drop: vi.fn((id: string) => {
      log.push(`drop:${id}`);
      at.delete(id);
    }),
    indexedAt: vi.fn((id: string) => at.get(id)),
  };
  const emitted: [string, ...unknown[]][] = [];
  const w = new HostWatcher({
    hosts: () => hosts,
    transport: async (id) => transports[id]!,
    emit: (channel, ...args) => emitted.push([channel, ...args]),
    index,
    now: () => clock.now,
  });
  return { w, index, clock, log, emitted };
}

const selectedAnswers = {
  "/cluster/resources": () => VM_RAW,
  "/cluster/tasks": () => [],
  "/version": () => ({ version: "8.2" }),
};

describe("HostWatcher search index", () => {
  it("alimente l index a chaque poll de l hote selectionne", async () => {
    const a = table(selectedAnswers);
    const { w, index, clock } = indexSetup([host("h1")], { h1: a.t });
    w.start();
    w.select("h1");
    await flush();
    const expected = entriesFromResources("h1", parseResources(VM_RAW));
    expect(index.set).toHaveBeenCalledWith("h1", expected, clock.now);
    expect(expected).toHaveLength(1);
    clock.now += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(index.set).toHaveBeenLastCalledWith("h1", expected, clock.now);
    w.stop();
  });

  it("lit l inventaire d un hote non selectionne une fois par INDEX_INTERVAL_MS", async () => {
    const a = table(selectedAnswers);
    const b = table({ "/cluster/resources": () => VM_RAW, "/version": () => ({ version: "8.1" }) });
    const { w, clock, emitted } = indexSetup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    expect(b.seen).toEqual(["/cluster/resources", "/version"]);
    expect(emitted.filter((e) => e[0] === IPC.evResources && e[1] === "b")).toEqual([]);
    b.seen.length = 0;
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.seen).toEqual(["/version"]);
    b.seen.length = 0;
    clock.now += INDEX_INTERVAL_MS - 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.seen).toEqual(["/cluster/resources", "/version"]);
    w.stop();
  });

  it("refresh force la relecture d index", async () => {
    const a = table(selectedAnswers);
    const b = table({ "/cluster/resources": () => VM_RAW, "/version": () => ({ version: "8.1" }) });
    const { w } = indexSetup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    b.seen.length = 0;
    await w.refresh();
    await flush();
    expect(b.seen).toEqual(["/cluster/resources", "/version"]);
    w.stop();
  });

  it("hote supprime ou reconfigure : index.drop", async () => {
    const a = table(selectedAnswers);
    const b = table({ "/cluster/resources": () => VM_RAW, "/version": () => ({ version: "8.1" }) });
    const hosts = [host("h1"), host("h2")];
    const { w, index, log } = indexSetup(hosts, { h1: a.t, h2: b.t });
    w.start();
    w.select("h1");
    await flush();
    log.length = 0;
    hosts[0] = { ...host("h1"), address: "other.lan" };
    await w.refresh();
    await flush();
    expect(index.drop).toHaveBeenCalledWith("h1");
    expect(log.indexOf("drop:h1")).toBe(0);
    expect(log).toContain("set:h1");
    hosts.splice(1, 1);
    await w.refresh();
    expect(index.drop).toHaveBeenCalledWith("h2");
    w.stop();
  });

  it("echec de la lecture de fond : hote down, index conserve", async () => {
    const a = table(selectedAnswers);
    const b = table({
      "/cluster/resources": () => {
        throw new Error("boom");
      },
      "/version": () => ({ version: "8.1" }),
    });
    const { w, index } = indexSetup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    expect(w.states().find((s) => s.hostId === "b")).toMatchObject({ status: "down", error: "boom" });
    expect(index.drop).not.toHaveBeenCalled();
    w.stop();
  });

  it("apres un echec de lecture de fond : /version seul a +30 s, relecture a +300 s", async () => {
    const a = table(selectedAnswers);
    const b = table({
      "/cluster/resources": () => {
        throw new Error("boom");
      },
      "/version": () => ({ version: "8.1" }),
    });
    const { w, clock } = indexSetup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    expect(b.seen).toEqual(["/cluster/resources"]);
    b.seen.length = 0;
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.seen).toEqual(["/version"]);
    b.seen.length = 0;
    for (let i = 0; i < 8; i++) {
      clock.now += 30_000;
      await vi.advanceTimersByTimeAsync(30_000);
    }
    expect(b.seen.filter((p) => p === "/cluster/resources")).toEqual([]);
    clock.now += 30_000;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(b.seen.filter((p) => p === "/cluster/resources")).toHaveLength(1);
    w.stop();
  });

  it("a refresh during a background read is not lost", async () => {
    const a = table(selectedAnswers);
    const b = manual();
    const { w } = indexSetup([host("a"), host("b")], { a: a.t, b: b.t });
    w.start();
    w.select("a");
    await flush();
    expect(b.calls.map((c) => c.path)).toEqual(["/cluster/resources"]);
    void w.refresh();
    b.calls[0]!.resolve(VM_RAW);
    await flush();
    b.calls[1]!.resolve({ version: "8.1" });
    await flush();
    const reads = b.calls.filter((c) => c.path === "/cluster/resources");
    expect(reads).toHaveLength(2);
    w.stop();
  });
});

describe("HostWatcher fallback maintenance", () => {
  const FP = Array.from({ length: 32 }, () => "AB").join(":");

  function maintainSetup(
    hosts: HostConfig[],
    transports: Record<string, PveTransport>,
    via?: () => string | undefined,
    warning?: () => string | undefined,
  ) {
    const clock = { now: 1_000_000 };
    const maintain = vi.fn(async (_id: string) => undefined);
    const index = { set: vi.fn(), drop: vi.fn(), indexedAt: vi.fn(() => clock.now) };
    const transport = vi.fn(async (id: string) => transports[id]!);
    const w = new HostWatcher({
      hosts: () => hosts,
      transport,
      emit: () => undefined,
      index,
      now: () => clock.now,
      maintain,
      ...(via ? { via } : {}),
      ...(warning ? { warning } : {}),
    });
    return { w, clock, maintain, index, transport };
  }

  it("calls maintain after the first successful poll and then every 5 min", async () => {
    const a = table(selectedAnswers);
    const { w, clock, maintain } = maintainSetup([host("a")], { a: a.t });
    w.start();
    w.select("a");
    await flush();
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(maintain).toHaveBeenCalledWith("a");
    for (let i = 0; i < 59; i++) {
      clock.now += 5000;
      await vi.advanceTimersByTimeAsync(5000);
    }
    expect(maintain).toHaveBeenCalledTimes(1);
    clock.now += 5000;
    await vi.advanceTimersByTimeAsync(5000);
    expect(clock.now - 1_000_000).toBe(MAINTAIN_INTERVAL_MS);
    expect(maintain).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("does not call maintain after a failed poll", async () => {
    const a = table({
      "/version": () => {
        throw new Error("down");
      },
    });
    const { w, maintain } = maintainSetup([host("a")], { a: a.t });
    w.start();
    await flush();
    expect(w.states()[0]).toMatchObject({ status: "down" });
    expect(maintain).not.toHaveBeenCalled();
    w.stop();
  });

  it("a failing maintain does not mark the host down", async () => {
    const a = table(selectedAnswers);
    const { w, maintain } = maintainSetup([host("a")], { a: a.t });
    maintain.mockRejectedValue(new Error("boom"));
    w.start();
    w.select("a");
    await flush();
    expect(maintain).toHaveBeenCalledTimes(1);
    expect(w.states()[0]).toMatchObject({ status: "up" });
    w.stop();
  });

  it("learned fallbacks do not restart the host", async () => {
    const a = table(selectedAnswers);
    const hosts = [host("a")];
    const { w, index } = maintainSetup(hosts, { a: a.t });
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toMatchObject({ status: "up" });
    const reads = a.seen.length;
    hosts[0] = {
      ...host("a"),
      primaryNode: "pve1",
      fallbacks: [{ node: "pve2", address: "10.0.0.2", fingerprint: FP }],
    };
    const done = w.refresh();
    expect(w.states()[0]).toMatchObject({ status: "up", version: "8.2" });
    await done;
    await flush();
    expect(index.drop).not.toHaveBeenCalled();
    expect(w.states()[0]).toMatchObject({ status: "up", version: "8.2" });
    expect(a.seen.length).toBeGreaterThan(reads);
    w.stop();
  });

  it("reports via when a fallback is active", async () => {
    const a = table(selectedAnswers);
    let via: string | undefined = "pve2";
    const { w } = maintainSetup([host("a")], { a: a.t }, () => via);
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toEqual({ hostId: "a", status: "up", version: "8.2", via: "pve2" });
    via = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    expect(w.states()[0]).toEqual({ hostId: "a", status: "up", version: "8.2" });
    w.stop();
  });

  it("reports a certificate warning in the up state, also while another node serves", async () => {
    const a = table(selectedAnswers);
    let warning: string | undefined = "pve2 : certificat change";
    const { w } = maintainSetup(
      [host("a")],
      { a: a.t },
      () => "pve3",
      () => warning,
    );
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toEqual({
      hostId: "a",
      status: "up",
      version: "8.2",
      via: "pve3",
      warning: "pve2 : certificat change",
    });
    warning = undefined;
    await vi.advanceTimersByTimeAsync(5000);
    expect(w.states()[0]).toEqual({ hostId: "a", status: "up", version: "8.2", via: "pve3" });
    w.stop();
  });
});
