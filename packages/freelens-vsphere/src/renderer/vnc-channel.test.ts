import { describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { VncChannel } from "./vnc-channel";

import type { IpcLike } from "./store";

type Listener = (event: unknown, ...args: any[]) => any;

class FakeIpc implements IpcLike {
  invokes: [string, ...any[]][] = [];
  listeners = new Map<string, Set<Listener>>();
  failStart: Error | null = null;
  async invoke(channel: string, ...args: any[]): Promise<any> {
    this.invokes.push([channel, ...args]);
    if (channel === IPC.consoleStart && this.failStart) throw this.failStart;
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
}

const make = (ipc: FakeIpc) => {
  const ch = new VncChannel(ipc, "h1", "vm-42");
  ch.onopen = vi.fn();
  ch.onmessage = vi.fn();
  ch.onclose = vi.fn();
  ch.onerror = vi.fn();
  return ch;
};

describe("VncChannel", () => {
  it("exposes the raw channel shape noVNC expects", () => {
    const ch = make(new FakeIpc());
    expect(ch.binaryType).toBe("arraybuffer");
    expect(ch.protocol).toBe("binary");
    expect(ch.readyState).toBe("connecting");
  });

  it("opens after start with a fresh session id, the host and the VM", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await expect(ch.start()).resolves.toBeUndefined();
    expect(ch.readyState).toBe("open");
    expect(ch.onopen).toHaveBeenCalledTimes(1);
    const call = ipc.invokes.find((i) => i[0] === IPC.consoleStart);
    expect(call?.slice(2)).toEqual(["h1", "vm-42"]);
    expect(call?.[1]).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
  });

  it("delivers binary frames as an ArrayBuffer with the same content", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([1, 2, 3]));
    const evt = (ch.onmessage as ReturnType<typeof vi.fn>).mock.calls[0]?.[0];
    expect(evt.data).toBeInstanceOf(ArrayBuffer);
    expect([...new Uint8Array(evt.data)]).toEqual([1, 2, 3]);
  });

  it("queues frames received before open and delivers them in order right after onopen", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    let id: unknown;
    const origInvoke = ipc.invoke.bind(ipc);
    ipc.invoke = async (channel: string, ...args: any[]) => {
      if (channel === IPC.consoleStart) {
        id = args[0];
        ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([1]));
        ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([2]));
      }
      return origInvoke(channel, ...args);
    };
    const seen: number[] = [];
    ch.onmessage = (e) => void seen.push(new Uint8Array(e.data)[0]!);
    const opened = vi.fn(() => expect(seen).toEqual([]));
    ch.onopen = opened;
    await ch.start();
    expect(opened).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1, 2]);
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([3]));
    expect(seen).toEqual([1, 2, 3]);
  });

  it("keeps frames until a consumer attaches onmessage, then delivers them in order", async () => {
    const ipc = new FakeIpc();
    const ch = new VncChannel(ipc, "h1", "vm-42");
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([7]));
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([8]));
    const seen: number[] = [];
    ch.onmessage = (e) => void seen.push(new Uint8Array(e.data)[0]!);
    expect(seen).toEqual([]);
    await Promise.resolve();
    expect(seen).toEqual([7, 8]);
  });

  it("sends Uint8Array and ArrayBuffer through consoleSend", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ch.send(new Uint8Array([9, 8]));
    ch.send(new Uint8Array([7]).buffer);
    const sends = ipc.invokes.filter((i) => i[0] === IPC.consoleSend);
    expect(sends.map((s) => [s[1], [...s[2]]])).toEqual([
      [id, [9, 8]],
      [id, [7]],
    ]);
  });

  it("does not send before open", () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    ch.send(new Uint8Array([1]));
    expect(ipc.invokes.filter((i) => i[0] === IPC.consoleSend)).toHaveLength(0);
  });

  it("calls onclose once and goes closed on a remote end", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id, null);
    ipc.emit(IPC.evConsoleEnd, id, null);
    expect(ch.onclose).toHaveBeenCalledTimes(1);
    expect(ch.readyState).toBe("closed");
  });

  it("close stops the session, calls onclose and silences onmessage", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ch.close();
    expect(ipc.invokes.some((i) => i[0] === IPC.consoleStop && i[1] === id)).toBe(true);
    expect(ch.onclose).toHaveBeenCalledTimes(1);
    expect(ch.readyState).toBe("closed");
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([1]));
    expect(ch.onmessage).not.toHaveBeenCalled();
    ch.close();
    expect(ch.onclose).toHaveBeenCalledTimes(1);
  });

  it("reports a failed start with onerror then onclose", async () => {
    const ipc = new FakeIpc();
    ipc.failStart = new Error("refus");
    const ch = make(ipc);
    const order: string[] = [];
    ch.onerror = vi.fn(() => order.push("error"));
    ch.onclose = vi.fn(() => order.push("close"));
    await expect(ch.start()).rejects.toThrow("refus");
    expect(order).toEqual(["error", "close"]);
    expect(ch.readyState).toBe("closed");
  });

  it("reports a remote end with an error as onerror then onclose once", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    const order: string[] = [];
    ch.onerror = vi.fn(() => order.push("error"));
    ch.onclose = vi.fn(() => order.push("close"));
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id, "connexion perdue");
    expect(order).toEqual(["error", "close"]);
    expect(ch.readyState).toBe("closed");
  });

  it("close while connecting stops the session and never opens", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    const pending = ch.start();
    ch.close();
    await pending;
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    expect(ipc.invokes.some((i) => i[0] === IPC.consoleStop && i[1] === id)).toBe(true);
    expect(ch.onclose).toHaveBeenCalledTimes(1);
    expect(ch.onopen).not.toHaveBeenCalled();
    expect(ch.readyState).toBe("closed");
  });

  it("ignores the frames and the end of another session", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    ipc.emit(IPC.evConsoleBinary, "00000000-0000-4000-8000-000000000000", new Uint8Array([1]));
    ipc.emit(IPC.evConsoleEnd, "00000000-0000-4000-8000-000000000000", "autre");
    expect(ch.onmessage).not.toHaveBeenCalled();
    expect(ch.readyState).toBe("open");
  });

  it("tells the end reason of main, once, and not after a local close", async () => {
    const ipc = new FakeIpc();
    const onEnd = vi.fn();
    const ch = new VncChannel(ipc, "h1", "vm-42", onEnd);
    await ch.start();
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id, "hote supprime ou modifie");
    ipc.emit(IPC.evConsoleEnd, id, null);
    expect(onEnd).toHaveBeenCalledTimes(1);
    expect(onEnd).toHaveBeenCalledWith("hote supprime ou modifie");

    const other = new VncChannel(ipc, "h1", "vm-43", onEnd);
    await other.start();
    other.close();
    expect(onEnd).toHaveBeenCalledTimes(1);
  });

  it("removes its listeners once ended", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    ch.close();
    expect([...ipc.listeners.values()].every((set) => set.size === 0)).toBe(true);
  });

  it("never sends a frame larger than 1 MiB to main", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start();
    ch.send(new Uint8Array(1024 * 1024 + 1));
    expect(ipc.invokes.filter((i) => i[0] === IPC.consoleSend)).toHaveLength(0);
  });
});
