import { randomUUID } from "node:crypto";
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
  stream: NodeJS.ReadableStream;
  exec?: ExecHandle;
}

const SHELL_NOT_FOUND_CODES = new Set([126, 127]);

function messageOf(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

export class SessionManager {
  private readonly sessions = new Map<string, Session>();

  constructor(private readonly deps: SessionManagerDeps) {}

  async startLogs(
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

    const id = randomUUID();
    this.sessions.set(id, { stream });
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

  async startExec(hostId: HostId, containerId: string, opts: ExecOptions): Promise<string> {
    const docker = await this.deps.docker(hostId);
    const exec = await docker.getContainer(containerId).exec({
      Cmd: [opts.shell],
      Tty: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      ...(opts.user ? { User: opts.user } : {}),
    });
    const stream = (await exec.start({ hijack: true, stdin: true })) as unknown as Duplex;
    const id = randomUUID();
    this.sessions.set(id, { stream, exec });
    const decoder = new StringDecoder("utf8");
    stream.on("data", (chunk: Buffer | string) => {
      const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
      if (text) this.deps.emit(IPC.evSessionData, id, text);
    });
    stream.on("error", (e: Error) => this.end(id, messageOf(e)));
    const onRemoteEnd = () => void this.endExec(id, opts.shell);
    stream.on("end", onRemoteEnd);
    stream.on("close", onRemoteEnd);
    try {
      await exec.resize({ h: opts.rows, w: opts.cols });
    } catch {
      // The initial size is best effort, the exec may already be gone.
    }
    return id;
  }

  input(sessionId: string, data: string): void {
    const s = this.sessions.get(sessionId);
    if (!s?.exec) return;
    (s.stream as Duplex).write(data);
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
    this.end(sessionId);
  }

  stopAll(): void {
    for (const id of [...this.sessions.keys()]) this.end(id);
  }

  count(): number {
    return this.sessions.size;
  }

  private async endExec(id: string, shell: string): Promise<void> {
    const s = this.sessions.get(id);
    if (!s?.exec) return;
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
