import http from "node:http";
import { Client } from "ssh2";
import { fingerprintOf } from "./host-key";
import type { Duplex } from "node:stream";

import type { ConnectConfig } from "ssh2";

import type { HostConfig, HostId } from "../../common/types";

const DIAL_STDIO = "docker system dial-stdio";

/** The credential a connection authenticates with. */
export type SshAuth = { privateKey: string } | { password: string };
const KEEPALIVE_INTERVAL = 15000;
const READY_TIMEOUT = 8000;

/** The subset of ssh2's Client the pool uses. */
export interface SshClientLike {
  on(event: "ready", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  connect(config: ConnectConfig): unknown;
  exec(command: string, callback: (err: Error | undefined, stream: Duplex) => void): unknown;
  end(): unknown;
}

export class HostKeyMismatchError extends Error {
  constructor(
    readonly expected: string,
    readonly actual: string,
  ) {
    super(`host key mismatch: expected ${expected}, got ${actual}`);
    this.name = "HostKeyMismatchError";
  }
}

export interface SshPoolOptions {
  connect: (host: HostConfig, privateKey: string) => SshClientLike;
  maxChannelsPerConnection?: number;
}

interface Connection {
  client: SshClientLike;
  ready: Promise<void>;
  /** Open plus reserved (being opened) channels. */
  channels: number;
  closed: boolean;
}

function connectConfig(host: HostConfig, privateKey: string, hostVerifier: (key: Buffer) => boolean): ConnectConfig {
  return {
    host: host.address,
    port: host.port,
    username: host.username,
    privateKey,
    hostVerifier,
    keepaliveInterval: KEEPALIVE_INTERVAL,
    readyTimeout: READY_TIMEOUT,
  };
}

/**
 * SSH connections per host, each multiplexing up to `maxChannelsPerConnection`
 * `docker system dial-stdio` channels. The host key is checked against the
 * pinned fingerprint in `hostVerifier`, before authentication and any channel.
 */
export class SshPool {
  private readonly connectClient: SshPoolOptions["connect"];
  private readonly maxChannels: number;
  private readonly hosts = new Map<HostId, Connection[]>();
  private readonly generations = new Map<HostId, number>();
  private disposed = false;

  constructor(opts: SshPoolOptions) {
    this.connectClient = opts.connect;
    this.maxChannels = opts.maxChannelsPerConnection ?? 8;
  }

  /** http.Agent whose sockets are dial-stdio channels from this pool (for dockerode `protocol: "http"`). */
  agentFor(host: HostConfig, privateKey: string): http.Agent {
    const generation = this.generation(host.id);
    const agent = new http.Agent({ keepAlive: false });
    (agent as unknown as { createConnection: unknown }).createConnection = (
      _opts: unknown,
      cb: (err: Error | null, socket?: Duplex) => void,
    ) => {
      // closeHost retires every agent made before it: their host config or key may be superseded.
      if (this.disposed) {
        cb(new Error("ssh pool disposed"));
        return;
      }
      if (this.generation(host.id) !== generation) {
        cb(new Error(`host configuration changed: ${host.id}`));
        return;
      }
      this.openChannel(host, privateKey).then(
        (stream) => cb(null, stream),
        (err: Error) => cb(err),
      );
    };
    return agent;
  }

  async openChannel(host: HostConfig, privateKey: string): Promise<Duplex> {
    const conn = this.reserve(host, privateKey);
    try {
      await conn.ready;
      const stream = await new Promise<Duplex>((resolve, reject) => {
        conn.client.exec(DIAL_STDIO, (err, s) => (err ? reject(err) : resolve(s)));
      });
      stream.once("close", () => this.release(host.id, conn));
      return stream;
    } catch (err) {
      this.release(host.id, conn);
      throw err;
    }
  }

  channelCount(hostId: HostId): number {
    return (this.hosts.get(hostId) ?? []).reduce((n, c) => n + c.channels, 0);
  }

  /** Bumped by closeHost; agents from an older generation open no channel. */
  generation(hostId: HostId): number {
    return this.generations.get(hostId) ?? 0;
  }

  closeHost(hostId: HostId): void {
    this.generations.set(hostId, this.generation(hostId) + 1);
    const conns = this.hosts.get(hostId) ?? [];
    this.hosts.delete(hostId);
    for (const conn of conns) this.drop(conn);
  }

  dispose(): void {
    this.disposed = true;
    for (const hostId of [...this.hosts.keys()]) this.closeHost(hostId);
  }

  /** Takes a channel slot on a connection with room, opening a new connection when all are full. */
  private reserve(host: HostConfig, privateKey: string): Connection {
    let conns = this.hosts.get(host.id);
    if (!conns) {
      conns = [];
      this.hosts.set(host.id, conns);
    }
    let conn = conns.find((c) => !c.closed && c.channels < this.maxChannels);
    if (!conn) {
      conn = this.open(host, privateKey);
      conns.push(conn);
    }
    conn.channels++;
    return conn;
  }

  private open(host: HostConfig, privateKey: string): Connection {
    const client = this.connectClient(host, privateKey);
    let presented: string | undefined;
    const hostVerifier = (key: Buffer): boolean => {
      presented = fingerprintOf(key);
      return presented === host.hostKeyFingerprint;
    };
    const conn: Connection = { client, ready: Promise.resolve(), channels: 0, closed: false };
    // ssh2 may emit close before error: either way a refused host key is reported as such.
    const mismatch = () =>
      presented !== undefined && presented !== host.hostKeyFingerprint
        ? new HostKeyMismatchError(host.hostKeyFingerprint, presented)
        : undefined;
    conn.ready = new Promise<void>((resolve, reject) => {
      client.on("ready", () => resolve());
      client.on("error", (err: Error) => {
        this.forget(host.id, conn);
        reject(mismatch() ?? err);
      });
      client.on("close", () => {
        this.forget(host.id, conn);
        reject(mismatch() ?? new Error(`ssh connection to ${host.address}:${host.port} closed`));
      });
    });
    // Rejections are delivered through openChannel; avoid an unhandled rejection
    // when the connection fails after its last waiter is gone.
    conn.ready.catch(() => undefined);
    client.connect(connectConfig(host, privateKey, hostVerifier));
    return conn;
  }

  private release(hostId: HostId, conn: Connection): void {
    conn.channels = Math.max(0, conn.channels - 1);
    const conns = this.hosts.get(hostId);
    // Keep one idle connection per host; extra ones opened for a burst are closed.
    if (conn.channels === 0 && conns && conns.length > 1 && conns.includes(conn)) {
      this.forget(hostId, conn);
      this.drop(conn);
    }
  }

  /** Removes the connection from the pool so no new channel lands on it. */
  private forget(hostId: HostId, conn: Connection): void {
    conn.closed = true;
    const conns = this.hosts.get(hostId);
    if (!conns) return;
    const i = conns.indexOf(conn);
    if (i !== -1) conns.splice(i, 1);
    if (conns.length === 0) this.hosts.delete(hostId);
  }

  private drop(conn: Connection): void {
    conn.closed = true;
    conn.channels = 0;
    conn.client.end();
  }
}

/** Real ssh2 client factory for SshPool. */
export const connectSsh2: SshPoolOptions["connect"] = () => new Client();

/**
 * Connects accepting any host key, only to capture its fingerprint for the user
 * to confirm, then asks Docker for its version. Persists nothing.
 */
export function probeHost(
  address: string,
  port: number,
  username: string,
  privateKey: string,
): Promise<{ fingerprint: string; dockerVersion?: string; error?: string }> {
  return new Promise((resolve) => {
    const client = new Client();
    let fingerprint = "";
    let settled = false;
    const finish = (result: { dockerVersion?: string; error?: string }) => {
      if (settled) return;
      settled = true;
      client.end();
      resolve({ fingerprint, ...result });
    };
    const timer = setTimeout(() => finish({ error: "timed out" }), READY_TIMEOUT * 2);
    timer.unref();
    client.on("error", (err) => {
      clearTimeout(timer);
      finish({ error: err.message });
    });
    client.on("close", () => {
      clearTimeout(timer);
      finish({ error: "connection closed" });
    });
    client.on("ready", () => {
      client.exec(DIAL_STDIO, (err, stream) => {
        if (err) {
          clearTimeout(timer);
          finish({ error: err.message });
          return;
        }
        const req = http.get({ host: "docker", path: "/version", createConnection: () => stream }, (res) => {
          let body = "";
          res.setEncoding("utf8");
          res.on("data", (chunk: string) => {
            body += chunk;
          });
          res.on("end", () => {
            clearTimeout(timer);
            if (res.statusCode !== 200) {
              finish({ error: `docker /version returned HTTP ${res.statusCode}` });
              return;
            }
            try {
              const { Version } = JSON.parse(body) as { Version?: unknown };
              finish(typeof Version === "string" ? { dockerVersion: Version } : { error: "no Version in /version" });
            } catch {
              finish({ error: "invalid /version response" });
            }
          });
        });
        req.on("error", (e) => {
          clearTimeout(timer);
          finish({ error: e.message });
        });
      });
    });
    client.connect({
      host: address,
      port,
      username,
      privateKey,
      readyTimeout: READY_TIMEOUT,
      hostVerifier: (key: Buffer) => {
        fingerprint = fingerprintOf(key);
        return true;
      },
    });
  });
}
