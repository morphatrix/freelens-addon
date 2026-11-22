import { StringDecoder } from "node:string_decoder";
import { IPC } from "../../common/types";
import { demuxLogFrames } from "./mapping";
import type { Duplex } from "node:stream";

import type { ExecOptions, HostId } from "../../common/types";
import type { DockerLike } from "./watcher";

export interface SessionManagerDeps {
  docker: (hostId: HostId) => Promise<DockerLike>;
  emit: (channel: string, ...args: unknown[]) => void;
}

interface ExecHandle {
  resize(opts: { h: number; w: number }): Promise<unknown>;
  inspect(): Promise<{ ExitCode?: number | null }>;
}

interface Session {
  hostId: HostId;
  stream: NodeJS.ReadableStream;
  exec?: ExecHandle;
  ending?: boolean;
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SHELL_NOT_FOUND_CODES = new Set([126, 127]);

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();
  /** Starts in flight; a stop that arrives meanwhile marks them cancelled. */
  private readonly pending = new Map<string, { hostId: HostId; cancelled: boolean }>();

  constructor(private readonly deps: SessionManagerDeps) {}

  async startLogs(
    sessionId: string,
    hostId: HostId,
    containerId: string,
    opts: { tail: number; timestamps: boolean },
  ): Promise<string> {
    this.reserve(sessionId, hostId);
    return this.settle(sessionId, this.openLogs(sessionId, hostId, containerId, opts));
  }

  async startExec(sessionId: string, hostId: HostId, containerId: string, opts: ExecOptions): Promise<string> {
    this.reserve(sessionId, hostId);
    return this.settle(sessionId, this.openExec(sessionId, hostId, containerId, opts));
  }

  private reserve(sessionId: string, hostId: HostId): void {
    if (!UUID_RE.test(sessionId)) throw new Error("invalid session id");
    if (this.sessions.has(sessionId) || this.pending.has(sessionId)) throw new Error("session id already in use");
    this.pending.set(sessionId, { hostId, cancelled: false });
  }

  /** Ends at once a session stopped while it was opening: the view that asked for it is gone. */
  private async settle(sessionId: string, opening: Promise<string>): Promise<string> {
    try {
      const id = await opening;
      if (this.pending.get(sessionId)?.cancelled) this.end(id);
      return id;
    } finally {
      this.pending.delete(sessionId);
    }
  }

  private cancel(predicate: (id: string, hostId: HostId) => boolean): void {
    for (const [id, p] of this.pending) if (predicate(id, p.hostId)) p.cancelled = true;
  }

  private async openLogs(
    id: string,
    hostId: HostId,
    containerId: string,
    opts: { tail: number; timestamps: boolean },
  ): Promise<string> {
    const docker = await this.deps.docker(hostId);
    const container = docker.getContainer(containerId);
    const info = await container.inspect();
    const tty = info.Config?.Tty === true;
    const stream = (await container.logs({
      follow: true,
      stdout: true,
      stderr: true,
      tail: opts.tail,
      timestamps: opts.timestamps,
    })) as unknown as NodeJS.ReadableStream;

    this.sessions.set(id, { hostId, stream });
    const decoder = new StringDecoder("utf8");
    let rest: Buffer = Buffer.alloc(0);
    stream.on("data", (chunk: Buffer | string) => {
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      let text: string;
      if (tty) {
        text = decoder.write(buf);
      } else {
        const out = demuxLogFrames(Buffer.concat([rest, buf]));
        rest = out.rest;
        text = out.text;
      }
      if (text) this.deps.emit(IPC.evSessionData, id, text);
    });
    stream.on("error", (e: Error) => this.end(id, messageOf(e)));
    stream.on("end", () => this.end(id));
    stream.on("close", () => this.end(id));
    return id;
  }

  private async openExec(id: string, hostId: HostId, containerId: string, opts: ExecOptions): Promise<string> {
    const docker = await this.deps.docker(hostId);
    const exec = await docker.getContainer(containerId).exec({
      Cmd: [opts.shell],
      Tty: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      ...(opts.user ? { User: opts.user } : {}),
    });
    const stream = (await exec.start({
      hijack: true,
      stdin: true,
    })) as unknown as Duplex;
    this.sessions.set(id, { hostId, stream, exec });
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text) this.deps.emit(IPC.evSessionData, id, text);
    });
    stream.on("error", (e: Error) => {
      if (this.sessions.get(id)?.ending) return;
      this.end(id, messageOf(e));
    });
    const onRemoteEnd = () => void this.endExec(id, opts.shell);
    stream.on("end", onRemoteEnd);
    stream.on("close", onRemoteEnd);
    exec.resize({ h: opts.rows, w: opts.cols }).catch(() => undefined);
    return id;
  }

  input(sessionId: string, data: string): void {
    const s = this.sessions.get(sessionId);
    if (!s?.exec || s.ending) return;
    const stream = s.stream as Duplex;
    if (stream.writableEnded || stream.destroyed) return;
    stream.write(data);
  }

  async resize(sessionId: string, cols: number, rows: number): Promise<void> {
    const s = this.sessions.get(sessionId);
    if (!s?.exec) return;
    try {
      await s.exec.resize({ h: rows, w: cols });
    } catch {
      // A resize racing the end of the session is harmless.
    }
  }

  stop(sessionId: string): void {
    this.cancel((id) => id === sessionId);
    this.end(sessionId);
  }

  stopAll(): void {
    this.cancel(() => true);
    for (const id of [...this.sessions.keys()]) this.end(id);
  }

  stopHost(hostId: HostId): void {
    this.cancel((_id, h) => h === hostId);
    for (const [id, s] of [...this.sessions]) if (s.hostId === hostId) this.end(id);
  }

  count(): number {
    return this.sessions.size;
  }

  private async endExec(id: string, shell: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s?.exec || s.ending) return;
    s.ending = true;
    let error: string | undefined;
    try {
      const { ExitCode } = await s.exec.inspect();
      if (typeof ExitCode === "number" && SHELL_NOT_FOUND_CODES.has(ExitCode)) error = `shell not found: ${shell}`;
    } catch {
      // Exit code unavailable: end without error.
    }
    this.end(id, error);
  }

  private end(id: string, error?: string): void {
    const s = this.sessions.get(id);
    if (!s) return;
    this.sessions.delete(id);
    (s.stream as Partial<Duplex>).destroy?.();
    if (error === undefined) this.deps.emit(IPC.evSessionEnd, id);
    else this.deps.emit(IPC.evSessionEnd, id, error);
  }
}
