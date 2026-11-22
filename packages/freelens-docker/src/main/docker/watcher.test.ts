import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../../common/types";
import { HostWatcher } from "./watcher";

import type { ContainerStats, HostConfig, HostState } from "../../common/types";
import type { DockerLike } from "./watcher";

function host(id: string): HostConfig {
  return {
    id,
    name: id.toUpperCase(),
    transport: "ssh",
    address: `10.0.0.${id.charCodeAt(0)}`,
    port: 22,
    username: "docker",
    auth: "key",
    dockerCommand: "docker system dial-stdio",
    hostKeyFingerprint: "SHA256:x",
  };
}

function info(id: string, state: string) {
  return {
    Id: id,
    Names: [`/${id}`],
    Image: "img",
    State: state,
    Status: state,
    Ports: [],
  };
}

interface Fake {
  docker: DockerLike;
  list: ReturnType<typeof vi.fn>;
  getEvents: ReturnType<typeof vi.fn>;
  stats: ReturnType<typeof vi.fn>;
  streams: PassThrough[];
}

function fake(opts: { listError?: Error; containers?: ReturnType<typeof info>[]; eventsError?: Error } = {}): Fake {
  const streams: PassThrough[] = [];
  const list = vi.fn(async () => {
    if (opts.listError) throw opts.listError;
    return opts.containers ?? [info("c1", "running"), info("c2", "exited")];
  });
  const getEvents = vi.fn(async () => {
    if (opts.eventsError) throw opts.eventsError;
    const s = new PassThrough();
    streams.push(s);
    return s;
  });
  const stats = vi.fn(async () => ({
    cpu_stats: {
      cpu_usage: { total_usage: 200 },
      system_cpu_usage: 2000,
      online_cpus: 1,
    },
    precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
    memory_stats: { usage: 1000, limit: 4000, stats: {} },
  }));
  const docker = {
    listContainers: list,
    getEvents,
    getContainer: vi.fn(() => ({ stats })),
  } as unknown as DockerLike;
  return { docker, list, getEvents, stats, streams };
}

describe("HostWatcher", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  function setup(fakes: Record<string, Fake>) {
    const emit = vi.fn();
    const w = new HostWatcher({
      hosts: () => Object.keys(fakes).map(host),
      docker: async (h) => fakes[h.id]!.docker,
      emit,
    });
    return { w, emit };
  }

  it("watcher isolates failing host", async () => {
    const a = fake();
    const b = fake({
      listError: new Error("boom"),
      eventsError: new Error("boom"),
    });
    const { w, emit } = setup({ a, b });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    const states = w.states();
    expect(states.find((s) => s.hostId === "a")).toMatchObject({
      status: "up",
      running: 1,
      total: 2,
    });
    expect(states.find((s) => s.hostId === "b")).toMatchObject({
      status: "down",
      error: "boom",
    });
    const last = emit.mock.calls.filter((c) => c[0] === IPC.evHostsState).at(-1)![1] as HostState[];
    expect(last).toHaveLength(2);
    expect(emit).toHaveBeenCalledWith(IPC.evContainers, "a", expect.any(Array));
    w.stop();
  });

  it("event triggers debounced refresh", async () => {
    const a = fake();
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    expect(a.list).toHaveBeenCalledTimes(1);
    const line = (action: string) => JSON.stringify({ Type: "container", Action: action }) + "\n";
    const s = a.streams[0]!;
    s.write(line("start"));
    await vi.advanceTimersByTimeAsync(50);
    s.write(line("die"));
    await vi.advanceTimersByTimeAsync(50);
    const whole = line("health_status: healthy");
    s.write(whole.slice(0, 10));
    s.write(whole.slice(10));
    s.write(line("exec_start: sh"));
    await vi.advanceTimersByTimeAsync(600);
    expect(a.list).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("split event object triggers exactly one refresh", async () => {
    const a = fake();
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    const whole = JSON.stringify({ Type: "container", Action: "die" }) + "\n";
    a.streams[0]!.write(whole.slice(0, 12));
    await vi.advanceTimersByTimeAsync(700);
    expect(a.list).toHaveBeenCalledTimes(1);
    a.streams[0]!.write(whole.slice(12));
    await vi.advanceTimersByTimeAsync(700);
    expect(a.list).toHaveBeenCalledTimes(2);
    w.stop();
  });

  it("hanging host does not delay other host state emit", async () => {
    const a = fake();
    const b = fake();
    b.list.mockImplementation(() => new Promise(() => {}));
    const { w, emit } = setup({ a, b });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    const last = emit.mock.calls.filter((c) => c[0] === IPC.evHostsState).at(-1)![1] as HostState[];
    expect(last.find((x) => x.hostId === "a")?.status).toBe("up");
    expect(last.find((x) => x.hostId === "b")?.status).toBe("connecting");
    await vi.advanceTimersByTimeAsync(15000);
    expect(w.states().find((x) => x.hostId === "b")).toMatchObject({
      status: "down",
      error: expect.stringContaining("Timeout"),
    });
    w.stop();
  });

  it("select switch while stats hangs still polls new host", async () => {
    const a = fake();
    const b = fake();
    a.stats.mockImplementation(() => new Promise(() => {}));
    const { w, emit } = setup({ a, b });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    w.select("b");
    await vi.advanceTimersByTimeAsync(10);
    const calls = emit.mock.calls.filter((c) => c[0] === IPC.evStats);
    expect(calls.some((c) => c[1] === "b")).toBe(true);
    expect(calls.some((c) => c[1] === "a")).toBe(false);
    w.stop();
  });

  it("stats only for selected host", async () => {
    const a = fake();
    const b = fake();
    const { w, emit } = setup({ a, b });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    const statsCalls = () => emit.mock.calls.filter((c) => c[0] === IPC.evStats);
    expect(statsCalls().length).toBeGreaterThan(0);
    expect(statsCalls().every((c) => c[1] === "a")).toBe(true);
    const payload = statsCalls()[0]![2] as ContainerStats[];
    expect(payload).toHaveLength(1);
    expect(payload[0]).toMatchObject({ id: "c1", memBytes: 1000 });
    expect(b.stats).not.toHaveBeenCalled();
    w.select(null);
    const n = statsCalls().length;
    await vi.advanceTimersByTimeAsync(20000);
    expect(statsCalls().length).toBe(n);
    w.stop();
  });

  it("stats keep at most 4 requests in flight and never overlap two batches", async () => {
    const containers = Array.from({ length: 20 }, (_, i) => info(`c${i}`, "running"));
    const a = fake({ containers });
    const pending: (() => void)[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const sample = {
      cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000, online_cpus: 1 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
      memory_stats: { usage: 1000, limit: 4000, stats: {} },
    };
    a.stats.mockImplementation(() => {
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      return new Promise((resolve) => {
        pending.push(() => {
          inFlight--;
          resolve(sample);
        });
      });
    });
    const { w, emit } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    expect(a.stats).toHaveBeenCalledTimes(4);
    // Past the 15 s timeout and several 5 s cycles: the open batch still holds the host.
    await vi.advanceTimersByTimeAsync(30000);
    expect(a.stats).toHaveBeenCalledTimes(4);
    expect(emit.mock.calls.filter((c) => c[0] === IPC.evStats)).toEqual([]);
    // Settle the first batch one request at a time: the next one starts only when a slot frees.
    while (a.stats.mock.calls.length < 20 || pending.length > 0) {
      pending.shift()!();
      await vi.advanceTimersByTimeAsync(0);
      expect(inFlight).toBeLessThanOrEqual(4);
    }
    expect(a.stats).toHaveBeenCalledTimes(20);
    expect(maxInFlight).toBe(4);
    // The next cycle starts a new batch only now.
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.stats).toHaveBeenCalledTimes(24);
    expect(inFlight).toBe(4);
    w.stop();
  });

  it("a stats request that never settles is aborted after 15 s and frees the host", async () => {
    const containers = Array.from({ length: 20 }, (_, i) => info(`c${i}`, "running"));
    const a = fake({ containers });
    const sample = {
      cpu_stats: { cpu_usage: { total_usage: 200 }, system_cpu_usage: 2000, online_cpus: 1 },
      precpu_stats: { cpu_usage: { total_usage: 100 }, system_cpu_usage: 1000 },
      memory_stats: { usage: 1000, limit: 4000, stats: {} },
    };
    let hung = true;
    let call = 0;
    a.stats.mockImplementation((opts: { abortSignal?: AbortSignal }) => {
      call++;
      if (call !== 4 || !hung) return Promise.resolve(sample);
      hung = false;
      return new Promise((_resolve, reject) => {
        opts.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")));
      });
    });
    const { w, emit } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    const statsCalls = () => emit.mock.calls.filter((c) => c[0] === IPC.evStats);
    expect(a.stats).toHaveBeenCalledTimes(20);
    expect(statsCalls()).toEqual([]);
    // The 5 s cycles meanwhile find the host busy.
    await vi.advanceTimersByTimeAsync(14000);
    expect(a.stats).toHaveBeenCalledTimes(20);
    await vi.advanceTimersByTimeAsync(1000);
    expect(statsCalls()[0]![2] as ContainerStats[]).toHaveLength(19);
    await vi.advanceTimersByTimeAsync(5000);
    expect(a.stats.mock.calls.length).toBeGreaterThanOrEqual(40);
    expect(statsCalls().at(-1)![2] as ContainerStats[]).toHaveLength(20);
    w.stop();
  });

  it("selecting the host already selected keeps its open stats requests", async () => {
    const a = fake();
    const signals: AbortSignal[] = [];
    a.stats.mockImplementation((opts: { abortSignal?: AbortSignal }) => {
      signals.push(opts.abortSignal!);
      return new Promise(() => {});
    });
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    expect(signals[0]!.aborted).toBe(false);
    w.stop();
    expect(signals[0]!.aborted).toBe(true);
  });

  it("deselecting a host aborts its open stats requests", async () => {
    const a = fake();
    const signals: AbortSignal[] = [];
    a.stats.mockImplementation((opts: { abortSignal?: AbortSignal }) => {
      signals.push(opts.abortSignal!);
      return new Promise(() => {});
    });
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    expect(signals).toHaveLength(1);
    expect(signals[0]!.aborted).toBe(false);
    w.select(null);
    expect(signals[0]!.aborted).toBe(true);
    w.stop();
  });

  it("a batch stops issuing requests once its host is deselected", async () => {
    const containers = Array.from({ length: 12 }, (_, i) => info(`c${i}`, "running"));
    const a = fake({ containers });
    const pending: (() => void)[] = [];
    a.stats.mockImplementation(
      () =>
        new Promise((resolve) => {
          pending.push(() => resolve({ cpu_stats: {}, precpu_stats: {}, memory_stats: {} }));
        }),
    );
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    w.select(null);
    for (const release of pending.splice(0)) release();
    await vi.advanceTimersByTimeAsync(10);
    expect(a.stats).toHaveBeenCalledTimes(4);
    w.stop();
  });

  it("a batch within the timeout emits all its stats", async () => {
    const containers = Array.from({ length: 10 }, (_, i) => info(`c${i}`, "running"));
    const a = fake({ containers });
    const { w, emit } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    await vi.advanceTimersByTimeAsync(10);
    const payload = emit.mock.calls.find((c) => c[0] === IPC.evStats)![2] as ContainerStats[];
    expect(payload.map((x) => x.id)).toEqual(containers.map((c) => c.Id));
    w.stop();
  });

  it("backoff caps at 60s and resets after success", async () => {
    const a = fake({ eventsError: new Error("down") });
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(0);
    expect(a.getEvents).toHaveBeenCalledTimes(1);
    const delays = [1000, 2000, 4000, 8000, 16000, 32000, 60000, 60000];
    let expected = 1;
    for (const d of delays) {
      await vi.advanceTimersByTimeAsync(d - 1);
      expect(a.getEvents).toHaveBeenCalledTimes(expected);
      await vi.advanceTimersByTimeAsync(1);
      expected += 1;
      expect(a.getEvents).toHaveBeenCalledTimes(expected);
    }
    w.stop();
  });

  it("stream end reconnects after 1s and resets backoff", async () => {
    const a = fake();
    const { w } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    a.streams[0]!.destroy();
    await vi.advanceTimersByTimeAsync(0);
    expect(w.states()[0]!.status).toBe("down");
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.getEvents).toHaveBeenCalledTimes(2);
    expect(w.states()[0]!.status).toBe("up");
    a.streams[1]!.destroy();
    await vi.advanceTimersByTimeAsync(1000);
    expect(a.getEvents).toHaveBeenCalledTimes(3);
    w.stop();
  });

  it("stop clears timers and streams", async () => {
    const a = fake();
    const { w, emit } = setup({ a });
    w.start();
    await vi.advanceTimersByTimeAsync(10);
    w.select("a");
    a.streams[0]!.write(JSON.stringify({ Type: "container", Action: "start" }) + "\n");
    await vi.advanceTimersByTimeAsync(10);
    w.stop();
    expect(a.streams[0]!.destroyed).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
    const n = emit.mock.calls.length;
    const lists = a.list.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120000);
    expect(emit.mock.calls.length).toBe(n);
    expect(a.list.mock.calls.length).toBe(lists);
  });
});
