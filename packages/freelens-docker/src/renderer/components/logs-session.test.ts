import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../common/types";
import { LogsBuffer } from "./logs-buffer";
import { LogsSession } from "./logs-session";

import type { IpcLike } from "../store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  async invoke(channel: string, ...args: any[]) {
    this.invokes.push([channel, ...args]);
    return undefined;
  }
  listen(channel: string, l: Listener) {
    const set = this.listeners.get(channel) ?? new Set();
    set.add(l);
    this.listeners.set(channel, set);
    return () => set.delete(l);
  }
  emit(channel: string, ...args: any[]) {
    for (const l of this.listeners.get(channel) ?? []) l({}, ...args);
  }
  count() {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
}

const make = (ipc: FakeIpc, onEnd = vi.fn()) => {
  const buffer = new LogsBuffer(100);
  const onData = vi.fn();
  const s = new LogsSession(ipc, "h1", "c1", { tail: 100, timestamps: false }, buffer, onData, onEnd);
  return { s, buffer, onData, onEnd };
};

describe("LogsSession", () => {
  it("registers its listeners before logsStart, with the generated id as first argument", async () => {
    const ipc = new FakeIpc();
    const order: string[] = [];
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      order.push(`${ch}:${ipc.count()}`);
      return invoke(ch, ...a);
    };
    const { s } = make(ipc);
    await s.start();
    expect(order).toEqual([`${IPC.logsStart}:2`]);
    expect(ipc.invokes[0]).toEqual([IPC.logsStart, s.id, "h1", "c1", { tail: 100, timestamps: false }]);
  });

  it("appends data of its own session only", async () => {
    const ipc = new FakeIpc();
    const { s, buffer, onData } = make(ipc);
    await s.start();
    ipc.emit(IPC.evSessionData, "other", "x\n");
    ipc.emit(IPC.evSessionData, s.id, "a\nb");
    expect(buffer.lines()).toEqual(["a", "b"]);
    expect(onData).toHaveBeenCalledTimes(1);
  });

  it("reports the end of the stream with its error", async () => {
    const ipc = new FakeIpc();
    const { s, onEnd } = make(ipc);
    await s.start();
    ipc.emit(IPC.evSessionEnd, "other");
    expect(onEnd).not.toHaveBeenCalled();
    ipc.emit(IPC.evSessionEnd, s.id, "boom");
    expect(onEnd).toHaveBeenCalledWith("boom");
  });

  it("stop removes every listener, calls logsStop once and ignores later data", async () => {
    const ipc = new FakeIpc();
    const { s, buffer } = make(ipc);
    await s.start();
    await s.stop();
    await s.stop();
    expect(ipc.count()).toBe(0);
    expect(ipc.invokes.filter(([c]) => c === IPC.logsStop)).toEqual([[IPC.logsStop, s.id]]);
    ipc.emit(IPC.evSessionData, s.id, "late\n");
    expect(buffer.lines()).toEqual([]);
  });

  it("a failing logsStart removes the listeners and reports the error", async () => {
    const ipc = new FakeIpc();
    ipc.invoke = async () => {
      throw new Error("no such container");
    };
    const { s, onEnd } = make(ipc);
    await s.start();
    expect(ipc.count()).toBe(0);
    expect(onEnd).toHaveBeenCalledWith("no such container");
  });
  it("stop while logsStart is pending still sends logsStop, and the late start reports nothing", async () => {
    const ipc = new FakeIpc();
    let finish!: () => void;
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      const r = await invoke(ch, ...a);
      if (ch === IPC.logsStart)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return r;
    };
    const { s, onEnd } = make(ipc);
    const started = s.start();
    await Promise.resolve();
    await s.stop();
    expect(ipc.invokes.map(([c]) => c)).toEqual([IPC.logsStart, IPC.logsStop]);
    expect(ipc.count()).toBe(0);
    finish();
    await started;
    expect(onEnd).not.toHaveBeenCalled();
  });
});
