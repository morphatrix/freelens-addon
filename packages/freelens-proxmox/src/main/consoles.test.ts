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

  it("ends with an auth error when closed before OK", async () => {
    const s = setup();
    await s.mgr.startTerm(A, "h", "n1", 80, 24);
    s.ws.emit("close");
    expect(s.emit).toHaveBeenCalledWith(IPC.evConsoleEnd, A, "authentification refusee par le proxy");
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

  it("stopHost only touches that host and silences the stopped one", async () => {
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
    expect(emit2).not.toHaveBeenCalled();
  });

  it("stopHost and stopAll are silent afterwards", async () => {
    for (const stop of [(m: ConsoleManager) => m.stopHost("h"), (m: ConsoleManager) => m.stopAll()]) {
      const s = setup();
      await ready(s);
      s.emit.mockClear();
      stop(s.mgr);
      expect(s.ws.closed).toBe(1);
      s.ws.emit("message", Buffer.from("late"));
      s.ws.emit("close");
      expect(s.emit).not.toHaveBeenCalled();
    }
  });

  it("stopHost and stopAll cancel a pending start", async () => {
    for (const stop of [(m: ConsoleManager) => m.stopHost("h"), (m: ConsoleManager) => m.stopAll()]) {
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
