import http from "node:http";
import { Client } from "ssh2";
import { fingerprintOf } from "./host-key";
import type { Duplex } from "node:stream";

import type { ConnectConfig, KeyboardInteractiveCallback, Prompt } from "ssh2";

import type { HostConfig, HostId } from "../../common/types";

/** The credential a connection authenticates with. */
export type SshAuth = { privateKey: string } | { password: string };
const KEEPALIVE_INTERVAL = 15000;
const READY_TIMEOUT = 8000;

/** The subset of ssh2's Client the pool uses. */
export interface SshClientLike {
  on(event: "ready", listener: () => void): unknown;
  on(event: "error", listener: (err: Error) => void): unknown;
  on(event: "close", listener: () => void): unknown;
  on(
    event: "keyboard-interactive",
    listener: (
      name: string,
      instructions: string,
      lang: string,
      prompts: Prompt[],
      finish: KeyboardInteractiveCallback,
    ) => void,
  ): unknown;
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

/** ssh2 reports with this level that the server refused every authentication method tried. */
const AUTH_REFUSED = "authentification refusée";

/** The error to report for an ssh2 error: a refused authentication says so, and nothing more. */
function sshError(err: Error): Error {
  return (err as { level?: string }).level === "client-authentication" ? new Error(AUTH_REFUSED) : err;
}

/**
 * The credential part of an ssh2 config. A password is also answered to every keyboard-interactive
 * prompt: many servers (Synology DSM among them) offer only that method for passwords. ssh2 checks
 * the host key before any of it.
 */
function authenticate(
  client: SshClientLike,
  auth: SshAuth,
): Pick<ConnectConfig, "privateKey" | "password" | "tryKeyboard"> {
  if ("privateKey" in auth) return { privateKey: auth.privateKey };
  const { password } = auth;
  client.on("keyboard-interactive", (_name, _instructions, _lang, prompts, finish) =>
    finish(prompts.map(() => password)),
  );
  return { password, tryKeyboard: true };
}

export interface SshPoolOptions {
  connect: (host: HostConfig, auth: SshAuth) => SshClientLike;
  maxChannelsPerConnection?: number;
}

interface Connection {
  client: SshClientLike;
  ready: Promise<void>;
  /** Open plus reserved (being opened) channels. */
  channels: number;
  closed: boolean;
}

function connectConfig(
  host: HostConfig,
  credential: ReturnType<typeof authenticate>,
  hostVerifier: (key: Buffer) => boolean,
): ConnectConfig {
  return {
    host: host.address,
    port: host.port,
    username: host.username,
    ...credential,
    hostVerifier,
    keepaliveInterval: KEEPALIVE_INTERVAL,
    readyTimeout: READY_TIMEOUT,
  };
}

/**
 * SSH connections per host, each multiplexing up to `maxChannelsPerConnection`
 * channels running the host's `dockerCommand` (a `docker system dial-stdio`). The host key is checked against the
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
  agentFor(host: HostConfig, auth: SshAuth): http.Agent {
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
      this.openChannel(host, auth).then(
        (stream) => cb(null, stream),
        (err: Error) => cb(err),
      );
    };
    return agent;
  }

  async openChannel(host: HostConfig, auth: SshAuth): Promise<Duplex> {
    const conn = this.reserve(host, auth);
    try {
      await conn.ready;
      const stream = await new Promise<Duplex>((resolve, reject) => {
        conn.client.exec(host.dockerCommand, (err, s) => (err ? reject(err) : resolve(s)));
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
  private reserve(host: HostConfig, auth: SshAuth): Connection {
    let conns = this.hosts.get(host.id);
    if (!conns) {
      conns = [];
      this.hosts.set(host.id, conns);
    }
    let conn = conns.find((c) => !c.closed && c.channels < this.maxChannels);
    if (!conn) {
      conn = this.open(host, auth);
      conns.push(conn);
    }
    conn.channels++;
    return conn;
  }

  private open(host: HostConfig, auth: SshAuth): Connection {
    const client = this.connectClient(host, auth);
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
        reject(mismatch() ?? sshError(err));
      });
      client.on("close", () => {
        this.forget(host.id, conn);
        reject(mismatch() ?? new Error(`ssh connection to ${host.address}:${host.port} closed`));
      });
    });
    // Rejections are delivered through openChannel; avoid an unhandled rejection
    // when the connection fails after its last waiter is gone.
    conn.ready.catch(() => undefined);
    client.connect(connectConfig(host, authenticate(client, auth), hostVerifier));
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

/** What a connection test reaches, from the draft. */
export type ProbeTarget = Pick<HostConfig, "address" | "port" | "username" | "dockerCommand">;

/**
 * Connects accepting any host key, only to capture its fingerprint for the user
 * to confirm, then asks Docker for its version through the draft's docker command.
 * Persists nothing.
 */
export function probeHost(
  target: ProbeTarget,
  auth: SshAuth,
  createClient: () => SshClientLike = () => new Client(),
): Promise<{ fingerprint: string; dockerVersion?: string; error?: string }> {
  return new Promise((resolve) => {
    const client = createClient();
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
      finish({ error: sshError(err).message });
    });
    client.on("close", () => {
      clearTimeout(timer);
      finish({ error: "connection closed" });
    });
    client.on("ready", () => {
      client.exec(target.dockerCommand, (err, stream) => {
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
      host: target.address,
      port: target.port,
      username: target.username,
      ...authenticate(client, auth),
      readyTimeout: READY_TIMEOUT,
      hostVerifier: (key: Buffer) => {
        fingerprint = fingerprintOf(key);
        return true;
      },
    });
  });
}
