import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { IPC } from "../../common/types";
import { SessionManager } from "./sessions";

import type { DockerLike } from "./watcher";

function frame(text: string, type = 1): Buffer {
  const body = Buffer.from(text, "utf8");
  const header = Buffer.alloc(8);
  header.writeUInt8(type, 0);
  header.writeUInt32BE(body.length, 4);
  return Buffer.concat([header, body]);
}

function setup(opts: { tty?: boolean; exitCode?: number } = {}) {
  const logStream = new PassThrough();
  const execStream = new PassThrough();
  const exec = {
    start: vi.fn(async () => execStream),
    resize: vi.fn(async () => undefined),
    inspect: vi.fn(async () => ({ ExitCode: opts.exitCode ?? 0 })),
  };
  const container = {
    inspect: vi.fn(async () => ({ Config: { Tty: opts.tty ?? false } })),
    logs: vi.fn(async () => logStream),
    exec: vi.fn(async () => exec),
  };
  const docker = { getContainer: vi.fn(() => container) } as unknown as DockerLike;
  const emit = vi.fn();
  const mgr = new SessionManager({ docker: async () => docker, emit });
  return { mgr, emit, container, exec, logStream, execStream };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const ends = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls.filter((c) => c[0] === IPC.evSessionEnd);

describe("SessionManager", () => {
  it("logs session streams demuxed text and ends on stop", async () => {
    const { mgr, emit, container, logStream } = setup();
    const id = await mgr.startLogs("h", "c1", { tail: 50, timestamps: true });
    expect(container.logs).toHaveBeenCalledWith(expect.objectContaining({ follow: true, tail: 50, timestamps: true }));
    const f = frame("hello\n");
    logStream.write(f.subarray(0, 5));
    logStream.write(f.subarray(5));
    await tick();
    expect(emit).toHaveBeenCalledWith(IPC.evSessionData, id, "hello\n");
    expect(mgr.count()).toBe(1);
    mgr.stop(id);
    expect(logStream.destroyed).toBe(true);
    expect(mgr.count()).toBe(0);
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id]]);
  });

  it("logs of a tty container bypass demux and keep split multibyte characters", async () => {
    const { mgr, emit, logStream } = setup({ tty: true });
    const id = await mgr.startLogs("h", "c1", { tail: 10, timestamps: false });
    const b = Buffer.from("aéb", "utf8");
    logStream.write(b.subarray(0, 2));
    logStream.write(b.subarray(2));
    await tick();
    const text = emit.mock.calls
      .filter((c) => c[0] === IPC.evSessionData && c[1] === id)
      .map((c) => c[2])
      .join("");
    expect(text).toBe("aéb");
  });

  it("exec forwards input and output", async () => {
    const { mgr, emit, container, exec, execStream } = setup();
    const id = await mgr.startExec("h", "c1", { shell: "/bin/sh", user: "root", cols: 80, rows: 24 });
    expect(container.exec).toHaveBeenCalledWith({
      Cmd: ["/bin/sh"],
      Tty: true,
      AttachStdin: true,
      AttachStdout: true,
      AttachStderr: true,
      User: "root",
    });
    expect(exec.start).toHaveBeenCalledWith({ hijack: true, stdin: true });
    const received: string[] = [];
    execStream.on("data", (d) => received.push(d.toString()));
    mgr.input(id, "ls\n");
    execStream.write("out");
    await tick();
    expect(received.join("")).toContain("ls\n");
    expect(emit).toHaveBeenCalledWith(IPC.evSessionData, id, "out");
    await mgr.resize(id, 100, 30);
    expect(exec.resize).toHaveBeenCalledWith({ h: 30, w: 100 });
  });

  it("exec end on remote exit emits session end", async () => {
    const { mgr, emit, execStream } = setup();
    const id = await mgr.startExec("h", "c1", { shell: "/bin/sh", cols: 80, rows: 24 });
    execStream.end();
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id]]);
    expect(mgr.count()).toBe(0);
    mgr.input(id, "x");
    await expect(mgr.resize(id, 1, 1)).resolves.toBeUndefined();
    mgr.stop(id);
    await tick();
    expect(ends(emit)).toHaveLength(1);
  });

  it("exec reports shell not found on exit code 127", async () => {
    const { mgr, emit, execStream } = setup({ exitCode: 127 });
    const id = await mgr.startExec("h", "c1", { shell: "/bin/zsh", cols: 80, rows: 24 });
    execStream.end();
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id, "shell not found: /bin/zsh"]]);
  });

  it("stopAll closes every session", async () => {
    const { mgr, emit, logStream, execStream } = setup();
    await mgr.startLogs("h", "c1", { tail: 1, timestamps: false });
    await mgr.startExec("h", "c1", { shell: "/bin/sh", cols: 80, rows: 24 });
    expect(mgr.count()).toBe(2);
    mgr.stopAll();
    expect(logStream.destroyed).toBe(true);
    expect(execStream.destroyed).toBe(true);
    expect(mgr.count()).toBe(0);
    await tick();
    expect(ends(emit)).toHaveLength(2);
  });
});
