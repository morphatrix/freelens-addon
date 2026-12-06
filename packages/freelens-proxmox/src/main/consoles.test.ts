import { EventEmitter } from "node:events";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { ConsoleManager } from "./consoles";

import type { PveTransport } from "./pve/client";

const A = "11111111-1111-4111-8111-111111111111";
const B = "22222222-2222-4222-8222-222222222222";

class FakeWs extends EventEmitter {
  readyState = 1;
  sent: (string | Uint8Array)[] = [];
  closed = 0;
  send(d: string | Uint8Array) {
    this.sent.push(d);
  }
  close() {
    this.closed++;
    this.readyState = 3;
  }
}

function setup(over: { response?: unknown; open?: Promise<FakeWs>; pingMs?: number } = {}) {
  const ws = new FakeWs();
  const calls: { m: string; p: string; q?: unknown }[] = [];
  const opened: { path: string; protocols?: string[] }[] = [];
  const transport = {
    request: async (m: string, p: string, q?: unknown) => {
      calls.push({ m, p, q });
      return over.response ?? { user: "root@pam", ticket: "PVEVNC:AB+/=", port: "5900", upid: "U" };
    },
    openWebSocket: (path: string, protocols?: string[]) => {
      opened.push({ path, protocols });
      return over.open ?? Promise.resolve(ws);
    },
  } as unknown as PveTransport;
  const emit = vi.fn();
  const mgr = new ConsoleManager({ transport: async () => transport, emit, pingMs: over.pingMs ?? 30000 });
  return { mgr, ws, calls, opened, emit, transport };
}

const ready = async (s: ReturnType<typeof setup>, cols = 80, rows = 24) => {
  await s.mgr.startTerm(A, "h", "n1", cols, rows);
  s.ws.emit("message", Buffer.from("OK"));
};

afterEach(() => vi.useRealTimers());

describe("term", () => {
  it("handshakes, strips OK, then sends the size", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 100, 30);
    expect(s.calls).toEqual([{ m: "POST", p: "/nodes/n1/termproxy", q: undefined }]);
    expect(s.opened[0]!.path).toBe(`/nodes/n1/vncwebsocket?port=5900&vncticket=${encodeURIComponent("PVEVNC:AB+/=")}`);
    expect(s.ws.sent).toEqual(["root@pam:PVEVNC:AB+/=\n"]);
    s.ws.emit("message", Buffer.from("OK$ "));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleData, A, "$ ");
    expect(s.ws.sent[1]).toBe("1:100:30:");
  });

  it("ends with an auth error when closed normally before OK", async () => {
    for (const code of [1000, 1005]) {
      const s = setup();
      await s.mgr.startTerm(A, "h", "n1", 80, 24);
      s.ws.emit("close", code);
      expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "authentification refusee par le proxy");
    }
  });

  it("reports an interrupted connection on an abnormal close or a socket error before OK", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    s.ws.emit("close", 1006);
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "connexion au proxy interrompue");
    const e = setup();
    await e.mgr.startTerm(A, "h", "n1", 80, 24);
    e.ws.emit("error", new Error("ECONNRESET"));
    e.ws.emit("close", 1006);
    expect(e.emit.mock.calls.filter((c) => c[0] === IPC.evConsoleEnd)).toEqual([
      [IPC.evConsoleEnd, A, "connexion au proxy interrompue"],
    ]);
  });

  it("ends with an auth error on a refusal", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    s.ws.emit("message", Buffer.from("NO"));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "authentification refusee par le proxy");
    expect(s.ws.closed).toBe(1);
  });

  it("frames input in UTF-8 bytes and ignores it before OK", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    s.mgr.input(A, "x");
    expect(s.ws.sent).toHaveLength(1);
    s.ws.emit("message", Buffer.from("OK"));
    s.mgr.input(A, "é");
    expect(s.ws.sent.at(-1)).toBe("0:2:é");
    s.mgr.resize(A, 90, 20);
    expect(s.ws.sent.at(-1)).toBe("1:90:20:");
  });

  it("rejects an oversized input without ending the session", async () => {
    const s = setup();
    await ready(s);
    expect(() => s.mgr.input(A, "a".repeat(64 * 1024 + 1))).toThrow();
    s.mgr.input(A, "a");
    expect(s.ws.sent.at(-1)).toBe("0:1:a");
  });

  it("decodes UTF-8 split across frames", async () => {
    const s = setup();
    await ready(s);
    s.ws.emit("message", Buffer.from([0xc3]));
    expect(s.emit).not.toHaveBeenCalledWith(IPC.evConsoleData, A, expect.anything());
    s.ws.emit("message", Buffer.from([0xa9]));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleData, A, "é");
  });

  it("pings", async () => {
    vi.useFakeTimers();
    const s = setup({ pingMs: 10 });
    await ready(s);
    vi.advanceTimersByTime(10);
    expect(s.ws.sent.at(-1)).toBe("2");
    s.mgr.stop(A);
    const n = s.ws.sent.length;
    vi.advanceTimersByTime(100);
    expect(s.ws.sent).toHaveLength(n);
  });

  it("keeps the latest size sent before OK and sends it once ready", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    s.mgr.resize(A, 120, 40);
    expect(s.ws.sent).toHaveLength(1);
    s.ws.emit("message", Buffer.from("OK"));
    expect(s.ws.sent.slice(1)).toEqual(["1:120:40:"]);
  });

  it("does not ping before OK", async () => {
    vi.useFakeTimers();
    const s = setup({ pingMs: 10 });
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    vi.advanceTimersByTime(100);
    expect(s.ws.sent).toHaveLength(1);
  });

  it("a ws error ends the session once with the message", async () => {
    const s = setup();
    await ready(s);
    s.ws.emit("error", new Error("boom"));
    s.ws.emit("error", new Error("boom"));
    s.ws.emit("close");
    expect(s.emit.mock.calls.filter((c) => c[0] === IPC.evConsoleEnd)).toEqual([[IPC.evConsoleEnd, A, "boom"]]);
    expect(s.ws.closed).toBe(1);
  });

  it("flushes a truncated UTF-8 tail before the end", async () => {
    const s = setup();
    await ready(s);
    s.ws.emit("message", Buffer.from([0xc3]));
    s.ws.emit("close");
    const calls = s.emit.mock.calls.map((c) => c[0]);
    expect(calls.slice(-2)).toEqual([IPC.evConsoleData, IPC.evConsoleEnd]);
  });

  it("rejects a port out of range", async () => {
    const s = setup({ response: { user: "u", ticket: "t", port: 70000 } });
    await expect(s.mgr.startTerm(A, "h", "n1", 80, 24)).rejects.toThrow();
    expect(s.opened).toHaveLength(0);
  });
});

describe("vnc", () => {
  it("qemu asks for a password and relays binary frames", async () => {
    const s = setup({ response: { cert: "c", password: "PW", port: 5901, ticket: "T", upid: "U", user: "u" } });
    const r = await s.mgr.startVnc(A, "h", "n1", "qemu", 101);
    expect(r).toEqual({ password: "PW" });
    expect(s.calls[0]).toEqual({
      m: "POST",
      p: "/nodes/n1/qemu/101/vncproxy",
      q: { websocket: 1, "generate-password": 1 },
    });
    expect(s.opened[0]).toEqual({
      path: "/nodes/n1/qemu/101/vncwebsocket?port=5901&vncticket=T",
      protocols: ["binary"],
    });
    s.ws.emit("message", Buffer.from([1, 2, 3]));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleBinary, A, new Uint8Array([1, 2, 3]));
  });

  it("lxc uses the ticket as password", async () => {
    const s = setup({ response: { cert: "c", port: 5902, ticket: "TICK", upid: "U", user: "u" } });
    const r = await s.mgr.startVnc(A, "h", "n1", "lxc", 200);
    expect(r).toEqual({ password: "TICK" });
    expect(s.calls[0]!.q).toEqual({ websocket: 1 });
    expect(s.calls[0]!.p).toBe("/nodes/n1/lxc/200/vncproxy");
  });

  it("caps sent frames at 1 MiB and keeps the session", async () => {
    const s = setup({ response: { port: 5901, ticket: "T", password: "P" } });
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101);
    expect(() => s.mgr.send(A, new Uint8Array(1024 * 1024 + 1))).toThrow();
    s.mgr.send(A, new Uint8Array([9]));
    expect(s.ws.sent).toEqual([new Uint8Array([9])]);
  });
});

describe("stopGuest", () => {
  it("ends the panel VNC sessions of the guest with the reason, not the other guests", async () => {
    const s = setup({ response: { port: 5901, ticket: "T", password: "P" } });
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101);
    await s.mgr.startVnc(B, "h", "n1", "qemu", 102);
    s.mgr.stopGuest("h", "n1", "qemu", 101, "console detachee");
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "console detachee");
    expect(s.emit).not.toHaveBeenCalledWith(IPC.evConsoleEnd, B, expect.anything());
    expect(s.ws.closed).toBe(1);
  });

  it("leaves the sessions of a detached window alone", async () => {
    const s = setup({ response: { port: 5901, ticket: "T", password: "P" } });
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101, undefined, vi.fn());
    s.mgr.stopGuest("h", "n1", "qemu", 101, "console detachee");
    expect(s.ws.closed).toBe(0);
  });

  it("makes a start in flight fail with the reason", async () => {
    let open!: (w: FakeWs) => void;
    const s = setup({
      response: { port: 5901, ticket: "T", password: "P" },
      open: new Promise<FakeWs>((r) => (open = r)),
    });
    const p = s.mgr.startVnc(A, "h", "n1", "qemu", 101);
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stopGuest("h", "n1", "qemu", 101, "console detachee");
    open(s.ws);
    await expect(p).rejects.toThrow("console detachee");
    expect(s.ws.closed).toBe(1);
  });
});

describe("stop and close", () => {
  it("stop closes the socket, is idempotent and silent", async () => {
    const s = setup();
    await ready(s);
    s.emit.mockClear();
    s.mgr.stop(A);
    s.mgr.stop(A);
    expect(s.ws.closed).toBe(1);
    s.ws.emit("message", Buffer.from("late"));
    s.ws.emit("close");
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("stopHost only touches that host and tells its views once", async () => {
    const s = setup();
    await ready(s);
    const other = new FakeWs();
    const emit2 = vi.fn();
    const t2 = { request: async () => ({ user: "u", ticket: "t", port: 5900 }), openWebSocket: async () => other };
    // Same manager, other host: build it through a transport keyed on the host id.
    const mgr = new ConsoleManager({
      transport: async (h) => (h === "h" ? s.transport : (t2 as unknown as PveTransport)),
      emit: emit2,
    });
    await mgr.startTerm(A, "h", "n1", 80, 24);
    await mgr.startTerm(B, "other", "n1", 80, 24);
    mgr.stopHost("other");
    expect(other.closed).toBe(1);
    expect(s.ws.closed).toBe(0);
    mgr.stopHost("h");
    expect(s.ws.closed).toBe(1);
    s.ws.emit("message", Buffer.from("late"));
    s.ws.emit("close");
    other.emit("message", Buffer.from("OKlate"));
    other.emit("close");
    expect(emit2.mock.calls).toEqual([
      [IPC.evConsoleEnd, B, "hôte supprimé ou modifié"],
      [IPC.evConsoleEnd, A, "hôte supprimé ou modifié"],
    ]);
  });

  it("stopAll is silent afterwards", async () => {
    const s = setup();
    await ready(s);
    s.emit.mockClear();
    s.mgr.stopAll();
    expect(s.ws.closed).toBe(1);
    s.ws.emit("message", Buffer.from("late"));
    s.ws.emit("close");
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("stopHost tells the view once, then stays silent", async () => {
    const s = setup();
    await ready(s);
    s.emit.mockClear();
    s.mgr.stopHost("h");
    expect(s.ws.closed).toBe(1);
    expect(s.emit).toHaveBeenCalledTimes(1);
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "hôte supprimé ou modifié");
    s.ws.emit("message", Buffer.from("late"));
    s.ws.emit("close");
    expect(s.emit).toHaveBeenCalledTimes(1);
  });

  it("stopHost on a pending start reports the end (term) or rejects with the message (vnc)", async () => {
    let resolve!: (w: FakeWs) => void;
    const s = setup({ open: new Promise<FakeWs>((r) => (resolve = r)) });
    const started = s.mgr.startTerm(A, "h", "n1", 80, 24);
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stopHost("h");
    resolve(s.ws);
    await started;
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "hôte supprimé ou modifié");

    let resolve2!: (w: FakeWs) => void;
    const v = setup({
      open: new Promise<FakeWs>((r) => (resolve2 = r)),
      response: { ticket: "t", port: 5900, password: "p" },
    });
    const vnc = v.mgr.startVnc(B, "h", "n1", "qemu", 101);
    const settled = expect(vnc).rejects.toThrow("hôte supprimé ou modifié");
    await vi.waitFor(() => expect(v.opened).toHaveLength(1));
    v.mgr.stopHost("h");
    resolve2(v.ws);
    await settled;
  });

  it("stopAll cancels a pending start silently", async () => {
    for (const stop of [(m: ConsoleManager) => m.stopAll()]) {
      let resolve!: (w: FakeWs) => void;
      const s = setup({ open: new Promise<FakeWs>((r) => (resolve = r)) });
      const started = s.mgr.startTerm(A, "h", "n1", 80, 24);
      await vi.waitFor(() => expect(s.opened).toHaveLength(1));
      stop(s.mgr);
      resolve(s.ws);
      await started;
      expect(s.ws.closed).toBe(1);
      expect(s.ws.sent).toEqual([]);
      s.ws.emit("close");
      expect(s.emit).not.toHaveBeenCalled();
    }
  });

  it("stop during open closes the socket on arrival and emits nothing", async () => {
    let resolve!: (w: FakeWs) => void;
    const s = setup({ open: new Promise<FakeWs>((r) => (resolve = r)) });
    const started = s.mgr.startTerm(A, "h", "n1", 80, 24);
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    s.mgr.stop(A);
    resolve(s.ws);
    await started;
    expect(s.ws.closed).toBe(1);
    expect(s.ws.sent).toEqual([]);
    s.ws.emit("close");
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("a remote close emits end once and removes the session", async () => {
    const s = setup();
    await ready(s);
    s.ws.emit("close");
    s.ws.emit("close");
    expect(s.emit.mock.calls.filter((c) => c[0] === IPC.evConsoleEnd)).toEqual([[IPC.evConsoleEnd, A]]);
    await expect(s.mgr.startTerm(A, "h", "n1", 80, 24)).resolves.toBeUndefined();
  });

  it("rejects duplicate and malformed ids", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    await expect(s.mgr.startTerm(A, "h", "n1", 80, 24)).rejects.toThrow();
    await expect(s.mgr.startTerm("nope", "h", "n1", 80, 24)).rejects.toThrow();
    await expect(s.mgr.startVnc(A.toUpperCase(), "h", "n1", "qemu", 1)).rejects.toThrow();
  });
});

class FakeSender extends EventEmitter {}

describe("owner", () => {
  const setupTwo = () => {
    const s = setup();
    const ws2 = new FakeWs();
    let n = 0;
    const transport = {
      request: async () => ({ user: "root@pam", ticket: "t", port: 5900 }),
      openWebSocket: async () => (n++ === 0 ? s.ws : ws2),
    } as unknown as PveTransport;
    const emit = vi.fn();
    const mgr = new ConsoleManager({ transport: async () => transport, emit });
    return { mgr, ws1: s.ws, ws2, emit };
  };
  const total = (e: FakeSender) => e.eventNames().reduce((n, ev) => n + e.listenerCount(ev), 0);

  it("registers one listener set per sender and removes it with the last session", async () => {
    const o = setupTwo();
    const sender = new FakeSender();
    await o.mgr.startTerm(A, "h", "n1", 80, 24, sender);
    const after1 = total(sender);
    await o.mgr.startTerm(B, "h", "n1", 80, 24, sender);
    expect(total(sender)).toBe(after1);
    o.mgr.stop(A);
    expect(total(sender)).toBe(after1);
    o.mgr.stop(B);
    expect(total(sender)).toBe(0);
  });

  it("destroyed and a main-frame navigation stop every session of that sender only", async () => {
    for (const trigger of [
      (e: FakeSender) => e.emit("destroyed"),
      (e: FakeSender) => e.emit("render-process-gone"),
      (e: FakeSender) => e.emit("did-start-navigation", { isMainFrame: true, isSameDocument: false }),
      (e: FakeSender) => e.emit("did-start-navigation", {}, "http://x", false, true),
    ]) {
      const o = setupTwo();
      const a = new FakeSender();
      const b = new FakeSender();
      await o.mgr.startTerm(A, "h", "n1", 80, 24, a);
      await o.mgr.startTerm(B, "h", "n1", 80, 24, b);
      trigger(a);
      expect(o.ws1.closed).toBe(1);
      expect(o.ws2.closed).toBe(0);
      expect(total(a)).toBe(0);
      expect(o.emit).not.toHaveBeenCalled();
    }
  });

  it("ignores sub-frame and same-document navigations", async () => {
    const o = setupTwo();
    const a = new FakeSender();
    await o.mgr.startTerm(A, "h", "n1", 80, 24, a);
    a.emit("did-start-navigation", { isMainFrame: false, isSameDocument: false });
    a.emit("did-start-navigation", { isMainFrame: true, isSameDocument: true });
    a.emit("did-start-navigation", {}, "http://x", true, true);
    expect(o.ws1.closed).toBe(0);
  });

  it("a sender destroyed while a start is pending cancels it", async () => {
    let resolve!: (w: FakeWs) => void;
    const s = setup({ open: new Promise<FakeWs>((r) => (resolve = r)) });
    const a = new FakeSender();
    const started = s.mgr.startTerm(A, "h", "n1", 80, 24, a);
    await vi.waitFor(() => expect(s.opened).toHaveLength(1));
    a.emit("destroyed");
    resolve(s.ws);
    await started;
    expect(s.ws.closed).toBe(1);
    expect(total(a)).toBe(0);
  });

  it("a remote end releases the sender listeners", async () => {
    const o = setupTwo();
    const a = new FakeSender();
    await o.mgr.startTerm(A, "h", "n1", 80, 24, a);
    o.ws1.emit("close", 1006);
    expect(total(a)).toBe(0);
  });
});

describe("per-session sink", () => {
  const vnc = { response: { port: 5901, ticket: "T", password: "P" } };

  it("sends frames and the end to the sink only, not to the broadcast", async () => {
    const s = setup(vnc);
    const sink = vi.fn();
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101, new FakeSender(), sink);
    s.ws.emit("message", Buffer.from("x"));
    expect(sink).toHaveBeenCalledWith(IPC.evConsoleBinary, A, new Uint8Array([120]));
    s.ws.emit("close", 1006);
    expect(sink).toHaveBeenLastCalledWith(IPC.evConsoleEnd, A);
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("a session without sink keeps the broadcast", async () => {
    const s = setup(vnc);
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101, new FakeSender());
    s.ws.emit("message", Buffer.from("x"));
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleBinary, A, new Uint8Array([120]));
  });

  it("stopHost tells the sink why the session ended", async () => {
    const s = setup(vnc);
    const sink = vi.fn();
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101, new FakeSender(), sink);
    s.mgr.stopHost("h");
    expect(sink).toHaveBeenCalledWith(IPC.evConsoleEnd, A, expect.stringContaining("supprim"));
    expect(s.emit).not.toHaveBeenCalled();
  });

  it("send and stop from another webContents than the owner are ignored", async () => {
    const s = setup(vnc);
    const own = new FakeSender();
    await s.mgr.startVnc(A, "h", "n1", "qemu", 101, own, vi.fn());
    s.mgr.send(A, new Uint8Array([1]), new FakeSender());
    s.mgr.stop(A, new FakeSender());
    expect(s.ws.sent).toEqual([]);
    expect(s.ws.closed).toBe(0);
    s.mgr.send(A, new Uint8Array([2]), own);
    s.mgr.stop(A, own);
    expect(s.ws.sent).toEqual([new Uint8Array([2])]);
    expect(s.ws.closed).toBe(1);
  });
});
