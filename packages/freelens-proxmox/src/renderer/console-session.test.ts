import { describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { ConsoleSession } from "./console-session";

import type { IpcLike } from "./store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  async invoke(channel: string, ...args: any[]): Promise<any> {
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

const make = (ipc: FakeIpc) => {
  const onData = vi.fn();
  const onBinary = vi.fn();
  const onEnd = vi.fn();
  const s = new ConsoleSession(ipc, "h1", "pve1", onData, onBinary, onEnd);
  return { s, onData, onBinary, onEnd };
};

describe("ConsoleSession", () => {
  it("registers its listeners before the start call, with a lowercase uuid", async () => {
    const ipc = new FakeIpc();
    const order: string[] = [];
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      order.push(`${ch}:${ipc.count()}`);
      return invoke(ch, ...a);
    };
    const { s } = make(ipc);
    expect(s.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    await s.startTerm(80, 24);
    expect(order).toEqual([`${IPC.consoleTermStart}:3`]);
    expect(ipc.invokes[0]).toEqual([IPC.consoleTermStart, s.id, "h1", "pve1", 80, 24]);
  });

  it("startVnc returns the password and keeps nothing", async () => {
    const ipc = new FakeIpc();
    ipc.invoke = async (ch, ...a) => {
      ipc.invokes.push([ch, ...a]);
      return { password: "secret" };
    };
    const { s } = make(ipc);
    expect(await s.startVnc("qemu", 101)).toBe("secret");
    expect(ipc.invokes[0]).toEqual([IPC.consoleVncStart, s.id, "h1", "pve1", "qemu", 101]);
    expect(JSON.stringify(Object.values(s))).not.toContain("secret");
  });

  it("forwards text and binary data of its own session only", async () => {
    const ipc = new FakeIpc();
    const { s, onData, onBinary } = make(ipc);
    await s.startTerm(80, 24);
    ipc.emit(IPC.evConsoleData, "other", "x");
    ipc.emit(IPC.evConsoleData, s.id, "hello");
    const bytes = new Uint8Array([1, 2]);
    ipc.emit(IPC.evConsoleBinary, "other", bytes);
    ipc.emit(IPC.evConsoleBinary, s.id, bytes);
    expect(onData).toHaveBeenCalledOnce();
    expect(onData).toHaveBeenCalledWith("hello");
    expect(onBinary).toHaveBeenCalledOnce();
    expect(onBinary).toHaveBeenCalledWith(bytes);
  });

  it("forwards input, resize and send with the session id", async () => {
    const ipc = new FakeIpc();
    const { s } = make(ipc);
    await s.startTerm(80, 24);
    const bytes = new Uint8Array([3]);
    s.input("ls\r");
    s.resize(100, 30);
    s.send(bytes);
    expect(ipc.invokes).toContainEqual([IPC.consoleInput, s.id, "ls\r"]);
    expect(ipc.invokes).toContainEqual([IPC.consoleResize, s.id, 100, 30]);
    expect(ipc.invokes).toContainEqual([IPC.consoleSend, s.id, bytes]);
  });

  it("remote end reports the error, ignores other sessions, removes listeners, no stop call", async () => {
    const ipc = new FakeIpc();
    const { s, onEnd } = make(ipc);
    await s.startTerm(80, 24);
    ipc.emit(IPC.evConsoleEnd, "other");
    expect(onEnd).not.toHaveBeenCalled();
    ipc.emit(IPC.evConsoleEnd, s.id, "boom");
    expect(onEnd).toHaveBeenCalledWith("boom");
    expect(ipc.count()).toBe(0);
    await s.stop();
    expect(ipc.invokes.filter(([c]) => c === IPC.consoleStop)).toEqual([]);
  });

  it("stop is idempotent, removes listeners and ignores later traffic", async () => {
    const ipc = new FakeIpc();
    const { s, onData } = make(ipc);
    await s.startTerm(80, 24);
    await s.stop();
    await s.stop();
    expect(ipc.count()).toBe(0);
    expect(ipc.invokes.filter(([c]) => c === IPC.consoleStop)).toEqual([[IPC.consoleStop, s.id]]);
    ipc.emit(IPC.evConsoleData, s.id, "late");
    s.input("x");
    s.resize(1, 1);
    s.send(new Uint8Array([1]));
    expect(onData).not.toHaveBeenCalled();
    expect(
      ipc.invokes.filter(([c]) => [IPC.consoleInput, IPC.consoleResize, IPC.consoleSend].includes(c as any)),
    ).toEqual([]);
  });

  it("a failing start removes the listeners and reports the message", async () => {
    const ipc = new FakeIpc();
    ipc.invoke = async () => {
      throw new Error("noeud injoignable");
    };
    const { s, onEnd } = make(ipc);
    await s.startTerm(80, 24);
    expect(ipc.count()).toBe(0);
    expect(onEnd).toHaveBeenCalledWith("noeud injoignable");
  });

  it("a failing vnc start reports the message and rejects", async () => {
    const ipc = new FakeIpc();
    ipc.invoke = async () => {
      throw new Error("refus");
    };
    const { s, onEnd } = make(ipc);
    await expect(s.startVnc("lxc", 5)).rejects.toThrow("refus");
    expect(ipc.count()).toBe(0);
    expect(onEnd).toHaveBeenCalledWith("refus");
  });

  it("stop while the start is pending still sends stop, and the late start reports nothing", async () => {
    const ipc = new FakeIpc();
    let finish!: () => void;
    const invoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (ch, ...a) => {
      const r = await invoke(ch, ...a);
      if (ch === IPC.consoleTermStart)
        await new Promise<void>((resolve) => {
          finish = resolve;
        });
      return r;
    };
    const { s, onEnd } = make(ipc);
    const started = s.startTerm(80, 24);
    await Promise.resolve();
    await s.stop();
    expect(ipc.invokes.map(([c]) => c)).toEqual([IPC.consoleTermStart, IPC.consoleStop]);
    finish();
    await started;
    expect(onEnd).not.toHaveBeenCalled();
  });

  it("start after stop registers nothing and calls nothing", async () => {
    const ipc = new FakeIpc();
    const { s } = make(ipc);
    await s.stop();
    ipc.invokes.length = 0;
    await s.startTerm(80, 24);
    await expect(s.startVnc("qemu", 1)).rejects.toThrow();
    expect(ipc.count()).toBe(0);
    expect(ipc.invokes).toEqual([]);
  });
});
