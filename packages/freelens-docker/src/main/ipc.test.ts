import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { registerHandlers, shutdown } from "./ipc";
import { generateKeyPair } from "./ssh/keygen";

import type { HostDraft } from "../common/types";
import type { SessionManager } from "./docker/sessions";
import type { HostWatcher } from "./docker/watcher";
import type { CredentialStore } from "./hosts/secrets";
import type { MainDeps } from "./ipc";
import type { SshPool } from "./ssh/pool";

const docker = vi.hoisted(() => ({
  options: [] as unknown[],
  getContainer: (_id: string): unknown => ({}),
}));

vi.mock("dockerode", () => ({
  default: vi.fn(function Docker(this: unknown, opts: unknown) {
    docker.options.push(opts);
    return { getContainer: (id: string) => docker.getContainer(id) };
  }),
}));

const probe = vi.hoisted(() => ({
  probeHost:
    vi.fn<
      (
        address: string,
        port: number,
        username: string,
        privateKey: string,
      ) => Promise<{ fingerprint: string; dockerVersion?: string; error?: string }>
    >(),
}));

vi.mock("./ssh/pool", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ssh/pool")>()),
  probeHost: probe.probeHost,
}));

type Handler = (e: unknown, ...a: any[]) => unknown;

class MemoryStore implements CredentialStore {
  readonly values = new Map<string, string>();
  async get(key: string) {
    return this.values.get(key);
  }
  async set(key: string, v: string) {
    this.values.set(key, v);
  }
  async delete(key: string) {
    this.values.delete(key);
  }
}

const draft: HostDraft = {
  name: "Pi 4",
  transport: "ssh",
  address: "10.0.0.5",
  port: 22,
  username: "freelens",
};

let dir: string;
let handlers: Map<string, Handler>;
let deps: MainDeps;
let store: MemoryStore;
let calls: string[];
let homeBefore: string | undefined;

const call = (ch: string, ...args: unknown[]) => {
  const fn = handlers.get(ch);
  if (!fn) throw new Error(`no handler for ${ch}`);
  return (async () => fn({}, ...args))();
};

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "freelens-docker-ipc-"));
  homeBefore = process.env.HOME;
  process.env.HOME = dir;
  calls = [];
  docker.options = [];
  docker.getContainer = () => ({});
  probe.probeHost.mockReset();
  store = new MemoryStore();
  const registry = new HostRegistry(join(dir, "hosts.json"));
  await registry.load();
  deps = {
    registry,
    secrets: new HostSecrets(store),
    pool: {
      agentFor: vi.fn(() => new http.Agent()),
      closeHost: vi.fn(() => calls.push("pool.closeHost")),
      dispose: vi.fn(() => calls.push("pool.dispose")),
    } as unknown as SshPool,
    watcher: {
      refresh: vi.fn(async () => {
        calls.push("watcher.refresh");
      }),
      select: vi.fn(),
      stop: vi.fn(() => calls.push("watcher.stop")),
    } as unknown as HostWatcher,
    sessions: {
      startLogs: vi.fn(async (id: string) => id),
      startExec: vi.fn(async (id: string) => id),
      input: vi.fn(),
      resize: vi.fn(async () => {}),
      stop: vi.fn(),
      stopAll: vi.fn(() => calls.push("sessions.stopAll")),
    } as unknown as SessionManager,
    pendingKeys: new Map(),
  };
  handlers = new Map();
  registerHandlers({ handle: (ch, fn) => handlers.set(ch, fn) }, deps);
});

afterEach(async () => {
  process.env.HOME = homeBefore;
  await rm(dir, { recursive: true, force: true });
});

async function savedHost() {
  const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
  return (await call(IPC.hostsSave, draft, "SHA256:pinned", keyId)) as { id: string };
}

describe("registerHandlers", () => {
  it("registers every request channel", () => {
    const requests = Object.entries(IPC)
      .filter(([name]) => !name.startsWith("ev"))
      .map(([, ch]) => ch);
    expect([...handlers.keys()].sort()).toEqual([...requests].sort());
  });

  it("save rejects invalid draft with messages", async () => {
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    await expect(call(IPC.hostsSave, { ...draft, name: " ", port: 0 }, "SHA256:x", keyId)).rejects.toThrow(
      "name is required; port must be between 1 and 65535",
    );
    expect(deps.registry.list()).toEqual([]);
  });

  it("save rejects a new host without a key", async () => {
    await expect(call(IPC.hostsSave, draft, "SHA256:x")).rejects.toThrow("a private key is required");
    expect(deps.registry.list()).toEqual([]);
  });

  it("generated private key never leaves main", async () => {
    const result = await call(IPC.keyGenerate);
    const { keyId, publicKey } = result as { keyId: string; publicKey: string };
    expect(JSON.stringify(result)).not.toContain("PRIVATE KEY");
    expect(publicKey.startsWith("ssh-ed25519 ")).toBe(true);
    expect(deps.pendingKeys.get(keyId)).toContain("PRIVATE KEY");
  });

  it("imported private key never leaves main", async () => {
    const { privateKey, publicKey } = generateKeyPair("imported");
    const result = await call(IPC.keyImport, privateKey);
    expect(JSON.stringify(result)).not.toContain("PRIVATE KEY");
    expect(result).toMatchObject({ publicKey });
    expect(deps.pendingKeys.get((result as { keyId: string }).keyId)).toBe(privateKey);
  });

  it("import error does not echo the key material", async () => {
    const { privateKey } = generateKeyPair("broken");
    const lines = privateKey.trim().split("\n");
    const body = lines[1]!;
    const broken = `${lines[0]}\n${body.slice(0, 40)}\n${lines.at(-1)}\n`;
    const err = await call(IPC.keyImport, broken).catch((e: Error) => e);
    expect(err).toBeInstanceOf(Error);
    expect((err as Error).message).not.toContain("PRIVATE KEY");
    expect((err as Error).message).not.toContain(body.slice(0, 20));
    expect(deps.pendingKeys.size).toBe(0);
  });

  it("save moves pending key to secrets and refreshes watcher", async () => {
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    const pem = deps.pendingKeys.get(keyId)!;
    const host = await call(IPC.hostsSave, draft, "SHA256:pinned", keyId);
    expect(host).toMatchObject({ ...draft, id: "pi-4", hostKeyFingerprint: "SHA256:pinned" });
    expect(JSON.stringify(host)).not.toContain("PRIVATE KEY");
    expect(await deps.secrets.getPrivateKey("pi-4")).toBe(pem);
    expect(deps.pendingKeys.has(keyId)).toBe(false);
    expect(deps.pool.closeHost).toHaveBeenCalledWith("pi-4");
    expect(deps.watcher.refresh).toHaveBeenCalled();
    expect(calls).toEqual(["pool.closeHost", "watcher.refresh"]);
    expect(await call(IPC.hostsList)).toEqual([host]);
  });

  it("save of an existing host keeps its key when no key id is given", async () => {
    const { id } = await savedHost();
    const pem = await deps.secrets.getPrivateKey(id);
    const host = await call(IPC.hostsSave, { ...draft, id, port: 2222 }, "SHA256:new");
    expect(host).toMatchObject({ id, port: 2222, hostKeyFingerprint: "SHA256:new" });
    expect(await deps.secrets.getPrivateKey(id)).toBe(pem);
  });

  it("delete removes host, key and connections", async () => {
    const { id } = await savedHost();
    await call(IPC.hostsDelete, id);
    expect(deps.registry.list()).toEqual([]);
    expect(store.values.size).toBe(0);
    expect(deps.pool.closeHost).toHaveBeenLastCalledWith(id);
    expect(deps.watcher.refresh).toHaveBeenCalledTimes(2);
  });

  it("action on missing container returns NotFound", async () => {
    const { id } = await savedHost();
    const notFound = () =>
      Promise.reject(Object.assign(new Error("(HTTP code 404) no such container"), { statusCode: 404 }));
    docker.getContainer = () => ({ stop: notFound, inspect: notFound });
    await expect(call(IPC.containersAction, id, "abc", "stop")).rejects.toThrow("container not found: abc");
    await expect(call(IPC.containersInspect, id, "abc")).rejects.toThrow("container not found: abc");
  });

  it("action runs on a dockerode http client over the pool agent", async () => {
    const { id } = await savedHost();
    const restart = vi.fn(async () => undefined);
    docker.getContainer = () => ({ restart });
    await call(IPC.containersAction, id, "abc", "restart");
    expect(restart).toHaveBeenCalled();
    expect(docker.options[0]).toMatchObject({ protocol: "http", host: "docker", port: 80 });
    expect((docker.options[0] as { agent: unknown }).agent).toBeInstanceOf(http.Agent);
    expect(deps.pool.agentFor).toHaveBeenCalledWith(
      expect.objectContaining({ id }),
      await deps.secrets.getPrivateKey(id),
    );
  });

  it("action rejects an unknown action", async () => {
    const { id } = await savedHost();
    await expect(call(IPC.containersAction, id, "abc", "kill")).rejects.toThrow("unknown action: kill");
  });

  it("test with a pending key reports fingerprint and known_hosts match", async () => {
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    const { publicKey } = generateKeyPair("host");
    const blob = publicKey.split(" ")[1]!;
    await import("node:fs/promises").then((fs) => fs.mkdir(join(dir, ".ssh")));
    await writeFile(join(dir, ".ssh", "known_hosts"), `10.0.0.5 ssh-ed25519 ${blob}\n`);
    const { fingerprintOf } = await import("./ssh/host-key");
    const fp = fingerprintOf(Buffer.from(blob, "base64"));
    probe.probeHost.mockResolvedValue({ fingerprint: fp, dockerVersion: "27.3.1" });
    const result = await call(IPC.hostsTest, draft, keyId);
    expect(result).toEqual({ ok: true, fingerprint: fp, knownHostsMatch: true, dockerVersion: "27.3.1" });
    expect(probe.probeHost).toHaveBeenCalledWith("10.0.0.5", 22, "freelens", deps.pendingKeys.get(keyId));
  });

  it("test without key exchange has no fingerprint", async () => {
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    probe.probeHost.mockResolvedValue({ fingerprint: "", error: "connect ECONNREFUSED 10.0.0.5:22" });
    const result = await call(IPC.hostsTest, draft, keyId);
    expect(result).toEqual({ ok: false, knownHostsMatch: false, error: "connect ECONNREFUSED 10.0.0.5:22" });
  });

  it("test of a saved host uses its stored key", async () => {
    const { id } = await savedHost();
    probe.probeHost.mockResolvedValue({ fingerprint: "SHA256:pinned", dockerVersion: "27.3.1" });
    const result = await call(IPC.hostsTest, { ...draft, id });
    expect(result).toMatchObject({ ok: true, knownHostsMatch: false });
    expect(probe.probeHost).toHaveBeenCalledWith("10.0.0.5", 22, "freelens", await deps.secrets.getPrivateKey(id));
  });

  it("session channels take the renderer session id first", async () => {
    const sid = "6f1c2b9e-1d2a-4f5b-9c3d-2e4f6a8b0c1d";
    await call(IPC.logsStart, sid, "pi-4", "abc", { tail: 100, timestamps: false });
    expect(deps.sessions.startLogs).toHaveBeenCalledWith(sid, "pi-4", "abc", { tail: 100, timestamps: false });
    const opts = { shell: "/bin/sh", cols: 80, rows: 24 };
    await call(IPC.execStart, sid, "pi-4", "abc", opts);
    expect(deps.sessions.startExec).toHaveBeenCalledWith(sid, "pi-4", "abc", opts);
    await call(IPC.execInput, sid, "ls\r");
    expect(deps.sessions.input).toHaveBeenCalledWith(sid, "ls\r");
    await call(IPC.execResize, sid, 100, 30);
    expect(deps.sessions.resize).toHaveBeenCalledWith(sid, 100, 30);
    await call(IPC.execStop, sid);
    await call(IPC.logsStop, sid);
    expect(deps.sessions.stop).toHaveBeenCalledTimes(2);
    await call(IPC.watchSelect, null);
    expect(deps.watcher.select).toHaveBeenCalledWith(null);
  });
});

describe("shutdown", () => {
  it("deactivate disposes pool and sessions", () => {
    deps.pendingKeys.set("k", "secret");
    shutdown(deps);
    expect(calls).toEqual(["sessions.stopAll", "watcher.stop", "pool.dispose"]);
    expect(deps.pendingKeys.size).toBe(0);
  });
});
