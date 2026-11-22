import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../common/types";
import { ExecSession } from "./exec-session";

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

const opts = { shell: "sh", cols: 80, rows: 24 };

const make = (ipc: FakeIpc) => {
  const onData = vi.fn();
  const onEnd = vi.fn();
  const s = new ExecSession(ipc, "h1", "c1", opts, onData, onEnd);
  return { s, onData, onEnd };
};

describe("ExecSession", () => {
  it("registers its listeners before execStart, with the generated id first", async () => {
    const ipc = new FakeIpc();
    const order: string[] = [];
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      order.push(`${ch}:${ipc.count()}`);
      return invoke(ch, ...a);
    };
    const { s } = make(ipc);
    await s.start();
    expect(order).toEqual([`${IPC.execStart}:2`]);
    expect(ipc.invokes[0]).toEqual([IPC.execStart, s.id, "h1", "c1", opts]);
  });

  it("forwards data of its own session only", async () => {
    const ipc = new FakeIpc();
    const { s, onData } = make(ipc);
    await s.start();
    ipc.emit(IPC.evSessionData, "other", "x");
    ipc.emit(IPC.evSessionData, s.id, "hello");
    expect(onData).toHaveBeenCalledTimes(1);
    expect(onData).toHaveBeenCalledWith("hello");
  });

  it("forwards input and resize with the session id", async () => {
    const ipc = new FakeIpc();
    const { s } = make(ipc);
    await s.start();
    s.input("ls\r");
    s.resize(100, 30);
    expect(ipc.invokes).toContainEqual([IPC.execInput, s.id, "ls\r"]);
    expect(ipc.invokes).toContainEqual([IPC.execResize, s.id, 100, 30]);
  });

  it("reports the end of its session with the error, ignoring other sessions", async () => {
    const ipc = new FakeIpc();
    const { s, onEnd } = make(ipc);
    await s.start();
    ipc.emit(IPC.evSessionEnd, "other");
    expect(onEnd).not.toHaveBeenCalled();
    ipc.emit(IPC.evSessionEnd, s.id, "shell not found: bash");
    expect(onEnd).toHaveBeenCalledWith("shell not found: bash");
  });

  it("end event closes the session: listeners removed, no execStop needed twice", async () => {
    const ipc = new FakeIpc();
    const { s, onData } = make(ipc);
    await s.start();
    ipc.emit(IPC.evSessionEnd, s.id);
    expect(ipc.count()).toBe(0);
    ipc.emit(IPC.evSessionData, s.id, "late");
    expect(onData).not.toHaveBeenCalled();
    s.input("x");
    expect(ipc.invokes.filter(([c]) => c === IPC.execInput)).toEqual([]);
  });

  it("stop removes every listener, calls execStop once and ignores later data and input", async () => {
    const ipc = new FakeIpc();
    const { s, onData } = make(ipc);
    await s.start();
    await s.stop();
    await s.stop();
    expect(ipc.count()).toBe(0);
    expect(ipc.invokes.filter(([c]) => c === IPC.execStop)).toEqual([[IPC.execStop, s.id]]);
    ipc.emit(IPC.evSessionData, s.id, "late");
    s.input("x");
    s.resize(1, 1);
    expect(onData).not.toHaveBeenCalled();
    expect(ipc.invokes.filter(([c]) => c === IPC.execInput || c === IPC.execResize)).toEqual([]);
  });

  it("a failing execStart removes the listeners and reports the error", async () => {
    const ipc = new FakeIpc();
    ipc.invoke = async () => {
      throw new Error("container is not running");
    };
    const { s, onEnd } = make(ipc);
    await s.start();
    expect(ipc.count()).toBe(0);
    expect(onEnd).toHaveBeenCalledWith("container is not running");
  });
  it("stop while execStart is pending still sends execStop, and the late start reports nothing", async () => {
    const ipc = new FakeIpc();
    let finish!: () => void;
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      const r = await invoke(ch, ...a);
      if (ch === IPC.execStart)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return r;
    };
    const { s, onEnd } = make(ipc);
    const started = s.start();
    await Promise.resolve();
    await s.stop();
    expect(ipc.invokes.map(([c]) => c)).toEqual([IPC.execStart, IPC.execStop]);
    expect(ipc.count()).toBe(0);
    finish();
    await started;
    expect(onEnd).not.toHaveBeenCalled();
  });
});
