import { EventEmitter } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { IPC } from "../common/types";
import { HostRegistry } from "./hosts/registry";
import { HostSecrets } from "./hosts/secrets";
import { dockerClients, registerHandlers, shutdown } from "./ipc";
import { generateKeyPair } from "./ssh/keygen";
import { SshPool } from "./ssh/pool";
import type { Duplex } from "node:stream";

import type { ConnectConfig } from "ssh2";

import type { ContainerDetail, HostConfig, HostDraft } from "../common/types";
import type { SessionManager } from "./docker/sessions";
import type { HostWatcher } from "./docker/watcher";
import type { CredentialStore } from "./hosts/secrets";
import type { MainDeps } from "./ipc";
import type { SshClientLike } from "./ssh/pool";

const docker = vi.hoisted(() => ({
  options: [] as unknown[],
  getContainer: (_id: string): unknown => ({}),
  getImage: (_id: string): unknown => ({}),
}));

vi.mock("dockerode", () => ({
  default: vi.fn(function Docker(this: unknown, opts: unknown) {
    docker.options.push(opts);
    return { getContainer: (id: string) => docker.getContainer(id), getImage: (id: string) => docker.getImage(id) };
  }),
}));

const probe = vi.hoisted(() => ({
  scanHostKey: vi.fn<(target: unknown) => Promise<{ fingerprint: string; error?: string }>>(),
  probeHost:
    vi.fn<
      (
        target: { address: string; port: number; username: string; dockerCommand: string },
        auth: { privateKey: string } | { password: string },
        opts?: { expectedFingerprint?: string },
      ) => Promise<{ fingerprint: string; dockerVersion?: string; error?: string }>
    >(),
}));

vi.mock("./ssh/pool", async (importOriginal) => ({
  ...(await importOriginal<typeof import("./ssh/pool")>()),
  probeHost: probe.probeHost,
  scanHostKey: probe.scanHostKey,
}));

type Handler = (e: unknown, ...a: any[]) => unknown;

/** ssh2 stand-in: ready at once, every exec is a dial-stdio channel. */
class FakeSsh extends EventEmitter implements SshClientLike {
  config?: ConnectConfig;
  ended = false;
  channels: PassThrough[] = [];
  connect(config: ConnectConfig): this {
    this.config = config;
    setImmediate(() => this.emit("ready"));
    return this;
  }
  exec(_command: string, cb: (err: Error | undefined, stream: Duplex) => void): this {
    const stream = new PassThrough();
    this.channels.push(stream);
    setImmediate(() => cb(undefined, stream));
    return this;
  }
  end(): this {
    this.ended = true;
    setImmediate(() => this.emit("close"));
    return this;
  }
}

function connectVia(agent: unknown): Promise<Duplex | undefined> {
  const create = (agent as { createConnection: (o: object, cb: (e: Error | null, s?: Duplex) => void) => void })
    .createConnection;
  return new Promise((resolve, reject) => create.call(agent, {}, (e, s) => (e ? reject(e) : resolve(s))));
}

const lastAgent = () => (docker.options.at(-1) as { agent: http.Agent }).agent;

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
  auth: "key",
  dockerCommand: "docker system dial-stdio",
};

const target = { address: "10.0.0.5", port: 22, username: "freelens", dockerCommand: "docker system dial-stdio" };

let dir: string;
let handlers: Map<string, Handler>;
let deps: MainDeps;
let store: MemoryStore;
let calls: string[];
let ssh: FakeSsh[];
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
  docker.getImage = () => ({});
  probe.probeHost.mockReset();
  probe.scanHostKey.mockReset();
  store = new MemoryStore();
  const registry = new HostRegistry(join(dir, "hosts.json"));
  await registry.load();
  const secrets = new HostSecrets(store);
  ssh = [];
  const pool = new SshPool({
    connect: () => {
      const c = new FakeSsh();
      ssh.push(c);
      return c;
    },
  });
  const closeHost = pool.closeHost.bind(pool);
  const dispose = pool.dispose.bind(pool);
  vi.spyOn(pool, "agentFor");
  vi.spyOn(pool, "closeHost").mockImplementation((id) => {
    calls.push("pool.closeHost");
    closeHost(id);
  });
  vi.spyOn(pool, "dispose").mockImplementation(() => {
    calls.push("pool.dispose");
    dispose();
  });
  deps = {
    registry,
    secrets,
    pool,
    docker: dockerClients(registry, secrets, pool),
    watcher: {
      refresh: vi.fn(async () => {
        calls.push("watcher.refresh");
      }),
      select: vi.fn(),
      states: vi.fn(() => [{ hostId: "pi-4", status: "up", running: 1, total: 2 }]),
      stop: vi.fn(() => calls.push("watcher.stop")),
    } as unknown as HostWatcher,
    sessions: {
      startLogs: vi.fn(async (id: string) => id),
      startExec: vi.fn(async (id: string) => id),
      input: vi.fn(),
      resize: vi.fn(async () => {}),
      stop: vi.fn(),
      stopAll: vi.fn(() => calls.push("sessions.stopAll")),
      stopHost: vi.fn(),
    } as unknown as SessionManager,
    pendingKeys: new Map(),
    log: vi.fn(),
  };
  handlers = new Map();
  registerHandlers({ handle: (ch, fn) => handlers.set(ch, fn) }, deps);
});

afterEach(async () => {
  vi.useRealTimers();
  deps.pool.dispose();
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

  it("logs every pinned fingerprint change, and nothing when it is unchanged", async () => {
    const { id } = await savedHost();
    expect(deps.log).toHaveBeenLastCalledWith(`host ${id}: host key fingerprint pinned: SHA256:pinned`);
    vi.mocked(deps.log).mockClear();
    await call(IPC.hostsSave, { ...draft, id, port: 2222 }, "SHA256:pinned");
    expect(deps.log).not.toHaveBeenCalled();
    await call(IPC.hostsSave, { ...draft, id }, "SHA256:new");
    expect(deps.log).toHaveBeenCalledExactlyOnceWith(
      `host ${id}: host key fingerprint changed from SHA256:pinned to SHA256:new`,
    );
    for (const [line] of vi.mocked(deps.log).mock.calls) expect(line).not.toContain("PRIVATE");
  });

  it("logs no fingerprint change when the save fails", async () => {
    const { id } = await savedHost();
    vi.mocked(deps.log).mockClear();
    vi.spyOn(deps.registry, "upsert").mockRejectedValueOnce(new Error("disk full"));
    await expect(call(IPC.hostsSave, { ...draft, id }, "SHA256:new")).rejects.toThrow("disk full");
    expect(deps.log).not.toHaveBeenCalled();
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

  it("inspect leaves the image's defaults out of the compose service, image read once per image id", async () => {
    const { id } = await savedHost();
    const container = {
      Id: "c".repeat(64),
      Name: "/web",
      Image: "sha256:img",
      RestartCount: 0,
      State: { Status: "running" },
      HostConfig: { NetworkMode: "bridge" },
      Mounts: [],
      Config: { Image: "nginx", Env: ["PATH=/usr/bin", "MODE=prod"], Cmd: ["nginx"], Labels: {} },
      NetworkSettings: { Ports: {}, Networks: {} },
    };
    docker.getContainer = () => ({ inspect: async () => container });
    const imageInspect = vi.fn(async () => ({ Config: { Env: ["PATH=/usr/bin"], Cmd: ["nginx"] } }));
    docker.getImage = vi.fn(() => ({ inspect: imageInspect }));
    const detail = (await call(IPC.containersInspect, id, "web")) as ContainerDetail;
    expect(docker.getImage).toHaveBeenCalledWith("sha256:img");
    expect(detail.compose.config.environment).toEqual({ MODE: "prod" });
    expect(detail.compose.config).not.toHaveProperty("command");
    await call(IPC.containersInspect, id, "web");
    expect(imageInspect).toHaveBeenCalledTimes(1);
  });

  it("inspect keeps every setting when the image cannot be read, and retries it next time", async () => {
    const { id } = await savedHost();
    const container = {
      Id: "d".repeat(64),
      Name: "/web",
      Image: "sha256:gone",
      RestartCount: 0,
      State: { Status: "running" },
      HostConfig: { NetworkMode: "bridge" },
      Mounts: [],
      Config: { Image: "nginx", Env: ["PATH=/usr/bin"], Cmd: ["nginx"], Labels: {} },
      NetworkSettings: { Ports: {}, Networks: {} },
    };
    docker.getContainer = () => ({ inspect: async () => container });
    const imageInspect = vi.fn(async () => {
      throw new Error("no such image");
    });
    docker.getImage = () => ({ inspect: imageInspect });
    const detail = (await call(IPC.containersInspect, id, "web")) as ContainerDetail;
    expect(detail.compose.config.environment).toEqual({ PATH: "/usr/bin" });
    expect(detail.compose.config.command).toEqual(["nginx"]);
    await call(IPC.containersInspect, id, "web");
    expect(imageInspect).toHaveBeenCalledTimes(2);
  });

  it("action runs on a dockerode http client over the pool agent", async () => {
    const { id } = await savedHost();
    const restart = vi.fn(async () => undefined);
    docker.getContainer = () => ({ restart });
    await call(IPC.containersAction, id, "abc", "restart");
    expect(restart).toHaveBeenCalled();
    expect(docker.options[0]).toMatchObject({ protocol: "http", host: "docker", port: 80 });
    expect((docker.options[0] as { agent: unknown }).agent).toBeInstanceOf(http.Agent);
    expect(deps.pool.agentFor).toHaveBeenCalledWith(expect.objectContaining({ id }), {
      privateKey: await deps.secrets.getPrivateKey(id),
    });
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
    expect(probe.probeHost).toHaveBeenCalledWith(target, { privateKey: deps.pendingKeys.get(keyId) }, {});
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
    expect(probe.probeHost).toHaveBeenCalledWith(target, { privateKey: await deps.secrets.getPrivateKey(id) }, {});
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

describe("host edit and delete retire old connections", () => {
  it("a client obtained before save gets no connection with the old config after save", async () => {
    const { id } = await savedHost();
    const oldHost = deps.registry.get(id) as HostConfig;
    await deps.docker.forId(id);
    const oldAgent = lastAgent();
    (await connectVia(oldAgent))?.destroy();
    expect(ssh).toHaveLength(1);
    expect(ssh[0]!.config).toMatchObject({ host: "10.0.0.5" });

    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    const newPem = deps.pendingKeys.get(keyId);
    await call(IPC.hostsSave, { ...draft, id, address: "10.0.0.9" }, "SHA256:new", keyId);
    expect(ssh[0]!.ended).toBe(true);

    await expect(connectVia(oldAgent)).rejects.toThrow(`host configuration changed: ${id}`);
    await expect(deps.docker.forHost(oldHost)).rejects.toThrow(`host configuration changed: ${id}`);
    expect(ssh).toHaveLength(1);

    await deps.docker.forId(id);
    await connectVia(lastAgent());
    expect(ssh).toHaveLength(2);
    expect(ssh[1]!.config).toMatchObject({ host: "10.0.0.9", privateKey: newPem });
    expect(deps.pool.channelCount(id)).toBe(1);
  });

  it("delete leaves no idle connection", async () => {
    const { id } = await savedHost();
    const host = deps.registry.get(id) as HostConfig;
    await deps.docker.forId(id);
    const agent = lastAgent();
    const channel = await connectVia(agent);
    channel?.destroy();
    await new Promise((r) => setImmediate(r));
    expect(ssh[0]!.ended).toBe(false);

    await call(IPC.hostsDelete, id);
    expect(ssh.every((c) => c.ended)).toBe(true);
    expect(deps.sessions.stopHost).toHaveBeenCalledWith(id);
    await expect(connectVia(agent)).rejects.toThrow(`host configuration changed: ${id}`);
    await expect(deps.docker.forHost(host)).rejects.toThrow(`host configuration changed: ${id}`);
    await expect(deps.docker.forId(id)).rejects.toThrow(`unknown host: ${id}`);
    expect(ssh).toHaveLength(1);
    expect(deps.pool.channelCount(id)).toBe(0);
  });

  it("delete closes connections and refreshes even when the secret delete fails", async () => {
    const { id } = await savedHost();
    vi.spyOn(store, "delete").mockRejectedValueOnce(new Error("keychain locked"));
    calls = [];
    await expect(call(IPC.hostsDelete, id)).rejects.toThrow("keychain locked");
    expect(deps.registry.list()).toEqual([]);
    expect(calls).toEqual(["pool.closeHost", "pool.closeHost", "watcher.refresh"]);
  });

  it("save of an existing host keeps its old key when the registry write fails", async () => {
    const { id } = await savedHost();
    const oldPem = await deps.secrets.getPrivateKey(id);
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    vi.spyOn(deps.registry, "upsert").mockRejectedValueOnce(new Error("disk full"));
    await expect(call(IPC.hostsSave, { ...draft, id }, "SHA256:new", keyId)).rejects.toThrow("disk full");
    expect(await deps.secrets.getPrivateKey(id)).toBe(oldPem);
    expect(deps.pendingKeys.has(keyId)).toBe(true);
  });

  it("a failed registry write on save keeps memory unchanged and retires connections", async () => {
    const { id } = await savedHost();
    const before = deps.registry.get(id);
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    vi.spyOn(deps.registry as unknown as { write: () => Promise<void> }, "write").mockRejectedValueOnce(
      new Error("disk full"),
    );
    calls = [];
    await expect(call(IPC.hostsSave, { ...draft, id, address: "10.0.0.9" }, "SHA256:new", keyId)).rejects.toThrow(
      "disk full",
    );
    expect(deps.registry.get(id)).toBe(before);
    expect(calls).toEqual(["pool.closeHost"]);
  });

  it("a new host whose key cannot be stored is removed and its connections retired", async () => {
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    vi.spyOn(store, "set").mockRejectedValueOnce(new Error("keychain locked"));
    calls = [];
    await expect(call(IPC.hostsSave, draft, "SHA256:pinned", keyId)).rejects.toThrow("keychain locked");
    expect(deps.registry.list()).toEqual([]);
    expect(calls).toEqual(["pool.closeHost"]);
  });

  it("a failed registry remove keeps the host and its key", async () => {
    const { id } = await savedHost();
    const pem = await deps.secrets.getPrivateKey(id);
    vi.spyOn(deps.registry as unknown as { write: () => Promise<void> }, "write").mockRejectedValueOnce(
      new Error("disk full"),
    );
    calls = [];
    await expect(call(IPC.hostsDelete, id)).rejects.toThrow("disk full");
    expect(deps.registry.get(id)).toBeDefined();
    expect(await deps.secrets.getPrivateKey(id)).toBe(pem);
    expect(calls).toEqual(["pool.closeHost", "pool.closeHost", "watcher.refresh"]);
  });

  it("save of an existing host leaves the entry unchanged when the secret write fails", async () => {
    const { id } = await savedHost();
    const before = deps.registry.get(id);
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    vi.spyOn(store, "set").mockRejectedValueOnce(new Error("keychain locked"));
    await expect(call(IPC.hostsSave, { ...draft, id, port: 2222 }, "SHA256:new", keyId)).rejects.toThrow(
      "keychain locked",
    );
    expect(deps.registry.get(id)).toBe(before);
  });
});

describe("password auth", () => {
  const PASSWORD = "correct horse battery staple";
  const pwDraft: HostDraft = { ...draft, auth: "password", dockerCommand: "sudo -n docker system dial-stdio" };
  const pwTarget = { ...target, dockerCommand: "sudo -n docker system dial-stdio" };

  async function savedPasswordHost() {
    return (await call(IPC.hostsSave, pwDraft, "SHA256:pinned", undefined, PASSWORD)) as HostConfig;
  }

  /** Everything main handed back, wrote or logged must be free of the password. */
  async function expectNoPasswordOutsideSecrets(...returned: unknown[]) {
    const { readFile } = await import("node:fs/promises");
    expect(await readFile(join(dir, "hosts.json"), "utf8").catch(() => "")).not.toContain(PASSWORD);
    expect(JSON.stringify(await call(IPC.hostsList))).not.toContain(PASSWORD);
    for (const r of returned) expect(JSON.stringify(r)).not.toContain(PASSWORD);
    for (const args of vi.mocked(deps.log).mock.calls) expect(args.join(" ")).not.toContain(PASSWORD);
  }

  it("test of a new password host returns the fingerprint for confirmation without authenticating", async () => {
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:fp" });
    const result = await call(IPC.hostsTest, pwDraft, undefined, PASSWORD);
    expect(result).toEqual({ ok: false, fingerprint: "SHA256:fp", knownHostsMatch: false, authPending: true });
    expect(probe.scanHostKey).toHaveBeenCalledWith(pwTarget);
    expect(probe.probeHost).not.toHaveBeenCalled();
  });

  it("test of a new password host authenticates once the fingerprint is confirmed, against that key only", async () => {
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:fp" });
    probe.probeHost.mockResolvedValue({ fingerprint: "SHA256:fp", dockerVersion: "27.3.1" });
    const result = await call(IPC.hostsTest, pwDraft, undefined, PASSWORD, "SHA256:fp");
    expect(result).toEqual({ ok: true, fingerprint: "SHA256:fp", knownHostsMatch: false, dockerVersion: "27.3.1" });
    expect(probe.probeHost).toHaveBeenCalledWith(
      pwTarget,
      { password: PASSWORD },
      { expectedFingerprint: "SHA256:fp" },
    );
  });

  it("a confirmation of another fingerprint does not authenticate", async () => {
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:attacker" });
    const result = await call(IPC.hostsTest, pwDraft, undefined, PASSWORD, "SHA256:fp");
    expect(result).toMatchObject({ ok: false, fingerprint: "SHA256:attacker", authPending: true });
    expect(probe.probeHost).not.toHaveBeenCalled();
  });

  it("a pinned password host whose key changed shows the mismatch and never sends the stored password", async () => {
    const { id } = await savedPasswordHost();
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:attacker" });
    const result = await call(IPC.hostsTest, { ...pwDraft, id });
    expect(result).toEqual({
      ok: false,
      fingerprint: "SHA256:attacker",
      knownHostsMatch: false,
      authPending: true,
      error: "host key mismatch: expected SHA256:pinned, got SHA256:attacker",
    });
    expect(probe.probeHost).not.toHaveBeenCalled();
  });

  it("a scan that fails before key exchange is reported without authenticating", async () => {
    probe.scanHostKey.mockResolvedValue({ fingerprint: "", error: "connect ECONNREFUSED 10.0.0.5:22" });
    const result = await call(IPC.hostsTest, pwDraft, undefined, PASSWORD, "SHA256:fp");
    expect(result).toEqual({ ok: false, knownHostsMatch: false, error: "connect ECONNREFUSED 10.0.0.5:22" });
    expect(probe.probeHost).not.toHaveBeenCalled();
  });

  it("test of a new password host requires the password", async () => {
    await expect(call(IPC.hostsTest, pwDraft)).rejects.toThrow("a password is required");
    await expect(call(IPC.hostsTest, pwDraft, undefined, "")).rejects.toThrow("a password is required");
    expect(probe.scanHostKey).not.toHaveBeenCalled();
    expect(probe.probeHost).not.toHaveBeenCalled();
  });

  it("test of a saved password host with its pinned key uses the stored password", async () => {
    const { id } = await savedPasswordHost();
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:pinned" });
    probe.probeHost.mockResolvedValue({ fingerprint: "SHA256:pinned", dockerVersion: "27.3.1" });
    await call(IPC.hostsTest, { ...pwDraft, id });
    expect(probe.probeHost).toHaveBeenCalledWith(
      pwTarget,
      { password: PASSWORD },
      { expectedFingerprint: "SHA256:pinned" },
    );
  });

  it("concurrent saves of one host keep the secret of the save that succeeded", async () => {
    const { id } = await savedPasswordHost();
    vi.spyOn(deps.registry, "upsert").mockRejectedValueOnce(new Error("disk full"));
    const a = call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned", undefined, "password A");
    const b = call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned", undefined, "password B");
    await expect(a).rejects.toThrow("disk full");
    await b;
    expect(await deps.secrets.getPassword(id)).toBe("password B");
  });

  it("test of a key host switched to password requires the password", async () => {
    const { id } = await savedHost();
    await expect(call(IPC.hostsTest, { ...pwDraft, id })).rejects.toThrow("a password is required");
  });

  it("a refused authentication reaches the wizard as such, without the password", async () => {
    probe.scanHostKey.mockResolvedValue({ fingerprint: "SHA256:fp" });
    probe.probeHost.mockResolvedValue({ fingerprint: "SHA256:fp", error: "authentification refusée" });
    const result = await call(IPC.hostsTest, pwDraft, undefined, PASSWORD, "SHA256:fp");
    expect(result).toEqual({
      ok: false,
      fingerprint: "SHA256:fp",
      knownHostsMatch: false,
      error: "authentification refusée",
    });
    await expectNoPasswordOutsideSecrets(result);
  });

  it("save keeps the password in the credential store only, and connects with it", async () => {
    const host = await savedPasswordHost();
    expect(host).toMatchObject({ id: "pi-4", auth: "password", dockerCommand: "sudo -n docker system dial-stdio" });
    expect([...store.values.keys()]).toEqual(["host.pi-4.password"]);
    expect(store.values.get("host.pi-4.password")).toBe(PASSWORD);
    await expectNoPasswordOutsideSecrets(host);
    expect(deps.pool.closeHost).toHaveBeenCalledWith("pi-4");
    await deps.docker.forId("pi-4");
    await connectVia(lastAgent());
    expect(ssh[0]!.config).toMatchObject({ password: PASSWORD, tryKeyboard: true });
    expect(ssh[0]!.config).not.toHaveProperty("privateKey");
  });

  it("save of a new password host requires the password", async () => {
    await expect(call(IPC.hostsSave, pwDraft, "SHA256:x")).rejects.toThrow("a password is required");
    expect(deps.registry.list()).toEqual([]);
  });

  it("save of a password host without a password keeps the stored one", async () => {
    const { id } = await savedPasswordHost();
    await call(IPC.hostsSave, { ...pwDraft, id, port: 2222 }, "SHA256:pinned");
    expect(await deps.secrets.getPassword(id)).toBe(PASSWORD);
    await call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned", undefined, "new password");
    expect(await deps.secrets.getPassword(id)).toBe("new password");
  });

  it("switching a key host to password stores the password and drops the key", async () => {
    const { id } = await savedHost();
    await expect(call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned")).rejects.toThrow("a password is required");
    await call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned", undefined, PASSWORD);
    expect([...store.values.keys()]).toEqual([`host.${id}.password`]);
  });

  it("switching a password host to key stores the key and drops the password", async () => {
    const { id } = await savedPasswordHost();
    await expect(call(IPC.hostsSave, { ...draft, id }, "SHA256:pinned")).rejects.toThrow("a private key is required");
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    await call(IPC.hostsSave, { ...draft, id }, "SHA256:pinned", keyId);
    expect([...store.values.keys()]).toEqual([`host.${id}.privateKey`]);
  });

  it("a failed registry write when switching to password keeps the key and leaves no password", async () => {
    const { id } = await savedHost();
    const pem = await deps.secrets.getPrivateKey(id);
    vi.spyOn(deps.registry, "upsert").mockRejectedValueOnce(new Error("disk full"));
    await expect(call(IPC.hostsSave, { ...pwDraft, id }, "SHA256:pinned", undefined, PASSWORD)).rejects.toThrow(
      "disk full",
    );
    expect([...store.values.keys()]).toEqual([`host.${id}.privateKey`]);
    expect(await deps.secrets.getPrivateKey(id)).toBe(pem);
  });

  it("save rejects a docker command outside the allowlist", async () => {
    await expect(
      call(
        IPC.hostsSave,
        { ...pwDraft, dockerCommand: "docker system dial-stdio; id" },
        "SHA256:x",
        undefined,
        PASSWORD,
      ),
    ).rejects.toThrow("docker command is not allowed");
    expect(store.values.size).toBe(0);
  });

  it("delete removes the password", async () => {
    const { id } = await savedPasswordHost();
    await call(IPC.hostsDelete, id);
    expect(store.values.size).toBe(0);
  });
});

describe("pending keys", () => {
  const MIN = 60 * 1000;
  const EXPIRED = "Clé expirée : régénérez la clé et redéployez le compose de l'agent.";

  it("expire after 60 minutes", async () => {
    vi.useFakeTimers();
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    vi.advanceTimersByTime(60 * MIN - 1);
    expect(deps.pendingKeys.has(keyId)).toBe(true);
    vi.advanceTimersByTime(1);
    expect(deps.pendingKeys.has(keyId)).toBe(false);
    await expect(call(IPC.hostsSave, draft, "SHA256:x", keyId)).rejects.toThrow(EXPIRED);
  });

  it("an unknown key id gives the French actionable error without key material", async () => {
    await expect(call(IPC.hostsSave, draft, "SHA256:x", "nope")).rejects.toThrow(EXPIRED);
  });

  it("each use of a key id restarts its 60 minutes", async () => {
    vi.useFakeTimers();
    const { keyId } = (await call(IPC.keyGenerate)) as { keyId: string };
    probe.probeHost.mockResolvedValue({ fingerprint: "SHA256:fp", dockerVersion: "27.3.1" });
    vi.advanceTimersByTime(59 * MIN);
    await call(IPC.hostsTest, draft, keyId);
    vi.advanceTimersByTime(59 * MIN);
    expect(deps.pendingKeys.has(keyId)).toBe(true);
    await expect(call(IPC.hostsSave, draft, "SHA256:pinned", keyId)).resolves.toBeDefined();
    expect(deps.pendingKeys.has(keyId)).toBe(false);
  });

  it("are capped at 16, oldest dropped first", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 17; i++) ids.push(((await call(IPC.keyGenerate)) as { keyId: string }).keyId);
    expect(deps.pendingKeys.size).toBe(16);
    expect(deps.pendingKeys.has(ids[0]!)).toBe(false);
    expect(deps.pendingKeys.has(ids[16]!)).toBe(true);
  });
});

describe("hostsStates", () => {
  it("returns the watcher's current states", async () => {
    expect(await call(IPC.hostsStates)).toEqual([{ hostId: "pi-4", status: "up", running: 1, total: 2 }]);
  });
});

describe("watchRefresh", () => {
  it("refreshes the given host through the watcher", async () => {
    await call(IPC.watchRefresh, "pi-4");
    expect(deps.watcher.refresh).toHaveBeenCalledWith("pi-4");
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
