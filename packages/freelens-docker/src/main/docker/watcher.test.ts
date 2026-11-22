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

function fake(
  opts: {
    listError?: Error;
    containers?: ReturnType<typeof info>[];
    eventsError?: Error;
  } = {},
): Fake {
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
    const last = emit.mock.calls
      .filter((c) => c[0] === IPC.evHostsState)
      .at(-1)![1] as HostState[];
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
    const line = (action: string) =>
      JSON.stringify({ Type: "container", Action: action }) + "\n";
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
    const last = emit.mock.calls
      .filter((c) => c[0] === IPC.evHostsState)
      .at(-1)![1] as HostState[];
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
    const statsCalls = () =>
      emit.mock.calls.filter((c) => c[0] === IPC.evStats);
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
    a.streams[0]!.write(
      JSON.stringify({ Type: "container", Action: "start" }) + "\n",
    );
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
