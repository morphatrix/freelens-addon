import { EventEmitter, once } from "node:events";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { fingerprintOf } from "./host-key";
import { HostKeyMismatchError, SshPool } from "./pool";
import type { Duplex } from "node:stream";

import type { ConnectConfig } from "ssh2";

import type { HostConfig } from "../../common/types";
import type { SshClientLike } from "./pool";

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

class FakeClient extends EventEmitter implements SshClientLike {
  execCalls = 0;
  ended = false;
  config?: ConnectConfig;

  constructor(
    private readonly presentedKey: Buffer,
    private readonly closeFirst = false,
  ) {
    super();
  }

  connect(config: ConnectConfig): this {
    this.config = config;
    setImmediate(() => {
      const verify = config.hostVerifier as (key: Buffer) => boolean;
      if (verify(this.presentedKey)) this.emit("ready");
      else if (this.closeFirst) {
        this.emit("close");
        this.emit("error", new Error("Host denied (verification failed)"));
      } else this.emit("error", new Error("Host denied (verification failed)"));
    });
    return this;
  }

  exec(_command: string, cb: (err: Error | undefined, stream: Duplex) => void): this {
    this.execCalls++;
    setImmediate(() => cb(undefined, new PassThrough()));
    return this;
  }

  end(): this {
    this.ended = true;
    setImmediate(() => this.emit("close"));
    return this;
  }
}

function setup(presentedKey = SERVER_KEY, closeFirst = false) {
  const clients: FakeClient[] = [];
  const pool = new SshPool({
    connect: () => {
      const c = new FakeClient(presentedKey, closeFirst);
      clients.push(c);
      return c;
    },
  });
  return { pool, clients };
}

const open = (pool: SshPool, n: number) => Promise.all(Array.from({ length: n }, () => pool.openChannel(host, "PEM")));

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
    await pool.openChannel(host, "PEM");
    expect(clients).toHaveLength(1);
  });

  it("rejects changed host key", async () => {
    const { pool, clients } = setup(Buffer.from("attacker-key"));
    const err = await pool.openChannel(host, "PEM").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
    expect((err as Error).message).toBe(
      `host key mismatch: expected ${host.hostKeyFingerprint}, got ${fingerprintOf(Buffer.from("attacker-key"))}`,
    );
    expect(clients[0].execCalls).toBe(0);
    expect(pool.channelCount("h1")).toBe(0);
  });

  it("rejects changed host key even when close comes before error", async () => {
    const { pool } = setup(Buffer.from("attacker-key"), true);
    const err = await pool.openChannel(host, "PEM").catch((e: unknown) => e);
    expect(err).toBeInstanceOf(HostKeyMismatchError);
  });

  it("dispose closes all connections", async () => {
    const { pool, clients } = setup();
    await open(pool, 9);
    await pool.openChannel({ ...host, id: "h2" }, "PEM");
    pool.dispose();
    expect(clients).toHaveLength(3);
    expect(clients.every((c) => c.ended)).toBe(true);
    expect(pool.channelCount("h1")).toBe(0);
    expect(pool.channelCount("h2")).toBe(0);
  });

  it("closeHost closes only that host", async () => {
    const { pool, clients } = setup();
    await pool.openChannel(host, "PEM");
    await pool.openChannel({ ...host, id: "h2" }, "PEM");
    pool.closeHost("h1");
    expect(clients.map((c) => c.ended)).toEqual([true, false]);
  });

  it("agentFor opens its sockets through the pool", async () => {
    const { pool, clients } = setup();
    const agent = pool.agentFor(host, "PEM");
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
    const agent = pool.agentFor(host, "OLD-PEM");
    await connectVia(agent);
    pool.closeHost("h1");
    await expect(connectVia(agent)).rejects.toThrow("host configuration changed: h1");
    expect(clients).toHaveLength(1);
    expect(clients[0].ended).toBe(true);
    expect(pool.channelCount("h1")).toBe(0);
    const fresh = pool.agentFor({ ...host, address: "10.0.0.6" }, "NEW-PEM");
    await connectVia(fresh);
    expect(clients).toHaveLength(2);
    expect(clients[1].config).toMatchObject({ host: "10.0.0.6", privateKey: "NEW-PEM" });
  });

  it("no agent opens a connection after dispose", async () => {
    const { pool, clients } = setup();
    const agent = pool.agentFor(host, "PEM");
    pool.dispose();
    await expect(connectVia(agent)).rejects.toThrow("ssh pool disposed");
    expect(clients).toHaveLength(0);
  });
});

function connectVia(agent: unknown): Promise<Duplex | undefined> {
  const create = (agent as { createConnection: (o: object, cb: (e: Error | null, s?: Duplex) => void) => void })
    .createConnection;
  return new Promise((resolve, reject) => create.call(agent, {}, (e, s) => (e ? reject(e) : resolve(s))));
}
