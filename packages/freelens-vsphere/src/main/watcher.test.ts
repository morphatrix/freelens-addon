import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { entriesFromInventory } from "../common/search";
import { IPC } from "../common/types";
import { SearchIndex } from "./search-index";
import { VimFault } from "./vim/soap";
import { HostWatcher, INDEX_INTERVAL_MS } from "./watcher";

import type { HostConfig, HostState, TreeNode, VsObject, VsTask } from "../common/types";
import type { ServiceContent } from "./vim/session";
import type { HostWatcherDeps, WatchedSession, WatcherApi } from "./watcher";

const host = (id: string): HostConfig => ({
  id,
  name: id,
  address: `${id}.lan`,
  port: 443,
  username: "adm@corp.lan",
});

const sc = {
  about: { fullName: "VMware vCenter Server 8.0.3", version: "8.0.3", build: "24322831", apiVersion: "8.0.3.0" },
} as ServiceContent;

/** Session double: login succeeds unless told otherwise, and then mimics VimSession's anti-lockout flags. */
function session(loginFails?: "invalid" | "timeout") {
  const s = {
    authRefused: false,
    loginBlocked: false,
    loginError: undefined as string | undefined,
    key: "",
    logins: 0,
    sessionKey: () => s.key,
    serviceContent: async () => sc,
    call: vi.fn(async () => {
      throw new Error("not used");
    }),
    login: vi.fn(async () => {
      s.logins++;
      if (loginFails === "invalid") {
        s.authRefused = true;
        s.loginBlocked = true;
        s.loginError = "identifiants refuses";
        throw new VimFault("InvalidLogin");
      }
      if (loginFails === "timeout") {
        s.loginBlocked = true;
        s.loginError = "timeout";
        throw new Error("timeout");
      }
      s.key = "k";
    }),
  };
  return s;
}

type Pending = { resolve: (v?: unknown) => void; reject: (e: unknown) => void };

/** Api double: records every request; answers immediately, or keeps it pending when manual is set. */
function api(opts: { manual?: boolean; inventory?: () => VsObject[]; tasks?: () => VsTask[]; time?: () => void } = {}) {
  const log: string[] = [];
  const pending: Pending[] = [];
  const answer = <T>(name: string, value: () => T): Promise<T> => {
    log.push(name);
    if (opts.manual) {
      return new Promise<T>((resolve, reject) => {
        pending.push({ resolve: () => resolve(value()), reject });
      });
    }
    try {
      return Promise.resolve(value());
    } catch (e) {
      return Promise.reject(e);
    }
  };
  let views = 0;
  const a: WatcherApi = {
    createView: () => answer("view", () => `session[x]v${++views}`),
    inventory: (_s, view) => answer(`inventory ${view}`, opts.inventory ?? (() => [])),
    tasks: () => answer("tasks", opts.tasks ?? (() => [])),
    currentTime: () => answer("time", opts.time ?? (() => undefined)),
  };
  return { a, log, pending };
}

const flush = async () => {
  for (let i = 0; i < 30; i++) await Promise.resolve();
};

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

function setup(
  hosts: HostConfig[],
  sessions: Record<string, WatchedSession>,
  apis: Record<string, WatcherApi>,
  extra: Partial<HostWatcherDeps> = {},
) {
  const emitted: [string, ...unknown[]][] = [];
  let current = "";
  const w = new HostWatcher({
    hosts: () => hosts,
    session: async (id) => {
      current = id;
      return sessions[id]!;
    },
    emit: (channel, ...args) => emitted.push([channel, ...args]),
    api: {
      createView: (s) => apis[current]!.createView(s),
      inventory: (s, v) => apis[current]!.inventory(s, v),
      tasks: (s) => apis[current]!.tasks(s),
      currentTime: (s) => apis[current]!.currentTime(s),
    },
    ...extra,
  });
  const on = (ch: string) => emitted.filter((e) => e[0] === ch).map((e) => e.slice(1));
  return { w, emitted, on };
}

/** Watcher with one api per host, routed by the session object (robust to interleaved polls). */
function setupBySession(
  hosts: HostConfig[],
  pairs: Record<string, { s: WatchedSession; a: WatcherApi }>,
  extra: Partial<HostWatcherDeps> = {},
) {
  const emitted: [string, ...unknown[]][] = [];
  const route = (s: WatchedSession) => Object.values(pairs).find((p) => p.s === s)!.a;
  const w = new HostWatcher({
    hosts: () => hosts,
    session: async (id) => pairs[id]!.s,
    emit: (channel, ...args) => emitted.push([channel, ...args]),
    api: {
      createView: (s) => route(s).createView(s),
      inventory: (s, v) => route(s).inventory(s, v),
      tasks: (s) => route(s).tasks(s),
      currentTime: (s) => route(s).currentTime(s),
    },
    ...extra,
  });
  const on = (ch: string) => emitted.filter((e) => e[0] === ch).map((e) => e.slice(1));
  return { w, on };
}

const task = (key: string, queued: string, state: VsTask["state"] = "running"): VsTask => ({
  key,
  descriptionId: "VirtualMachine.powerOn",
  state,
  queued,
});

describe("HostWatcher", () => {
  it("polls the selected host every 5 s (inventory and tasks) and the others every 30 s (CurrentTime)", async () => {
    const a = api();
    const b = api();
    const { w } = setupBySession([host("a"), host("b")], { a: { s: session(), a: a.a }, b: { s: session(), a: b.a } });
    w.start();
    w.select("a");
    await flush();
    const inv = () => a.log.filter((l) => l.startsWith("inventory")).length;
    const aFirst = inv();
    const bFirst = b.log.length;
    expect(aFirst).toBeGreaterThan(0);
    await vi.advanceTimersByTimeAsync(5000);
    expect(inv()).toBe(aFirst + 1);
    expect(b.log.length).toBe(bFirst);
    await vi.advanceTimersByTimeAsync(25000);
    expect(inv()).toBe(aFirst + 6);
    expect(b.log.filter((l) => l === "time").length).toBe(bFirst + 1);
    expect(b.log.some((l) => l.startsWith("inventory"))).toBe(false);
    w.stop();
  });

  it("emits inventory with its tree, and up with version, build and api version", async () => {
    const objs: VsObject[] = [{ id: "datacenter-1", kind: "datacenter", name: "DC" }];
    const a = api({ inventory: () => objs });
    const { w, on } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    w.select("a");
    await flush();
    const ev = on(IPC.evInventory).at(-1)!;
    expect(ev[0]).toBe("a");
    expect(ev[1]).toEqual(objs);
    expect((ev[2] as TreeNode[])[0]).toMatchObject({ id: "datacenter-1" });
    expect(w.states()[0]).toEqual({
      hostId: "a",
      status: "up",
      version: "8.0.3",
      build: "24322831",
      apiVersion: "8.0.3.0",
    });
    w.stop();
  });

  it("logs in once before the first request, then reuses the session", async () => {
    const s = session();
    const a = api();
    const { w } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    await flush();
    await vi.advanceTimersByTimeAsync(60000);
    expect(s.logins).toBe(1);
    expect(a.log.filter((l) => l === "time").length).toBe(3);
    w.stop();
  });

  it("never has two requests in flight for one host", async () => {
    const a = api({ manual: true });
    const { w } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    w.select("a");
    await flush();
    expect(a.log).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(20000);
    void w.refresh();
    await flush();
    expect(a.log).toHaveLength(1);
    w.stop();
  });

  it("goes down on an error, then up again", async () => {
    let fail = true;
    const a = api({
      time: () => {
        if (fail) throw new Error("connexion impossible: ECONNREFUSED");
      },
    });
    const { w, on } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    await flush();
    expect(w.states()[0]).toEqual({ hostId: "a", status: "down", error: "connexion impossible: ECONNREFUSED" });
    fail = false;
    await vi.advanceTimersByTimeAsync(30000);
    expect(w.states()[0]).toMatchObject({ hostId: "a", status: "up" });
    const statuses = on(IPC.evHostsState).map((e) => (e[0] as HostState[])[0]?.status);
    expect(statuses).toEqual(["connecting", "down", "up"]);
    w.stop();
  });

  it("InvalidLogin puts the host in auth and no request follows, not even CurrentTime", async () => {
    const s = session("invalid");
    const a = api();
    const { w } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toEqual({ hostId: "a", status: "auth", error: "identifiants refuses" });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    w.select(undefined);
    w.select("a");
    await w.refresh();
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(s.logins).toBe(1);
    expect(s.login).toHaveBeenCalledTimes(1);
    expect(a.log).toEqual([]);
    expect(s.call).not.toHaveBeenCalled();
    w.stop();
  });

  it("any other failed login blocks too, with its cause", async () => {
    const s = session("timeout");
    const a = api();
    const { w } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    await flush();
    expect(w.states()[0]).toEqual({
      hostId: "a",
      status: "auth",
      error: "connexion bloquee apres un echec de login : timeout",
    });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(s.logins).toBe(1);
    expect(a.log).toEqual([]);
    w.stop();
  });

  it("a session already blocked (by an action) gets no request at all", async () => {
    const s = session();
    s.authRefused = true;
    s.loginBlocked = true;
    s.loginError = "identifiants refuses";
    const a = api();
    const { w } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    await flush();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(w.states()[0]).toMatchObject({ status: "auth" });
    expect(s.login).not.toHaveBeenCalled();
    expect(a.log).toEqual([]);
    w.stop();
  });

  it("a session blocked during a poll in an error puts the host in auth, not down", async () => {
    const s = session();
    const a = api({
      time: () => {
        s.authRefused = true;
        s.loginBlocked = true;
        s.loginError = "identifiants refuses";
        throw new VimFault("InvalidLogin");
      },
    });
    const { w } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    await flush();
    expect(w.states()[0]).toEqual({ hostId: "a", status: "auth", error: "identifiants refuses" });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(a.log).toEqual(["time"]);
    w.stop();
  });

  it("invalidate drops the answer of a poll in flight without changing the state", async () => {
    const a = api({ manual: true, inventory: () => [{ id: "vm-1", kind: "vm", name: "old" }] });
    const { w, on } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    w.select("a");
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    expect(a.log.at(-1)).toMatch(/^inventory/);
    const state = w.states()[0];
    w.invalidate("a");
    expect(w.states()[0]).toEqual(state);
    a.pending.shift()!.resolve();
    await flush();
    expect(on(IPC.evInventory)).toEqual([]);
    expect(on(IPC.evTasks)).toEqual([]);
    w.stop();
  });

  it("unblock drops the answer of a poll in flight", async () => {
    const a = api({ manual: true, inventory: () => [{ id: "vm-1", kind: "vm", name: "old" }] });
    const { w, on } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    w.select("a");
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    w.unblock("a");
    a.pending.shift()!.resolve();
    await flush();
    expect(on(IPC.evInventory)).toEqual([]);
    w.stop();
  });

  it("unblock goes back to connecting and polls at once", async () => {
    const s = session("invalid");
    const a = api();
    const { w, on } = setup([host("a")], { a: s }, { a: a.a });
    w.start();
    await flush();
    expect(w.states()[0]?.status).toBe("auth");
    s.login.mockImplementation(async () => {
      s.logins++;
      s.key = "k";
    });
    s.authRefused = false;
    s.loginBlocked = false;
    s.loginError = undefined;
    w.unblock("a");
    expect(w.states()[0]).toEqual({ hostId: "a", status: "connecting" });
    await flush();
    expect(s.logins).toBe(2);
    expect(a.log).toEqual(["time"]);
    expect(w.states()[0]?.status).toBe("up");
    await vi.advanceTimersByTimeAsync(30000);
    expect(a.log).toEqual(["time", "time"]);
    expect(on(IPC.evHostsState).map((e) => (e[0] as HostState[])[0]?.status)).toEqual([
      "connecting",
      "auth",
      "connecting",
      "up",
    ]);
    w.stop();
  });

  it("ignores the late inventory of a host that is no longer selected", async () => {
    const a = api({ manual: true, inventory: () => [{ id: "vm-1", kind: "vm", name: "late" }] });
    const b = api();
    const { w, on } = setupBySession([host("a"), host("b")], {
      a: { s: session(), a: a.a },
      b: { s: session(), a: b.a },
    });
    w.start();
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    w.select("a");
    await flush();
    a.pending.shift()!.resolve();
    await flush();
    expect(a.log.at(-1)).toMatch(/^inventory/);
    w.select("b");
    a.pending.shift()!.resolve();
    await flush();
    expect(on(IPC.evInventory).filter((e) => e[0] === "a")).toEqual([]);
    expect(on(IPC.evTasks).filter((e) => e[0] === "a")).toEqual([]);
    w.stop();
  });

  it("merges tasks by key with the previous ones and keeps the 50 most recent by queued", async () => {
    let round = 0;
    const iso = (n: number) => new Date(Date.UTC(2026, 11, 6, 0, 0, n)).toISOString();
    const a = api({
      tasks: () => {
        round++;
        if (round === 1) return [task("task-1", iso(1)), task("task-2", iso(2))];
        if (round === 2) return [task("task-2", iso(2), "success"), task("task-3", iso(3))];
        return Array.from({ length: 55 }, (_, i) => task(`task-${100 + i}`, iso(100 + i)));
      },
    });
    const { w, on } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    await flush();
    w.select("a");
    await flush();
    await vi.advanceTimersByTimeAsync(5000);
    const second = on(IPC.evTasks).at(-1)![1] as VsTask[];
    expect(second.map((t) => [t.key, t.state])).toEqual([
      ["task-3", "running"],
      ["task-2", "success"],
      ["task-1", "running"],
    ]);
    await vi.advanceTimersByTimeAsync(5000);
    const third = on(IPC.evTasks).at(-1)![1] as VsTask[];
    expect(third).toHaveLength(50);
    expect(third[0]!.key).toBe("task-154");
    expect(third[49]!.key).toBe("task-105");
    w.stop();
  });

  it("recreates the container view once when it is lost (ManagedObjectNotFound), in the same tick", async () => {
    let lost = false;
    const s = session();
    const a = api();
    const { w, on } = setup(
      [host("a")],
      { a: s },
      {
        a: {
          ...a.a,
          inventory: (sess, view) => {
            if (lost && view === "session[x]v1") {
              a.log.push(`inventory ${view}`);
              return Promise.reject(new VimFault("ManagedObjectNotFound"));
            }
            return a.a.inventory(sess, view);
          },
        },
      },
    );
    w.start();
    w.select("a");
    await flush();
    expect(a.log.filter((l) => l === "view")).toHaveLength(1);
    lost = true;
    const before = on(IPC.evInventory).length;
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.log.filter((l) => l === "view")).toHaveLength(2);
    expect(a.log.slice(-4, -1)).toEqual(["inventory session[x]v1", "view", "inventory session[x]v2"]);
    expect(on(IPC.evInventory).length).toBe(before + 1);
    expect(w.states()[0]?.status).toBe("up");
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.log.filter((l) => l === "view")).toHaveLength(2);
    w.stop();
  });

  it("does not loop when the recreated view is lost too", async () => {
    const a = api();
    const { w } = setup(
      [host("a")],
      { a: session() },
      {
        a: {
          ...a.a,
          inventory: () => {
            a.log.push("inventory");
            return Promise.reject(new VimFault("ManagedObjectNotFound"));
          },
        },
      },
    );
    w.start();
    await flush();
    w.select("a");
    await flush();
    expect(a.log.filter((l) => l === "view")).toHaveLength(2);
    expect(a.log.filter((l) => l === "inventory")).toHaveLength(2);
    expect(w.states()[0]?.status).toBe("down");
    w.stop();
  });

  it("a new session object gets its own view", async () => {
    const sessions: Record<string, WatchedSession> = { a: session() };
    const a = api();
    const { w } = setup([host("a")], sessions, { a: a.a });
    w.start();
    w.select("a");
    await flush();
    sessions.a = session();
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.log.filter((l) => l === "view")).toHaveLength(2);
    w.stop();
  });

  it("survives a throwing emit", async () => {
    const a = api();
    const w = new HostWatcher({
      hosts: () => [host("a")],
      session: async () => session(),
      emit: () => {
        throw new Error("broadcast");
      },
      api: a.a,
    });
    w.start();
    w.select("a");
    await flush();
    expect(w.states()[0]).toMatchObject({ status: "up" });
    w.stop();
  });

  it("stop cancels every timer", async () => {
    const a = api();
    const { w } = setup([host("a")], { a: session() }, { a: a.a });
    w.start();
    await flush();
    w.stop();
    const n = a.log.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(a.log.length).toBe(n);
  });

  describe("search index", () => {
    const objs: VsObject[] = [
      { id: "host-1", kind: "host", name: "esx1" },
      { id: "vm-1", kind: "vm", name: "web-1", host: "host-1", powerState: "poweredOn" },
    ];
    const spyIndex = () => {
      const real = new SearchIndex();
      return {
        real,
        set: vi.spyOn(real, "set"),
        drop: vi.spyOn(real, "drop"),
      };
    };
    const reads = (log: string[]) => log.filter((l) => l.startsWith("inventory")).length;

    it("feeds the index at each poll of the selected host", async () => {
      const a = api({ inventory: () => objs });
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      w.select("a");
      await flush();
      expect(ix.set).toHaveBeenCalledWith("a", entriesFromInventory("a", objs), Date.now());
      w.stop();
    });

    it("reads the inventory of a non-selected host once per INDEX_INTERVAL_MS, instead of CurrentTime", async () => {
      const a = api({ inventory: () => objs });
      const ix = spyIndex();
      const { w, on } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      expect(reads(a.log)).toBe(1);
      expect(a.log).not.toContain("time");
      expect(on(IPC.evInventory)).toEqual([]);
      expect(on(IPC.evTasks)).toEqual([]);
      expect(ix.set).toHaveBeenCalledWith("a", entriesFromInventory("a", objs), Date.now());
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads(a.log)).toBe(1);
      expect(a.log.filter((l) => l === "time")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS - 30_000);
      expect(reads(a.log)).toBe(2);
      expect(on(IPC.evInventory)).toEqual([]);
      expect(w.states()[0]?.status).toBe("up");
      w.stop();
    });

    it("refresh forces a new index read", async () => {
      const a = api();
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      expect(reads(a.log)).toBe(1);
      await w.refresh();
      expect(reads(a.log)).toBe(2);
      w.stop();
    });

    it("a refresh during a background read is not lost", async () => {
      const a = api({ manual: true });
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      a.pending.shift()!.resolve();
      await flush();
      expect(a.log.at(-1)).toMatch(/^inventory/);
      void w.refresh();
      a.pending.shift()!.resolve();
      await flush();
      expect(reads(a.log)).toBe(2);
      w.stop();
    });

    it("drops the index of a deleted or reconfigured host", async () => {
      const hosts = [host("a"), host("b")];
      const a = api();
      const b = api();
      const ix = spyIndex();
      const { w } = setupBySession(
        hosts,
        { a: { s: session(), a: a.a }, b: { s: session(), a: b.a } },
        { index: ix.real },
      );
      w.start();
      await flush();
      hosts[0] = { ...hosts[0]!, address: "other.lan" };
      await w.refresh();
      expect(ix.drop).toHaveBeenCalledWith("a");
      expect(ix.drop.mock.invocationCallOrder[0]!).toBeLessThan(ix.set.mock.invocationCallOrder.at(-1)!);
      hosts.pop();
      await w.refresh();
      expect(ix.drop).toHaveBeenCalledWith("b");
      w.stop();
    });

    it("a failed background read puts the host down and keeps the index", async () => {
      let fail = false;
      const a = api({
        inventory: () => {
          if (fail) throw new Error("boom");
          return objs;
        },
      });
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      fail = true;
      await w.refresh();
      expect(w.states()[0]).toMatchObject({ status: "down", error: "boom" });
      expect(ix.drop).not.toHaveBeenCalled();
      expect(ix.real.indexedAt("a")).toBeDefined();
      w.stop();
    });

    it("after a failed background read, the next poll does CurrentTime only and the read is retried at +300 s", async () => {
      const a = api({
        inventory: () => {
          throw new Error("boom");
        },
      });
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: session() }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      expect(reads(a.log)).toBe(1);
      expect(w.states()[0]?.status).toBe("down");
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads(a.log)).toBe(1);
      expect(a.log.filter((l) => l === "time")).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS - 60_000);
      expect(reads(a.log)).toBe(1);
      await vi.advanceTimersByTimeAsync(30_000);
      expect(reads(a.log)).toBe(2);
      w.stop();
    });

    it("a host in auth with a due index gets no request at all", async () => {
      const s = session();
      s.authRefused = true;
      s.loginBlocked = true;
      s.loginError = "identifiants refuses";
      const a = api();
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: s }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      await w.refresh();
      await vi.advanceTimersByTimeAsync(INDEX_INTERVAL_MS * 2);
      expect(a.log).toEqual([]);
      expect(s.login).not.toHaveBeenCalled();
      expect(s.call).not.toHaveBeenCalled();
      expect(ix.set).not.toHaveBeenCalled();
      expect(w.states()[0]?.status).toBe("auth");
      w.stop();
    });

    it("no extra login across 11 background polls spanning an index due date", async () => {
      const s = session();
      const a = api();
      const ix = spyIndex();
      const { w } = setup([host("a")], { a: s }, { a: a.a }, { index: ix.real });
      w.start();
      await flush();
      await vi.advanceTimersByTimeAsync(10 * 30_000);
      expect(reads(a.log)).toBe(2);
      expect(s.login).toHaveBeenCalledTimes(1);
      w.stop();
    });
  });
});
