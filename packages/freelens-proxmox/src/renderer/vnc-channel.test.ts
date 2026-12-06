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
    if (channel === IPC.consoleVncStart) {
      if (this.failStart) throw this.failStart;
      return { password: "pw" };
    }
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
  const ch = new VncChannel(ipc, "h1", "pve1");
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

  it("opens after start and returns the password", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await expect(ch.start("qemu", 100)).resolves.toBe("pw");
    expect(ch.readyState).toBe("open");
    expect(ch.onopen).toHaveBeenCalledTimes(1);
    const call = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart);
    expect(call?.slice(2)).toEqual(["h1", "pve1", "qemu", 100]);
  });

  it("delivers binary frames as an ArrayBuffer with the same content", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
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
      if (channel === IPC.consoleVncStart) {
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
    await ch.start("qemu", 100);
    expect(opened).toHaveBeenCalledTimes(1);
    expect(seen).toEqual([1, 2]);
    ipc.emit(IPC.evConsoleBinary, id, new Uint8Array([3]));
    expect(seen).toEqual([1, 2, 3]);
  });

  it("keeps frames until a consumer attaches onmessage, then delivers them in order", async () => {
    const ipc = new FakeIpc();
    const ch = new VncChannel(ipc, "h1", "pve1");
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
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
    await ch.start("lxc", 101);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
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
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id);
    ipc.emit(IPC.evConsoleEnd, id);
    expect(ch.onclose).toHaveBeenCalledTimes(1);
    expect(ch.readyState).toBe("closed");
  });

  it("close stops the session, calls onclose and silences onmessage", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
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
    await expect(ch.start("qemu", 100)).rejects.toThrow("refus");
    expect(order).toEqual(["error", "close"]);
    expect(ch.readyState).toBe("closed");
  });

  it("reports a remote end with an error as onerror then onclose once", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    const order: string[] = [];
    ch.onerror = vi.fn(() => order.push("error"));
    ch.onclose = vi.fn(() => order.push("close"));
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id, "connexion perdue");
    expect(order).toEqual(["error", "close"]);
    expect(ch.readyState).toBe("closed");
  });

  it("close while connecting stops the session and never opens", async () => {
    const ipc = new FakeIpc();
    const ch = make(ipc);
    const pending = ch.start("qemu", 100);
    ch.close();
    await pending;
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
    expect(ipc.invokes.some((i) => i[0] === IPC.consoleStop && i[1] === id)).toBe(true);
    expect(ch.onclose).toHaveBeenCalledTimes(1);
    expect(ch.onopen).not.toHaveBeenCalled();
    expect(ch.readyState).toBe("closed");
  });

  it("tells onEnded how the session ended, once, before noVNC hears the close", async () => {
    const ipc = new FakeIpc();
    const order: string[] = [];
    const onEnded = vi.fn((e?: string) => void order.push(`ended:${e ?? ""}`));
    const ch = new VncChannel(ipc, "h1", "pve1", onEnded);
    ch.onclose = vi.fn(() => order.push("close"));
    await ch.start("qemu", 100);
    const id = ipc.invokes.find((i) => i[0] === IPC.consoleVncStart)?.[1];
    ipc.emit(IPC.evConsoleEnd, id, "hôte supprimé ou modifié");
    ipc.emit(IPC.evConsoleEnd, id, "autre");
    expect(order).toEqual(["ended:hôte supprimé ou modifié", "close"]);
    expect(onEnded).toHaveBeenCalledTimes(1);
  });
});
