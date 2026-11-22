import { randomUUID } from "node:crypto";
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
  const docker = {
    getContainer: vi.fn(() => container),
  } as unknown as DockerLike;
  const emit = vi.fn();
  const mgr = new SessionManager({ docker: async () => docker, emit });
  return { mgr, emit, container, exec, logStream, execStream };
}

const tick = () => new Promise((r) => setTimeout(r, 10));
const ends = (emit: ReturnType<typeof vi.fn>) => emit.mock.calls.filter((c) => c[0] === IPC.evSessionEnd);

describe("SessionManager", () => {
  it("logs session streams demuxed text and ends on stop", async () => {
    const { mgr, emit, container, logStream } = setup();
    const id = await mgr.startLogs(randomUUID(), "h", "c1", {
      tail: 50,
      timestamps: true,
    });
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
    const id = await mgr.startLogs(randomUUID(), "h", "c1", {
      tail: 10,
      timestamps: false,
    });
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
    const id = await mgr.startExec(randomUUID(), "h", "c1", {
      shell: "/bin/sh",
      user: "root",
      cols: 80,
      rows: 24,
    });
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
    const id = await mgr.startExec(randomUUID(), "h", "c1", {
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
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
    const id = await mgr.startExec(randomUUID(), "h", "c1", {
      shell: "/bin/zsh",
      cols: 80,
      rows: 24,
    });
    execStream.end();
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id, "shell not found: /bin/zsh"]]);
  });

  it("stopAll closes every session", async () => {
    const { mgr, emit, logStream, execStream } = setup();
    await mgr.startLogs(randomUUID(), "h", "c1", {
      tail: 1,
      timestamps: false,
    });
    await mgr.startExec(randomUUID(), "h", "c1", {
      shell: "/bin/sh",
      cols: 80,
      rows: 24,
    });
    expect(mgr.count()).toBe(2);
    mgr.stopAll();
    expect(logStream.destroyed).toBe(true);
    expect(execStream.destroyed).toBe(true);
    expect(mgr.count()).toBe(0);
    await tick();
    expect(ends(emit)).toHaveLength(2);
  });

  it("stopHost closes only the sessions of that host", async () => {
    const { mgr, emit, logStream, execStream } = setup();
    const logsId = await mgr.startLogs(randomUUID(), "h", "c1", { tail: 1, timestamps: false });
    await mgr.startExec(randomUUID(), "g", "c1", { shell: "/bin/sh", cols: 80, rows: 24 });
    mgr.stopHost("h");
    expect(logStream.destroyed).toBe(true);
    expect(execStream.destroyed).toBe(false);
    expect(mgr.count()).toBe(1);
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, logsId]]);
  });

  it("rejects malformed and duplicate session ids before any docker call", async () => {
    const { mgr, container } = setup();
    await expect(mgr.startExec("nope", "h", "c1", { shell: "/bin/sh", cols: 1, rows: 1 })).rejects.toThrow();
    const id = randomUUID();
    await mgr.startLogs(id, "h", "c1", { tail: 1, timestamps: false });
    container.exec.mockClear();
    await expect(mgr.startExec(id, "h", "c1", { shell: "/bin/sh", cols: 1, rows: 1 })).rejects.toThrow(/in use/);
    expect(container.exec).not.toHaveBeenCalled();
  });

  it("an end emitted before start resolves carries the caller id", async () => {
    const { mgr, emit, exec, execStream } = setup({ exitCode: 127 });
    const id = randomUUID();
    exec.start.mockImplementation(async () => {
      setTimeout(() => execStream.end(), 0);
      return execStream;
    });
    exec.resize.mockImplementation(() => new Promise(() => undefined));
    const p = mgr.startExec(id, "h", "c1", {
      shell: "/bin/zsh",
      cols: 80,
      rows: 24,
    });
    await expect(p).resolves.toBe(id);
    await tick();
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id, "shell not found: /bin/zsh"]]);
  });

  it("input after remote end does not mask shell not found and inspect runs once", async () => {
    const { mgr, emit, exec, execStream } = setup({ exitCode: 126 });
    const id = await mgr.startExec(randomUUID(), "h", "c1", {
      shell: "/bin/zsh",
      cols: 80,
      rows: 24,
    });
    execStream.end();
    mgr.input(id, "late");
    await tick();
    expect(exec.inspect).toHaveBeenCalledTimes(1);
    expect(ends(emit)).toEqual([[IPC.evSessionEnd, id, "shell not found: /bin/zsh"]]);
  });
  describe("stop while start is pending", () => {
    function deferred<T>() {
      let resolve!: (v: T) => void;
      const promise = new Promise<T>((r) => {
        resolve = r;
      });
      return { promise, resolve };
    }

    it.each(["stop", "stopHost", "stopAll"] as const)("%s ends a pending logs session once it opens", async (how) => {
      const { mgr, emit, container, logStream } = setup();
      const inspect = deferred<{ Config: { Tty: boolean } }>();
      container.inspect.mockImplementation(() => inspect.promise);
      const id = randomUUID();
      const p = mgr.startLogs(id, "h", "c1", { tail: 1, timestamps: false });
      await tick();
      if (how === "stop") mgr.stop(id);
      else if (how === "stopHost") mgr.stopHost("h");
      else mgr.stopAll();
      inspect.resolve({ Config: { Tty: false } });
      await expect(p).resolves.toBe(id);
      expect(mgr.count()).toBe(0);
      expect(logStream.destroyed).toBe(true);
      await tick();
      expect(ends(emit)).toEqual([[IPC.evSessionEnd, id]]);
    });

    it("stopHost of another host leaves a pending session alone", async () => {
      const { mgr, container } = setup();
      const inspect = deferred<{ Config: { Tty: boolean } }>();
      container.inspect.mockImplementation(() => inspect.promise);
      const p = mgr.startLogs(randomUUID(), "h", "c1", { tail: 1, timestamps: false });
      await tick();
      mgr.stopHost("g");
      inspect.resolve({ Config: { Tty: false } });
      await p;
      expect(mgr.count()).toBe(1);
    });

    it("stop ends a pending exec once it opens, with one end event", async () => {
      const { mgr, emit, exec, execStream } = setup();
      const started = deferred<PassThrough>();
      exec.start.mockImplementation(() => started.promise);
      const id = randomUUID();
      const p = mgr.startExec(id, "h", "c1", { shell: "/bin/sh", cols: 80, rows: 24 });
      await tick();
      mgr.stop(id);
      started.resolve(execStream);
      await expect(p).resolves.toBe(id);
      expect(mgr.count()).toBe(0);
      expect(execStream.destroyed).toBe(true);
      await tick();
      expect(ends(emit)).toEqual([[IPC.evSessionEnd, id]]);
    });

    it("a cancelled start that fails leaves no cancellation behind", async () => {
      const { mgr, emit, container } = setup();
      const inspect = deferred<{ Config: { Tty: boolean } }>();
      container.inspect.mockImplementationOnce(() => inspect.promise.then(() => Promise.reject(new Error("gone"))));
      const id = randomUUID();
      const p = mgr.startLogs(id, "h", "c1", { tail: 1, timestamps: false });
      await tick();
      mgr.stop(id);
      inspect.resolve({ Config: { Tty: false } });
      await expect(p).rejects.toThrow("gone");
      await mgr.startLogs(id, "h", "c1", { tail: 1, timestamps: false });
      expect(mgr.count()).toBe(1);
      expect(ends(emit)).toEqual([]);
    });
  });
});
