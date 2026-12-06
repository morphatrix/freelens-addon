import { StringDecoder } from "node:string_decoder";
import { IPC } from "../common/types";
import { isNodeName, isPort, isVmid, MAX_FRAME_BYTES, MAX_INPUT_BYTES } from "../common/validate";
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

/** Where the frames and the end of one session go; deps.emit (broadcast) by default. */
export type ConsoleSink = (channel: string, ...args: unknown[]) => void;

/** The part of an Electron webContents the manager listens to; anything with on and removeListener fits. */
export interface ConsoleOwner {
  on(event: string, listener: (...args: any[]) => void): unknown;
  removeListener(event: string, listener: (...args: any[]) => void): unknown;
}

export const SESSION_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const AUTH_REFUSED = "authentification refusee par le proxy";
const PROXY_INTERRUPTED = "connexion au proxy interrompue";
const HOST_GONE = "hôte supprimé ou modifié";
/** Close codes of a proxy that hung up on purpose: normal closure, or no status at all. */
const CLEAN_CLOSE = new Set([1000, 1005]);
const WS_OPEN = 1;

interface Session {
  hostId: string;
  /** The guest of a VNC session, for stopGuest. */
  guest?: string;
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
  guest?: string;
  /** Set when main cancelled the start with its own reason. */
  reason?: string;
  cancelled: boolean;
  /** Set when main, not the renderer, cancelled the start: the view is still there and must be told. */
  notify: boolean;
}

interface OwnerEntry {
  ids: Set<string>;
  listeners: [string, (...args: any[]) => void][];
}

const guestKey = (hostId: string, node: string, kind: VncKind, vmid: number): string =>
  `${hostId}\n${node}\n${kind}\n${vmid}`;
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
  /** One set of listeners per webContents, not per session. */
  private readonly owners = new Map<ConsoleOwner, OwnerEntry>();
  private readonly ownerOf = new Map<string, ConsoleOwner>();
  /** Sessions that have their own sink; the others use deps.emit. */
  private readonly sinkOf = new Map<string, ConsoleSink>();

  constructor(private readonly deps: ConsoleManagerDeps) {}

  async startTerm(
    id: string,
    hostId: string,
    node: string,
    cols: number,
    rows: number,
    owner?: ConsoleOwner,
  ): Promise<void> {
    const p = this.reserve(id, hostId, owner);
    try {
      if (!isNodeName(node)) throw new Error("noeud invalide");
      const t = await this.deps.transport(hostId);
      if (p.cancelled) return this.cancelledTerm(id, p);
      const r = await t.request<Record<string, unknown> | null>("POST", `/nodes/${node}/termproxy`);
      if (p.cancelled) return this.cancelledTerm(id, p);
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
        return this.cancelledTerm(id, p);
      }
      this.sessions.set(id, s);
      ws.send(handshake.hello());
    } finally {
      this.settle(id);
    }
  }

  async startVnc(
    id: string,
    hostId: string,
    node: string,
    kind: VncKind,
    vmid: number,
    owner?: ConsoleOwner,
    sink?: ConsoleSink,
  ): Promise<VncStart> {
    const guest = guestKey(hostId, node, kind, vmid);
    const p = this.reserve(id, hostId, owner);
    p.guest = guest;
    if (sink) this.sinkOf.set(id, sink);
    try {
      if (!isNodeName(node)) throw new Error("noeud invalide");
      if (kind !== "qemu" && kind !== "lxc") throw new Error("type invalide");
      if (!isVmid(vmid)) throw new Error("vmid invalide");
      const t = await this.deps.transport(hostId);
      if (p.cancelled) throw this.cancelledVnc(p);
      const params: Record<string, number> =
        kind === "qemu" ? { websocket: 1, "generate-password": 1 } : { websocket: 1 };
      const r = await t.request<Record<string, unknown> | null>(
        "POST",
        `/nodes/${node}/${kind}/${vmid}/vncproxy`,
        params,
      );
      if (p.cancelled) throw this.cancelledVnc(p);
      const ticket = str(r?.ticket);
      const port = proxyPort(r?.port);
      const password = kind === "qemu" ? str(r?.password) : ticket;
      const ws = await t.openWebSocket(
        `/nodes/${node}/${kind}/${vmid}/vncwebsocket?port=${port}&vncticket=${encodeURIComponent(ticket)}`,
        ["binary"],
      );
      const s: Session = { hostId, guest, ws, kind: "vnc", ready: true, cols: 0, rows: 0 };
      this.attach(id, s, (buf) => {
        if (buf.length) this.emitTo(id, IPC.evConsoleBinary, id, new Uint8Array(buf));
      });
      if (p.cancelled) {
        this.finish(s);
        throw this.cancelledVnc(p);
      }
      this.sessions.set(id, s);
      return { password };
    } finally {
      this.settle(id);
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

  send(id: string, data: Uint8Array, owner?: ConsoleOwner): void {
    const s = this.sessions.get(id);
    if (!s || s.kind !== "vnc" || !this.ownedBy(id, owner)) return;
    if (!(data instanceof Uint8Array) || data.byteLength > MAX_FRAME_BYTES) throw new Error("trame trop grande");
    this.write(s, data);
  }

  /** With owner (a detached window), a stop from another webContents than the one that started the session does nothing. */
  stop(id: string, owner?: ConsoleOwner): void {
    if (!this.ownedBy(id, owner)) return;
    const p = this.pending.get(id);
    if (p) p.cancelled = true;
    this.drop(id);
  }

  /** The host was deleted or edited: its views are still open, so each one is told the session ended. */
  stopHost(hostId: string): void {
    for (const p of this.pending.values()) {
      if (p.hostId === hostId) {
        p.cancelled = true;
        p.notify = true;
      }
    }
    for (const [id, s] of [...this.sessions]) if (s.hostId === hostId) this.end(id, HOST_GONE);
  }

  /**
   * The guest is being detached into its own window: its VNC sessions of the panel (no sink of their own, not the
   * ones of a detached window) end with the reason, so that two connections never overlap.
   */
  stopGuest(hostId: string, node: string, kind: VncKind, vmid: number, reason: string): void {
    const guest = guestKey(hostId, node, kind, vmid);
    for (const [id, p] of this.pending) {
      if (p.guest === guest && !this.sinkOf.has(id)) {
        p.cancelled = true;
        p.reason = reason;
      }
    }
    for (const [id, s] of [...this.sessions]) if (s.guest === guest && !this.sinkOf.has(id)) this.end(id, reason);
  }

  /** The renderer behind these sessions is gone or reloaded: nobody is left to tell. */
  stopOwner(owner: ConsoleOwner): void {
    const entry = this.owners.get(owner);
    if (!entry) return;
    for (const id of [...entry.ids]) this.stop(id);
  }

  stopAll(): void {
    for (const p of this.pending.values()) p.cancelled = true;
    for (const id of [...this.sessions.keys()]) this.drop(id);
  }

  private ownedBy(id: string, owner: ConsoleOwner | undefined): boolean {
    return owner === undefined || this.ownerOf.get(id) === owner;
  }

  private emitTo(id: string, channel: string, ...args: unknown[]): void {
    (this.sinkOf.get(id) ?? this.deps.emit)(channel, ...args);
  }

  private reserve(id: string, hostId: string, owner?: ConsoleOwner): Pending {
    if (typeof id !== "string" || !SESSION_ID_RE.test(id)) throw new Error("identifiant de session invalide");
    if (this.sessions.has(id) || this.pending.has(id)) throw new Error("identifiant de session deja utilise");
    const p = { hostId, cancelled: false, notify: false };
    this.pending.set(id, p);
    if (owner) this.bind(id, owner);
    return p;
  }

  private bind(id: string, owner: ConsoleOwner): void {
    let entry = this.owners.get(owner);
    if (!entry) {
      const stopAll = () => this.stopOwner(owner);
      // A main-frame navigation (reload included) drops the page and its React cleanups without running them.
      const onNavigate = (...args: any[]) => {
        const first = args[0];
        const details = typeof first === "object" && first !== null && "isMainFrame" in first ? first : undefined;
        const isMainFrame = details ? details.isMainFrame : args[3];
        const sameDocument = details ? details.isSameDocument : args[2];
        if (isMainFrame !== false && !sameDocument) stopAll();
      };
      entry = {
        ids: new Set(),
        listeners: [
          ["destroyed", stopAll],
          ["render-process-gone", stopAll],
          ["did-start-navigation", onNavigate],
        ],
      };
      for (const [ev, fn] of entry.listeners) owner.on(ev, fn);
      this.owners.set(owner, entry);
    }
    entry.ids.add(id);
    this.ownerOf.set(id, owner);
  }

  /** The id left the manager: its webContents loses its listeners once no session of it remains. */
  private unbind(id: string): void {
    this.sinkOf.delete(id);
    const owner = this.ownerOf.get(id);
    if (!owner) return;
    this.ownerOf.delete(id);
    const entry = this.owners.get(owner);
    if (!entry) return;
    entry.ids.delete(id);
    if (entry.ids.size > 0) return;
    this.owners.delete(owner);
    for (const [ev, fn] of entry.listeners) owner.removeListener(ev, fn);
  }

  private settle(id: string): void {
    this.pending.delete(id);
    if (!this.sessions.has(id)) this.unbind(id);
  }

  private cancelledTerm(id: string, p: Pending): void {
    if (p.notify) this.deps.emit(IPC.evConsoleEnd, id, HOST_GONE);
  }

  private cancelledVnc(p: Pending): Error {
    return new Error(p.reason ?? (p.notify ? HOST_GONE : "session arretee"));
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
      if (!current()) return;
      this.end(id, s.kind === "term" && !s.ready ? PROXY_INTERRUPTED : messageOf(e));
    });
    s.ws.on("close", (code?: number) => {
      if (!current()) return;
      if (s.kind === "term" && !s.ready) {
        this.end(id, code === undefined || CLEAN_CLOSE.has(code) ? AUTH_REFUSED : PROXY_INTERRUPTED);
      } else {
        this.end(id);
      }
    });
  }

  private onTermData(id: string, s: Session, buf: Buffer): void {
    let rest = buf;
    if (!s.ready) {
      try {
        const r = s.handshake!.feed(buf);
        if (!r.ready) return;
        rest = r.rest;
      } catch {
        this.end(id, AUTH_REFUSED);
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
    this.unbind(id);
    this.finish(s);
  }

  private end(id: string, error?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    const sink = this.sinkOf.get(id);
    this.sessions.delete(id);
    this.unbind(id);
    this.finish(s);
    const tail = s.decoder?.end();
    if (tail) this.deps.emit(IPC.evConsoleData, id, tail);
    (sink ?? this.deps.emit)(IPC.evConsoleEnd, id, ...(error ? [error] : []));
  }
}
