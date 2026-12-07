import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it, vi } from "vitest";
import { fingerprintOf } from "./host-key";
import { HostKeyMismatchError, probeHost, SshPool, scanHostKey } from "./pool";
import type { Duplex } from "node:stream";

import type { ConnectConfig, Prompt } from "ssh2";

import type { HostConfig } from "../../common/types";
import type { SshAuth, SshClientLike } from "./pool";

const SERVER_KEY = Buffer.from("server-host-key");
const host: HostConfig = {
  id: "h1",
  name: "H1",
  transport: "ssh",
  address: "10.0.0.5",
  port: 22,
  username: "docker",
  auth: "key",
  dockerCommand: "docker system dial-stdio",
  hostKeyFingerprint: fingerprintOf(SERVER_KEY),
};

const KEY: SshAuth = { privateKey: "PEM" };
const PASSWORD = "correct horse battery staple";

interface FakeOptions {
  presentedKey?: Buffer;
  closeFirst?: boolean;
  /** Fails authentication as ssh2 does once every method was refused. */
  refuseAuth?: boolean;
  /** Prompts sent as keyboard-interactive; authentication succeeds when every answer is the password. */
  keyboardPrompts?: Prompt[];
}

class FakeClient extends EventEmitter implements SshClientLike {
  execCalls = 0;
  commands: string[] = [];
  ended = false;
  config?: ConnectConfig;
  answers?: string[];
  /** The password as the server would receive it: only once the host key was accepted. */
  sentPassword?: string;
  stderr?: PassThrough;

  constructor(private readonly opts: FakeOptions = {}) {
    super();
  }

  connect(config: ConnectConfig): this {
    this.config = config;
    setImmediate(() => {
      const verify = config.hostVerifier as (key: Buffer) => boolean;
      if (!verify(this.opts.presentedKey ?? SERVER_KEY)) {
        if (this.opts.closeFirst) this.emit("close");
        this.emit("error", new Error("Host denied (verification failed)"));
        return;
      }
      if (config.password !== undefined) this.sentPassword = config.password;
      if (this.opts.refuseAuth) {
        this.emit(
          "error",
          Object.assign(new Error("All configured authentication methods failed"), { level: "client-authentication" }),
        );
        return;
      }
      const prompts = this.opts.keyboardPrompts;
      if (prompts) {
        this.emit("keyboard-interactive", "", "", "", prompts, (answers: string[]) => {
          this.answers = answers;
          this.emit("ready");
        });
        return;
      }
      this.emit("ready");
    });
    return this;
  }

  exec(command: string, cb: (err: Error | undefined, stream: Duplex) => void): this {
    this.execCalls++;
    this.commands.push(command);
    const stream = new PassThrough();
    if (this.stderr) Object.assign(stream, { stderr: this.stderr });
    setImmediate(() => cb(undefined, stream));
    return this;
  }

  end(): this {
    this.ended = true;
    setImmediate(() => this.emit("close"));
    return this;
  }
}

function setup(presentedKey = SERVER_KEY, closeFirst = false, extra: FakeOptions = {}) {
  const clients: FakeClient[] = [];
  const pool = new SshPool({
    connect: () => {
      const c = new FakeClient({ presentedKey, closeFirst, ...extra });
      clients.push(c);
      return c;
    },
  });
  return { pool, clients };
}

const open = (pool: SshPool, n: number) => Promise.all(Array.from({ length: n }, () => pool.openChannel(host, KEY)));

describe("SshPool", () => {
  it("reuses connection under limit", async () => {
    const { pool, clients } = setup();
    await open(pool, 8);
    expect(clients).toHaveLength(1);
    expect(clients[0].execCalls).toBe(8);
    expect(pool.channelCount("h1")).toBe(8);
    expect(clients[0].config).toMatchObject({
      host: "10.0.0.5",
      port: 22,
      username: "docker",
      privateKey: "PEM",
      keepaliveInterval: 15000,
      readyTimeout: 8000,
    });
  });

  it("opens second connection at limit", async () => {
    const { pool, clients } = setup();
    await open(pool, 9);
    expect(clients).toHaveLength(2);
    expect(clients.map((c) => c.execCalls)).toEqual([8, 1]);
    expect(pool.channelCount("h1")).toBe(9);
  });

  it("stopping a session releases its channel", async () => {
    const { pool, clients } = setup();
    const [a] = await open(pool, 8);
    a.destroy();
    await once(a, "close");
    expect(pool.channelCount("h1")).toBe(7);
    await pool.openChannel(host, KEY);
    expect(clients).toHaveLength(1);
  });

  it("rejects changed host key", async () => {
    const { pool, clients } = setup(Buffer.from("attacker-key"));
    const err = await pool.openChannel(host, KEY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
    expect((err as Error).message).toBe(
      `host key mismatch: expected ${host.hostKeyFingerprint}, got ${fingerprintOf(Buffer.from("attacker-key"))}`,
    );
    expect(clients[0].execCalls).toBe(0);
    expect(pool.channelCount("h1")).toBe(0);
  });

  it("rejects changed host key even when close comes before error", async () => {
    const { pool } = setup(Buffer.from("attacker-key"), true);
    const err = await pool.openChannel(host, KEY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
  });

  it("dispose closes all connections", async () => {
    const { pool, clients } = setup();
    await open(pool, 9);
    await pool.openChannel({ ...host, id: "h2" }, KEY);
    pool.dispose();
    expect(clients).toHaveLength(3);
    expect(clients.every((c) => c.ended)).toBe(true);
    expect(pool.channelCount("h1")).toBe(0);
    expect(pool.channelCount("h2")).toBe(0);
  });

  it("closeHost closes only that host", async () => {
    const { pool, clients } = setup();
    await pool.openChannel(host, KEY);
    await pool.openChannel({ ...host, id: "h2" }, KEY);
    pool.closeHost("h1");
    expect(clients.map((c) => c.ended)).toEqual([true, false]);
  });

  it("agentFor opens its sockets through the pool", async () => {
    const { pool, clients } = setup();
    const agent = pool.agentFor(host, KEY);
    const create = (
      agent as unknown as { createConnection: (o: object, cb: (e: Error | null, s?: Duplex) => void) => void }
    ).createConnection;
    const socket = await new Promise<Duplex | undefined>((resolve, reject) =>
      create.call(agent, {}, (e, s) => (e ? reject(e) : resolve(s))),
    );
    expect(socket).toBeDefined();
    expect(clients[0].execCalls).toBe(1);
    expect(pool.channelCount("h1")).toBe(1);
  });

  it("an agent made before closeHost opens no connection after it", async () => {
    const { pool, clients } = setup();
    const agent = pool.agentFor(host, { privateKey: "OLD-PEM" });
    await connectVia(agent);
    pool.closeHost("h1");
    await expect(connectVia(agent)).rejects.toThrow("host configuration changed: h1");
    expect(clients).toHaveLength(1);
    expect(clients[0].ended).toBe(true);
    expect(pool.channelCount("h1")).toBe(0);
    const fresh = pool.agentFor({ ...host, address: "10.0.0.6" }, { privateKey: "NEW-PEM" });
    await connectVia(fresh);
    expect(clients).toHaveLength(2);
    expect(clients[1].config).toMatchObject({ host: "10.0.0.6", privateKey: "NEW-PEM" });
  });

  it("authenticates a key host with its key only", async () => {
    const { pool, clients } = setup();
    await pool.openChannel(host, KEY);
    expect(clients[0].config).not.toHaveProperty("password");
    expect(clients[0].config?.tryKeyboard).toBeFalsy();
  });

  it("authenticates a password host with the password, and keyboard-interactive answering it", async () => {
    const prompts = [
      { prompt: "Password: ", echo: false },
      { prompt: "Password again: ", echo: false },
    ];
    const { pool, clients } = setup(SERVER_KEY, false, { keyboardPrompts: prompts });
    await pool.openChannel({ ...host, auth: "password" }, { password: PASSWORD });
    expect(clients[0].config).toMatchObject({ username: "docker", password: PASSWORD, tryKeyboard: true });
    expect(clients[0].config).not.toHaveProperty("privateKey");
    expect(clients[0].answers).toEqual([PASSWORD, PASSWORD]);
  });

  it("answers the password only to password prompts that do not echo", async () => {
    const prompts = [
      { prompt: "Password: ", echo: false },
      { prompt: "Mot de passe : ", echo: false },
      { prompt: "Verification code: ", echo: false },
      { prompt: "Password (shown): ", echo: true },
    ];
    const { pool, clients } = setup(SERVER_KEY, false, { keyboardPrompts: prompts });
    await pool.openChannel({ ...host, auth: "password" }, { password: PASSWORD });
    expect(clients[0].answers).toEqual([PASSWORD, PASSWORD, "", ""]);
  });

  it("ends a channel refused by sudo -n with a readable error", async () => {
    const { pool, clients } = setup();
    const opening = pool.openChannel(host, KEY);
    const stderr = new PassThrough();
    clients[0]!.stderr = stderr;
    const channel = await opening;
    const failed = once(channel, "error");
    stderr.write("sudo: a password is required\n");
    const [err] = (await failed) as [Error];
    expect(err.message).toBe("sudo refusé : autorisez la commande Docker sans mot de passe (sudoers)");
  });

  it("runs the host's docker command on each channel", async () => {
    const { pool, clients } = setup();
    await pool.openChannel({ ...host, dockerCommand: "sudo -n /usr/local/bin/docker system dial-stdio" }, KEY);
    expect(clients[0].commands).toEqual(["sudo -n /usr/local/bin/docker system dial-stdio"]);
  });

  it.each([
    ["key", KEY],
    ["password", { password: PASSWORD }],
  ] as const)("reports a refused %s authentication as such, without the secret", async (auth, credential) => {
    const { pool, clients } = setup(SERVER_KEY, false, { refuseAuth: true });
    const err = (await pool.openChannel({ ...host, auth }, credential).catch((e: unknown) => e)) as Error;
    expect(err.message).toBe("authentification refusée");
    expect(err.message).not.toContain(PASSWORD);
    expect(clients[0].execCalls).toBe(0);
    expect(pool.channelCount("h1")).toBe(0);
  });

  it("checks the host key before authenticating with a password", async () => {
    const prompts = [{ prompt: "Password: ", echo: false }];
    const { pool, clients } = setup(Buffer.from("attacker-key"), false, { keyboardPrompts: prompts });
    const err = await pool.openChannel({ ...host, auth: "password" }, { password: PASSWORD }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
    expect(clients[0].answers).toBeUndefined();
  });

  it("no agent opens a connection after dispose", async () => {
    const { pool, clients } = setup();
    const agent = pool.agentFor(host, KEY);
    pool.dispose();
    await expect(connectVia(agent)).rejects.toThrow("ssh pool disposed");
    expect(clients).toHaveLength(0);
  });
});

describe("SshPool after a refused authentication", () => {
  const SUSPENDED = "authentification refusée : tentatives suspendues, réenregistrez l'hôte";

  it("makes no further connection attempt, so the account is not locked out", async () => {
    const { pool, clients } = setup(SERVER_KEY, false, { refuseAuth: true });
    await expect(pool.openChannel(host, KEY)).rejects.toThrow("authentification refusée");
    await expect(pool.openChannel(host, KEY)).rejects.toThrow(SUSPENDED);
    await expect(pool.openChannel(host, KEY)).rejects.toThrow(SUSPENDED);
    expect(clients).toHaveLength(1);
  });

  it("tries again once closeHost was called, as saving the host does", async () => {
    const { pool, clients } = setup(SERVER_KEY, false, { refuseAuth: true });
    await pool.openChannel(host, KEY).catch(() => undefined);
    pool.closeHost(host.id);
    await pool.openChannel(host, KEY).catch(() => undefined);
    expect(clients).toHaveLength(2);
  });

  it("does not suspend another host", async () => {
    const { pool, clients } = setup(SERVER_KEY, false, { refuseAuth: true });
    await pool.openChannel(host, KEY).catch(() => undefined);
    await pool.openChannel({ ...host, id: "h2" }, KEY).catch(() => undefined);
    expect(clients).toHaveLength(2);
  });

  it("ignores a refusal that arrives after closeHost", async () => {
    const { pool, clients } = setup(SERVER_KEY, false, { refuseAuth: true });
    const stale = pool.openChannel(host, KEY).catch(() => undefined);
    pool.closeHost(host.id);
    await stale;
    await pool.openChannel(host, KEY).catch(() => undefined);
    expect(clients).toHaveLength(2);
  });

  it("keeps retrying after an error that is not an authentication refusal", async () => {
    const { pool, clients } = setup(Buffer.from("attacker-key"));
    await pool.openChannel(host, KEY).catch(() => undefined);
    await pool.openChannel(host, KEY).catch(() => undefined);
    expect(clients).toHaveLength(2);
  });
});

describe("scanHostKey", () => {
  const target = { address: "10.0.0.5", port: 2222, username: "admin" };

  it("captures the fingerprint and refuses the key, so nothing is authenticated", async () => {
    const client = new FakeClient({ keyboardPrompts: [{ prompt: "Password: ", echo: false }] });
    const result = await scanHostKey(target, () => client);
    expect(result).toEqual({ fingerprint: host.hostKeyFingerprint });
    expect(client.config).not.toHaveProperty("password");
    expect(client.config).not.toHaveProperty("privateKey");
    expect(client.config?.tryKeyboard).toBeFalsy();
    expect(client.answers).toBeUndefined();
  });

  it("reports a failure before key exchange", async () => {
    const client = new FakeClient();
    client.connect = function (this: FakeClient, config: ConnectConfig) {
      this.config = config;
      setImmediate(() => this.emit("error", new Error("connect ECONNREFUSED 10.0.0.5:2222")));
      return this;
    };
    expect(await scanHostKey(target, () => client)).toEqual({
      fingerprint: "",
      error: "connect ECONNREFUSED 10.0.0.5:2222",
    });
  });
});

describe("probeHost", () => {
  const target = {
    address: "10.0.0.5",
    port: 2222,
    username: "admin",
    dockerCommand: "sudo -n docker system dial-stdio",
  };
  const expectedFingerprint = host.hostKeyFingerprint;

  it("authenticates with the password and keyboard-interactive, and runs the draft's docker command", async () => {
    const client = new FakeClient({ keyboardPrompts: [{ prompt: "Password: ", echo: false }] });
    const exec = vi.spyOn(client, "exec").mockImplementation((command, cb) => {
      client.commands.push(command);
      setImmediate(() => cb(new Error("exec refused"), new PassThrough()));
      return client;
    });
    const result = await probeHost(target, { password: PASSWORD }, { expectedFingerprint, createClient: () => client });
    expect(client.config).toMatchObject({
      host: "10.0.0.5",
      port: 2222,
      username: "admin",
      password: PASSWORD,
      tryKeyboard: true,
    });
    expect(client.answers).toEqual([PASSWORD]);
    expect(exec).toHaveBeenCalledOnce();
    expect(client.commands).toEqual(["sudo -n docker system dial-stdio"]);
    expect(result).toEqual({ fingerprint: host.hostKeyFingerprint, error: "exec refused" });
  });

  it("never sends a password to a host key other than the expected one", async () => {
    const client = new FakeClient({
      presentedKey: Buffer.from("attacker-key"),
      keyboardPrompts: [{ prompt: "Password: ", echo: false }],
    });
    const result = await probeHost(target, { password: PASSWORD }, { expectedFingerprint, createClient: () => client });
    expect(client.sentPassword).toBeUndefined();
    expect(client.answers).toBeUndefined();
    expect(result).toEqual({
      fingerprint: fingerprintOf(Buffer.from("attacker-key")),
      error: `host key mismatch: expected ${expectedFingerprint}, got ${fingerprintOf(Buffer.from("attacker-key"))}`,
    });
  });

  it("refuses a password probe without an expected fingerprint, before connecting", async () => {
    const createClient = vi.fn(() => new FakeClient());
    const result = await probeHost(target, { password: PASSWORD }, { createClient });
    expect(createClient).not.toHaveBeenCalled();
    expect(result).toEqual({ fingerprint: "", error: "host key not verified" });
  });

  it("a key probe without expected fingerprint accepts the key, to show it", async () => {
    const client = new FakeClient({ presentedKey: Buffer.from("other-key"), refuseAuth: true });
    const result = await probeHost(target, KEY, { createClient: () => client });
    expect(result.fingerprint).toBe(fingerprintOf(Buffer.from("other-key")));
  });

  it.each([
    ["key", KEY],
    ["password", { password: PASSWORD }],
  ] as const)("reports a refused %s authentication as such", async (_auth, credential) => {
    const client = new FakeClient({ refuseAuth: true });
    const result = await probeHost(target, credential, { expectedFingerprint, createClient: () => client });
    expect(result).toEqual({ fingerprint: host.hostKeyFingerprint, error: "authentification refusée" });
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
  });

  it("uses the key alone for a key", async () => {
    const client = new FakeClient({ refuseAuth: true });
    await probeHost(target, KEY, { createClient: () => client });
    expect(client.config).toMatchObject({ privateKey: "PEM" });
    expect(client.config).not.toHaveProperty("password");
    expect(client.config?.tryKeyboard).toBeFalsy();
  });

  it("reports a sudo -n refusal readably", async () => {
    const client = new FakeClient();
    client.stderr = new PassThrough();
    vi.spyOn(client, "exec").mockImplementation((_command, cb) => {
      const stream = Object.assign(new PassThrough(), { stderr: client.stderr });
      setImmediate(() => {
        cb(undefined, stream);
        client.stderr!.write("sudo: a password is required\n");
      });
      return client;
    });
    const result = await probeHost(target, KEY, { createClient: () => client });
    expect(result.error).toBe("sudo refusé : autorisez la commande Docker sans mot de passe (sudoers)");
  });
});

function connectVia(agent: unknown): Promise<Duplex | undefined> {
  const create = (agent as { createConnection: (o: object, cb: (e: Error | null, s?: Duplex) => void) => void })
    .createConnection;
  return new Promise((resolve, reject) => create.call(agent, {}, (e, s) => (e ? reject(e) : resolve(s))));
}
