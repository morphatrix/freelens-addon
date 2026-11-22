import { StringDecoder } from "node:string_decoder";
import { IPC } from "../common/types";
import { isNodeName, isPort, isVmid } from "../common/validate";
import { PveError } from "./pve/client";
import { encodeInput, encodeResize, TERM_PING, TermproxyHandshake } from "./pve/termproxy";

import type { WebSocket } from "ws";

import type { VncKind, VncStart } from "../common/types";
import type { PveTransport } from "./pve/client";

export interface ConsoleManagerDeps {
  transport: (hostId: string) => Promise<PveTransport>;
  emit: (channel: string, ...args: unknown[]) => void;
  pingMs?: number;
}

export const MAX_INPUT_BYTES = 64 * 1024;
export const MAX_FRAME_BYTES = 1024 * 1024;

export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AUTH_REFUSED = "authentification refusee par le proxy";
const WS_OPEN = 1;

interface Session {
  hostId: string;
  ws: WebSocket;
  kind: "term" | "vnc";
  handshake?: TermproxyHandshake;
  decoder?: StringDecoder;
  ready: boolean;
  cols: number;
  rows: number;
  timer?: ReturnType<typeof setInterval>;
}

interface Pending {
  hostId: string;
  cancelled: boolean;
}

const messageOf = (e: unknown): string => (e instanceof Error ? e.message : String(e));

function toBuffer(data: unknown): Buffer {
  if (Buffer.isBuffer(data)) return data;
  if (Array.isArray(data)) return Buffer.concat(data as Buffer[]);
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (typeof data === "string") return Buffer.from(data, "utf8");
  return Buffer.alloc(0);
}

function proxyPort(v: unknown): number {
  const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
  if (!isPort(n)) throw new PveError("reponse inattendue de Proxmox");
  return n;
}

function str(v: unknown): string {
  if (typeof v !== "string" || !v) throw new PveError("reponse inattendue de Proxmox");
  return v;
}

export class ConsoleManager {
  private readonly sessions = new Map<string, Session>();
  /** Starts in flight; a stop that arrives meanwhile marks them cancelled. */
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly deps: ConsoleManagerDeps) {}

  async startTerm(id: string, hostId: string, node: string, cols: number, rows: number): Promise<void> {
    const p = this.reserve(id, hostId);
    try {
      if (!isNodeName(node)) throw new Error("noeud invalide");
      const t = await this.deps.transport(hostId);
      if (p.cancelled) return;
      const r = await t.request<Record<string, unknown> | null>("POST", `/nodes/${node}/termproxy`);
      if (p.cancelled) return;
      const user = str(r?.user);
      const ticket = str(r?.ticket);
      const port = proxyPort(r?.port);
      const ws = await t.openWebSocket(
        `/nodes/${node}/vncwebsocket?port=${port}&vncticket=${encodeURIComponent(ticket)}`,
      );
      const handshake = new TermproxyHandshake(user, ticket);
      const s: Session = {
        hostId,
        ws,
        kind: "term",
        handshake,
        decoder: new StringDecoder("utf8"),
        ready: false,
        cols,
        rows,
      };
      this.attach(id, s, (buf) => this.onTermData(id, s, buf));
      if (p.cancelled) {
        this.finish(s);
        return;
      }
      this.sessions.set(id, s);
      ws.send(handshake.hello());
    } finally {
      this.pending.delete(id);
    }
  }

  async startVnc(id: string, hostId: string, node: string, kind: VncKind, vmid: number): Promise<VncStart> {
    const p = this.reserve(id, hostId);
    try {
      if (!isNodeName(node)) throw new Error("noeud invalide");
      if (kind !== "qemu" && kind !== "lxc") throw new Error("type invalide");
      if (!isVmid(vmid)) throw new Error("vmid invalide");
      const t = await this.deps.transport(hostId);
      if (p.cancelled) throw new Error("session arretee");
      const params: Record<string, number> =
        kind === "qemu" ? { websocket: 1, "generate-password": 1 } : { websocket: 1 };
      const r = await t.request<Record<string, unknown> | null>(
        "POST",
        `/nodes/${node}/${kind}/${vmid}/vncproxy`,
        params,
      );
      if (p.cancelled) throw new Error("session arretee");
      const ticket = str(r?.ticket);
      const port = proxyPort(r?.port);
      const password = kind === "qemu" ? str(r?.password) : ticket;
      const ws = await t.openWebSocket(
        `/nodes/${node}/${kind}/${vmid}/vncwebsocket?port=${port}&vncticket=${encodeURIComponent(ticket)}`,
        ["binary"],
      );
      const s: Session = { hostId, ws, kind: "vnc", ready: true, cols: 0, rows: 0 };
      this.attach(id, s, (buf) => {
        if (buf.length) this.deps.emit(IPC.evConsoleBinary, id, new Uint8Array(buf));
      });
      if (p.cancelled) {
        this.finish(s);
        throw new Error("session arretee");
      }
      this.sessions.set(id, s);
      return { password };
    } finally {
      this.pending.delete(id);
    }
  }

  input(id: string, data: string): void {
    const s = this.sessions.get(id);
    if (!s || s.kind !== "term" || !s.ready) return;
    if (typeof data !== "string" || Buffer.byteLength(data, "utf8") > MAX_INPUT_BYTES)
      throw new Error("entree trop longue");
    this.write(s, encodeInput(data));
  }

  resize(id: string, cols: number, rows: number): void {
    const s = this.sessions.get(id);
    if (!s || s.kind !== "term") return;
    s.cols = cols;
    s.rows = rows;
    if (s.ready) this.write(s, encodeResize(cols, rows));
  }

  send(id: string, data: Uint8Array): void {
    const s = this.sessions.get(id);
    if (!s || s.kind !== "vnc") return;
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_FRAME_BYTES) throw new Error("trame trop grande");
    this.write(s, data);
  }

  stop(id: string): void {
    const p = this.pending.get(id);
    if (p) p.cancelled = true;
    this.drop(id);
  }

  stopHost(hostId: string): void {
    for (const p of this.pending.values()) if (p.hostId === hostId) p.cancelled = true;
    for (const [id, s] of [...this.sessions]) if (s.hostId === hostId) this.drop(id);
  }

  stopAll(): void {
    for (const p of this.pending.values()) p.cancelled = true;
    for (const id of [...this.sessions.keys()]) this.drop(id);
  }

  private reserve(id: string, hostId: string): Pending {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new Error("identifiant de session invalide");
    if (this.sessions.has(id) || this.pending.has(id)) throw new Error("identifiant de session deja utilise");
    const p = { hostId, cancelled: false };
    this.pending.set(id, p);
    return p;
  }

  private write(s: Session, data: string | Uint8Array): void {
    if (s.ws.readyState !== WS_OPEN) return;
    s.ws.send(data);
  }

  /** Handlers go on right after open; they act only while the session is the current one. */
  private attach(id: string, s: Session, onData: (buf: Buffer) => void): void {
    const current = () => this.sessions.get(id) === s;
    s.ws.on("message", (data: unknown) => {
      if (current()) onData(toBuffer(data));
    });
    s.ws.on("error", (e: Error) => {
      if (current()) this.end(id, messageOf(e));
    });
    s.ws.on("close", () => {
      if (current()) this.end(id, s.kind === "term" && !s.ready ? AUTH_REFUSED : undefined);
    });
  }

  private onTermData(id: string, s: Session, buf: Buffer): void {
    let rest = buf;
    if (!s.ready) {
      try {
        const r = s.handshake!.feed(buf);
        if (!r.ready) return;
        rest = r.rest;
      } catch (e) {
        this.end(id, messageOf(e));
        return;
      }
      s.ready = true;
      this.write(s, encodeResize(s.cols, s.rows));
      s.timer = setInterval(() => this.write(s, TERM_PING), this.deps.pingMs ?? 30000);
      s.timer.unref?.();
    }
    const text = s.decoder!.write(rest);
    if (text) this.deps.emit(IPC.evConsoleData, id, text);
  }

  private finish(s: Session): void {
    if (s.timer) clearInterval(s.timer);
    s.timer = undefined;
    try {
      s.ws.close();
    } catch {
      // Already closing.
    }
  }

  /** Local stop: the view that asked for it is gone, nothing is emitted. */
  private drop(id: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.finish(s);
  }

  private end(id: string, error?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    this.finish(s);
    const tail = s.decoder?.end();
    if (tail) this.deps.emit(IPC.evConsoleData, id, tail);
    this.deps.emit(IPC.evConsoleEnd, id, ...(error ? [error] : []));
  }
}
